/**
 * Collector - Collects smon status and session events
 */

import { execSync } from 'child_process'
import { userInfo } from 'os'
import { DetectionClient, SessionStatus } from '@ist/detector-client'
import { getDetectionServer } from '@ist/connection-config'
import type { SmonInstance, SessionEvent, SmonSnapshot } from './types.js'

export interface CollectorOptions {
  interval?: number  // Status collection interval (ms)
  serverUrl?: string
  userId?: string    // User ID for session isolation (default: os.userInfo().username)
  onEvent?: (event: SessionEvent) => void
  onSnapshot?: (snapshot: SmonSnapshot) => void
  onLog?: (msg: string) => void
}

export class Collector {
  private options: { interval: number; serverUrl: string; userId: string }
  private onEvent: ((event: SessionEvent) => void) | null
  private onSnapshot: ((snapshot: SmonSnapshot) => void) | null
  private onLog: ((msg: string) => void) | null

  private client: DetectionClient | null = null
  private intervalId: NodeJS.Timeout | null = null
  private running = false

  // Track session states for change detection
  private sessionStates: Map<string, { state: string }> = new Map()
  private subscribedSessions: Set<string> = new Set()
  private unsubscribeFns: Map<string, () => void> = new Map()

  constructor(options: CollectorOptions = {}) {
    this.options = {
      interval: options.interval ?? 5000,
      serverUrl: options.serverUrl ?? getDetectionServer(),
      userId: options.userId ?? userInfo().username,
    }
    this.onEvent = options.onEvent ?? null
    this.onSnapshot = options.onSnapshot ?? null
    this.onLog = options.onLog ?? null
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true

    this.log('Starting smon-debugger collector...')

    // Connect to detection server
    await this.connectToServer()

    // Initial collection
    await this.collect()

    // Start periodic collection
    this.intervalId = setInterval(() => {
      this.collect().catch(err => this.log(`Collection error: ${err}`))
    }, this.options.interval)
  }

  stop(): void {
    this.running = false

    if (this.intervalId) {
      clearInterval(this.intervalId)
      this.intervalId = null
    }

    // Cleanup subscriptions
    for (const unsub of this.unsubscribeFns.values()) {
      unsub()
    }
    this.unsubscribeFns.clear()
    this.subscribedSessions.clear()

    // Disconnect
    if (this.client) {
      this.client.disconnect()
      this.client = null
    }

    this.log('Collector stopped')
  }

  private async connectToServer(): Promise<void> {
    this.client = new DetectionClient({
      serverUrl: this.options.serverUrl,
      userId: this.options.userId,
      autoReconnect: true,
      reconnectIntervalMs: 3000,
      maxReconnectAttempts: 10,
    })

    this.client.onConnect(() => {
      this.log(`Connected to detection-server`)
      // Re-subscribe all sessions on reconnect
      this.resubscribeAll()
    })

    this.client.onDisconnect(() => {
      this.log('Disconnected from detection-server')
    })

    this.client.onError((error) => {
      this.log(`Server error: ${error.message}`)
    })

    try {
      await this.client.connect()
    } catch (error) {
      this.log(`Failed to connect to detection-server: ${error}`)
    }
  }

  private resubscribeAll(): void {
    if (!this.client) return

    // Re-subscribe to all known sessions
    for (const session of this.subscribedSessions) {
      const existing = this.unsubscribeFns.get(session)
      if (existing) existing()

      const unsub = this.client.onStatus(session, (status) => {
        this.handleStatus(session, status)
      })
      this.unsubscribeFns.set(session, unsub)
    }
  }

  private async collect(): Promise<void> {
    // Get smon instances
    const instances = this.getSmonInstances()

    // Collect all sessions from all instances
    const allSessions = new Set<string>()
    for (const instance of instances) {
      for (const session of instance.sessions) {
        allSessions.add(session)
      }
    }

    // Subscribe to new sessions
    for (const session of allSessions) {
      if (!this.subscribedSessions.has(session)) {
        this.subscribeToSession(session)
      }
    }

    // Build snapshot
    const sessionStates: Record<string, { state: string }> = {}
    for (const [session, state] of this.sessionStates) {
      sessionStates[session] = {
        state: state.state,
      }
    }

    const snapshot: SmonSnapshot = {
      timestamp: new Date().toISOString(),
      instances,
      sessionStates,
    }

    if (this.onSnapshot) {
      this.onSnapshot(snapshot)
    }
  }

  private getSmonInstances(): SmonInstance[] {
    try {
      const output = execSync('smon status 2>/dev/null', { encoding: 'utf-8' })
      return this.parseSmonStatus(output)
    } catch {
      return []
    }
  }

  private parseSmonStatus(output: string): SmonInstance[] {
    const instances: SmonInstance[] = []
    const lines = output.split('\n')

    let current: Partial<SmonInstance> | null = null

    for (const line of lines) {
      const pidMatch = line.match(/^PID (\d+):/)
      if (pidMatch) {
        if (current && current.pid) {
          instances.push(current as SmonInstance)
        }
        current = { pid: parseInt(pidMatch[1]), sessions: [] }
        continue
      }

      if (!current) continue

      const sessionsMatch = line.match(/^\s+Sessions:\s+(.+)/)
      if (sessionsMatch) {
        current.sessions = sessionsMatch[1].split(', ').map(s => s.trim())
        continue
      }

      const notifyMatch = line.match(/^\s+Notify:\s+(.+)/)
      if (notifyMatch) {
        current.notifySession = notifyMatch[1].trim()
        continue
      }

      const intervalMatch = line.match(/^\s+Interval:\s+(\d+)ms/)
      if (intervalMatch) {
        current.interval = parseInt(intervalMatch[1])
        continue
      }

      const uptimeMatch = line.match(/^\s+Uptime:\s+(.+)/)
      if (uptimeMatch) {
        current.uptime = uptimeMatch[1].trim()
        continue
      }
    }

    if (current && current.pid) {
      instances.push(current as SmonInstance)
    }

    return instances
  }

  private subscribeToSession(session: string): void {
    if (!this.client || this.subscribedSessions.has(session)) return

    this.subscribedSessions.add(session)

    const unsub = this.client.onStatus(session, (status) => {
      this.handleStatus(session, status)
    })
    this.unsubscribeFns.set(session, unsub)

    this.log(`Subscribed to: ${session}`)
  }

  private handleStatus(session: string, status: SessionStatus): void {
    const prevState = this.sessionStates.get(session)
    const newState = { state: status.primary }

    // Detect state change (primary only — detail removed)
    if (!prevState || prevState.state !== newState.state) {
      this.sessionStates.set(session, newState)

      // Emit event
      const event: SessionEvent = {
        timestamp: new Date().toISOString(),
        type: 'status_change',
        session,
        smonPid: this.findSmonPidForSession(session),
        details: {
          previousState: prevState?.state ?? null,
          newState: newState.state,
          tailContentLength: status.tailContent?.length ?? 0,
        },
      }

      // Classify event type based on primary state
      if (newState.state === 'waiting') {
        event.type = 'approval'
      } else if (newState.state === 'idle') {
        event.type = 'idle'
      }

      if (this.onEvent) {
        this.onEvent(event)
      }
    }
  }

  private findSmonPidForSession(session: string): number {
    const instances = this.getSmonInstances()
    for (const instance of instances) {
      if (instance.sessions.includes(session)) {
        return instance.pid
      }
    }
    return 0
  }

  private log(msg: string): void {
    if (this.onLog) {
      this.onLog(msg)
    }
  }
}
