/**
 * DetectionClient
 *
 * SDK for programmatically querying and subscribing to session status.
 */

import WebSocket from 'ws'
import type {
  UIRegisterMessage,
  UISubscribeMessage,
  ServerToUIMessage
} from '@ist/detector-interface'
import type {
  DetectionClientConfig, SessionStatus, StatusHandler, StatusAllHandler,
  ConnectionHandler, ErrorHandler, SubscribeOptions
} from './types.js'
import type { PrimaryStatus } from '@ist/detection-types'
import { getDetectionServer, getToken } from '@ist/connection-config'

const DEFAULT_RECONNECT_INTERVAL = 3000
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 10
const DEFAULT_PING_INTERVAL = 30000  // 30 seconds
const DEFAULT_PONG_TIMEOUT = 10000   // 10 seconds

export class DetectionClient {
  private config: Required<DetectionClientConfig>
  private ws: WebSocket | null = null
  private statusCache: Map<string, SessionStatus> = new Map()
  private sessionHandlers: Map<string, Set<StatusHandler>> = new Map()
  private sessionOptions: Map<string, SubscribeOptions> = new Map()  // per-session options
  private globalOptions: SubscribeOptions = {}  // options for onStatusAll
  private allHandlers: Set<StatusAllHandler> = new Set()
  private connectHandlers: Set<ConnectionHandler> = new Set()
  private disconnectHandlers: Set<ConnectionHandler> = new Set()
  private errorHandlers: Set<ErrorHandler> = new Set()
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private isConnecting = false
  private shouldReconnect = true
  private isRegistered = false
  private pendingSubscriptions: Array<{ sessionId: string; options?: SubscribeOptions }> = []

  // Heartbeat state
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private pongTimer: ReturnType<typeof setTimeout> | null = null
  private awaitingPong = false

  constructor(config: DetectionClientConfig = {}) {
    let serverUrl = config.serverUrl
    if (!serverUrl) {
      try {
        serverUrl = getDetectionServer()
      } catch {
        serverUrl = 'ws://localhost:3100'
      }
    }
    this.config = {
      serverUrl,
      userId: config.userId,
      token: config.token,
      autoReconnect: config.autoReconnect ?? true,
      reconnectIntervalMs: config.reconnectIntervalMs ?? DEFAULT_RECONNECT_INTERVAL,
      maxReconnectAttempts: config.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS,
      pingIntervalMs: config.pingIntervalMs ?? DEFAULT_PING_INTERVAL,
      pongTimeoutMs: config.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT
    } as Required<DetectionClientConfig>
  }

  /** Connect to the detection agent/server */
  async connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return
    if (this.isConnecting) return

    this.isConnecting = true
    this.shouldReconnect = true

    // Resolve the reader auth token at connect time (picks up fresh credentials
    // / token refresh on every (re)connect). Present it two ways the monitor-server
    // reader-gate accepts, so a valid IST identity is promoted to a reader:
    //   1. Handshake `Authorization: Bearer <jwt>` header (server checks this FIRST;
    //      promotion happens on the upgrade, before the init snapshot).
    //   2. An `{type:'auth', token}` message after open, as a fallback for proxies
    //      that strip the Authorization header on the WS upgrade (promoteReader is
    //      idempotent server-side, so doing both is safe).
    // No token (not logged in) => no header, no auth message => legacy behavior.
    const token = this.resolveToken()

    return new Promise((resolve, reject) => {
      try {
        this.ws = token
          ? new WebSocket(this.config.serverUrl, { headers: { Authorization: `Bearer ${token}` } })
          : new WebSocket(this.config.serverUrl)

        this.ws.on('open', () => {
          this.isConnecting = false
          this.reconnectAttempts = 0
          // Reader-gate promotion fallback: present the JWT as an auth message too
          // (covers handshake-header strip). Sent before register; harmless if the
          // gate is off (server treats unknown 'auth' as a no-op / already a reader).
          if (token) {
            this.send({ type: 'auth', token })
          }
          // Register as UI client (required by server protocol)
          const registerMsg: UIRegisterMessage & { userId?: string } = { type: 'register', role: 'ui' }
          if (this.config.userId) {
            registerMsg.userId = this.config.userId
          }
          this.send(registerMsg)
          // Start heartbeat
          this.startHeartbeat()
          this.emitConnect()
          resolve()
        })

        this.ws.on('message', (data) => this.handleMessage(data.toString()))
        this.ws.on('close', () => {
          this.isConnecting = false
          this.stopHeartbeat()
          this.isRegistered = false  // Reset for re-registration on reconnect
          this.emitDisconnect()
          this.scheduleReconnect()
        })

        this.ws.on('error', (error) => {
          this.isConnecting = false
          this.emitError(error as Error)
          // Schedule reconnect on connection failure (close event may not fire)
          if (this.ws?.readyState !== WebSocket.OPEN) {
            this.scheduleReconnect()
            reject(error)
          }
        })
      } catch (error) {
        this.isConnecting = false
        reject(error)
      }
    })
  }

  /** Disconnect from the agent/server */
  disconnect(): void {
    this.shouldReconnect = false
    this.clearReconnectTimer()
    this.stopHeartbeat()
    if (this.ws) { this.ws.close(); this.ws = null }
  }

  /** Subscribe to status updates for a specific session */
  onStatus(sessionId: string, handler: StatusHandler, options?: SubscribeOptions): () => void {
    if (!this.sessionHandlers.has(sessionId)) {
      this.sessionHandlers.set(sessionId, new Set())
    }
    this.sessionHandlers.get(sessionId)!.add(handler)

    // Store options for this session (merge with existing if any)
    if (options) {
      const existing = this.sessionOptions.get(sessionId) || {}
      this.sessionOptions.set(sessionId, { ...existing, ...options })
    }

    this.sendSubscribe([{ sessionId, options }])

    return () => {
      const handlers = this.sessionHandlers.get(sessionId)
      if (handlers) {
        handlers.delete(handler)
        if (handlers.size === 0) {
          this.sessionHandlers.delete(sessionId)
          this.sessionOptions.delete(sessionId)
          this.send({ type: 'unsubscribe', sessionId })
        }
      }
    }
  }

  /** Subscribe to status updates for all sessions */
  onStatusAll(handler: StatusAllHandler, options?: SubscribeOptions): () => void {
    this.allHandlers.add(handler)
    if (options) {
      this.globalOptions = { ...this.globalOptions, ...options }
    }
    this.sendSubscribe([], options)  // Empty array = subscribe to all

    return () => {
      this.allHandlers.delete(handler)
      if (this.allHandlers.size === 0 && this.sessionHandlers.size === 0) {
        this.send({ type: 'unsubscribe' })
      }
    }
  }

  /** Send subscribe message with proper protocol format */
  private sendSubscribe(subscriptions: Array<{ sessionId: string; options?: SubscribeOptions }>, globalOpts?: SubscribeOptions): void {
    const sessionIds = subscriptions.map(s => s.sessionId)

    // Merge all options to determine what to request
    const mergedOptions: SubscribeOptions = { ...globalOpts }
    for (const sub of subscriptions) {
      if (sub.options?.includeTailContent) {
        mergedOptions.includeTailContent = true
      }
    }

    if (this.isRegistered) {
      const msg: UISubscribeMessage & { options?: SubscribeOptions } = {
        type: 'subscribe',
        sessionIds
      }
      if (mergedOptions.includeTailContent) {
        msg.options = mergedOptions
      }
      this.send(msg)
    } else {
      // Queue subscription until registered
      this.pendingSubscriptions.push(...subscriptions)
    }
  }

  /** Get cached status for a session */
  getStatus(sessionId: string): SessionStatus | undefined {
    return this.statusCache.get(sessionId)
  }

  /** Get all cached statuses */
  getAllStatuses(): Map<string, SessionStatus> {
    return new Map(this.statusCache)
  }

  onConnect(handler: ConnectionHandler): () => void {
    this.connectHandlers.add(handler)
    return () => this.connectHandlers.delete(handler)
  }

  onDisconnect(handler: ConnectionHandler): () => void {
    this.disconnectHandlers.add(handler)
    return () => this.disconnectHandlers.delete(handler)
  }

  onError(handler: ErrorHandler): () => void {
    this.errorHandlers.add(handler)
    return () => this.errorHandlers.delete(handler)
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }

  // ==========================================================================
  // Private methods
  // ==========================================================================

  /**
   * Resolve the IST JWT used for reader-gate promotion. Explicit config.token
   * wins (override/testing); otherwise the canonical @ist/connection-config
   * getToken() (env IST_SESSION_TOKEN -> ~/.ist/credentials.json `.token` ->
   * legacy). Any failure (no credentials, fs error) resolves to undefined so the
   * client degrades to legacy unauthenticated behavior instead of crashing.
   */
  private resolveToken(): string | undefined {
    if (this.config.token) return this.config.token
    try {
      return getToken() ?? undefined
    } catch {
      return undefined
    }
  }

  private handleMessage(data: string): void {
    try {
      const message = JSON.parse(data) as ServerToUIMessage

      switch (message.type) {
        case 'registered':
          if (message.role === 'ui') {
            this.isRegistered = true
            // Resubscribe to all previously subscribed sessions + pending
            const allSubscriptions: Array<{ sessionId: string; options?: SubscribeOptions }> = [
              ...this.pendingSubscriptions,
              ...[...this.sessionHandlers.keys()].map(sessionId => ({
                sessionId,
                options: this.sessionOptions.get(sessionId)
              }))
            ]
            if (allSubscriptions.length > 0 || this.allHandlers.size > 0) {
              this.sendSubscribe(allSubscriptions, this.globalOptions)
              this.pendingSubscriptions = []
            }
          }
          break

        case 'status_updated': {
          const session = message.session
          const prevStatus = this.statusCache.get(session.name)
          const status: SessionStatus = {
            primary: session.status,
            health: session.health,
            tailContent: session.tailContent
          }
          this.statusCache.set(session.name, status)
          this.emitStatusUpdate(session.name, status, prevStatus)
          break
        }

        case 'claude_status_updated': {
          const session = message.session
          const prevStatus = this.statusCache.get(session.name)
          const status: SessionStatus = session.claudeStatus
            ? {
                primary: session.claudeStatus.primary,
                health: session.claudeStatus.health,
                tailContent: session.tailContent
              }
            : { primary: 'unknown' as PrimaryStatus, health: undefined, tailContent: session.tailContent }
          this.statusCache.set(session.name, status)
          this.emitStatusUpdate(session.name, status, prevStatus)
          break
        }

        case 'init':
          for (const session of message.sessions) {
            const prevStatus = this.statusCache.get(session.name)
            const status: SessionStatus = session.claudeStatus
              ? {
                  primary: session.claudeStatus.primary,
                  health: session.claudeStatus.health,
                  tailContent: session.tailContent
                }
              : { primary: 'unknown' as PrimaryStatus, health: undefined, tailContent: session.tailContent }
            this.statusCache.set(session.name, status)
            this.emitStatusUpdate(session.name, status, prevStatus)
          }
          break

        case 'sessions':
          // Handle new protocol sessions message (flat format)
          for (const session of message.sessions) {
            const prevStatus = this.statusCache.get(session.name)
            const status: SessionStatus = {
              primary: session.status,
              health: session.health,
              tailContent: session.tailContent
            }
            this.statusCache.set(session.name, status)
            this.emitStatusUpdate(session.name, status, prevStatus)
          }
          break

        case 'session_created': {
          const session = message.session
          const prevStatus = this.statusCache.get(session.name)
          const status: SessionStatus = session.claudeStatus
            ? {
                primary: session.claudeStatus.primary,
                health: session.claudeStatus.health,
                tailContent: session.tailContent
              }
            : { primary: 'unknown' as PrimaryStatus, health: undefined, tailContent: session.tailContent }
          this.statusCache.set(session.name, status)
          this.emitStatusUpdate(session.name, status, prevStatus)
          break
        }

        case 'session_deleted':
          this.statusCache.delete(message.name)
          break

        case 'pong':
          this.handlePong()
          break

        case 'error':
          this.emitError(new Error(`Agent error: ${message.code} - ${message.message}`))
          break
      }
    } catch (error) {
      this.emitError(new Error(`Failed to parse message: ${error}`))
    }
  }

  private send(message: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message))
    }
  }

  private emitStatusUpdate(sessionId: string, status: SessionStatus, prevStatus?: SessionStatus): void {
    const handlers = this.sessionHandlers.get(sessionId)
    if (handlers) {
      for (const handler of handlers) {
        try { handler(status) } catch (e) { console.error('Error in status handler:', e) }
      }
    }
    for (const handler of this.allHandlers) {
      try { handler(sessionId, status) } catch (e) { console.error('Error in statusAll handler:', e) }
    }
  }

  private emitConnect(): void {
    for (const handler of this.connectHandlers) {
      try { handler() } catch (e) { console.error('Error in connect handler:', e) }
    }
  }

  private emitDisconnect(): void {
    for (const handler of this.disconnectHandlers) {
      try { handler() } catch (e) { console.error('Error in disconnect handler:', e) }
    }
  }

  private emitError(error: Error): void {
    for (const handler of this.errorHandlers) {
      try { handler(error) } catch (e) { console.error('Error in error handler:', e) }
    }
  }

  private scheduleReconnect(): void {
    if (!this.shouldReconnect || !this.config.autoReconnect) return
    if (this.reconnectAttempts >= this.config.maxReconnectAttempts) {
      this.emitError(new Error(`Max reconnect attempts reached`))
      return
    }

    this.clearReconnectTimer()
    this.reconnectTimer = setTimeout(() => {
      this.reconnectAttempts++
      this.connect().catch(() => {})
    }, this.config.reconnectIntervalMs)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
  }

  // ==========================================================================
  // Heartbeat methods
  // ==========================================================================

  private startHeartbeat(): void {
    this.stopHeartbeat()  // Clear any existing timers
    this.pingTimer = setInterval(() => {
      this.sendPing()
    }, this.config.pingIntervalMs)
  }

  private stopHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.pongTimer) {
      clearTimeout(this.pongTimer)
      this.pongTimer = null
    }
    this.awaitingPong = false
  }

  private sendPing(): void {
    if (!this.isConnected) return

    // If still awaiting pong from previous ping, connection is dead
    if (this.awaitingPong) {
      this.handlePongTimeout()
      return
    }

    this.awaitingPong = true
    this.send({ type: 'ping' })

    // Set timeout for pong response
    this.pongTimer = setTimeout(() => {
      if (this.awaitingPong) {
        this.handlePongTimeout()
      }
    }, this.config.pongTimeoutMs)
  }

  private handlePong(): void {
    this.awaitingPong = false
    if (this.pongTimer) {
      clearTimeout(this.pongTimer)
      this.pongTimer = null
    }
  }

  private handlePongTimeout(): void {
    this.awaitingPong = false
    this.emitError(new Error('Heartbeat timeout - no pong received'))
    // Force close and reconnect
    this.stopHeartbeat()
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
    this.scheduleReconnect()
  }
}
