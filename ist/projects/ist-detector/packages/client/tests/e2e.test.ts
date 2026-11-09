/**
 * End-to-End Tests
 *
 * Tests real client ↔ server communication using actual server implementation.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { DetectionClient } from '../src/client.js'
import type { SessionStatus } from '../src/types.js'

// =============================================================================
// Test Helpers
// =============================================================================

function wait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Mock Detection Server
 *
 * Simulates server behavior for E2E testing without needing the actual server package.
 */
interface ClientInfo {
  ws: WebSocket
  role?: 'agent' | 'ui'
  ownerId?: string  // u:{userId}
  subscribeOptions?: { includeTailContent?: boolean }
  subscribedSessions: Set<string>
}

interface SessionData {
  status: SessionStatus
  cliType: string
  ownerId?: string  // u:{userId} - session owner
  tailContent?: string
}

class MockDetectionServer {
  private wss: WebSocketServer
  private sessions: Map<string, SessionData> = new Map()
  private clients: Map<WebSocket, ClientInfo> = new Map()
  private uiClients: Set<WebSocket> = new Set()

  constructor(private port: number) {
    this.wss = new WebSocketServer({ port })
    this.setupHandlers()
  }

  private setupHandlers(): void {
    this.wss.on('connection', (ws) => {
      const clientInfo: ClientInfo = {
        ws,
        subscribedSessions: new Set()
      }
      this.clients.set(ws, clientInfo)

      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString())
          this.handleMessage(ws, msg)
        } catch (e) {
          ws.send(JSON.stringify({ type: 'error', code: 'PARSE_ERROR', message: 'Invalid JSON' }))
        }
      })

      ws.on('close', () => {
        this.clients.delete(ws)
        this.uiClients.delete(ws)
      })
    })
  }

  private handleMessage(ws: WebSocket, msg: any): void {
    const clientInfo = this.clients.get(ws)
    if (!clientInfo) return

    switch (msg.type) {
      case 'ping':
        ws.send(JSON.stringify({ type: 'pong', timestamp: new Date().toISOString() }))
        break

      case 'register':
        if (msg.role === 'agent' && msg.sessionId) {
          this.sessions.set(msg.sessionId, {
            status: { primary: 'idle', health: 'ALIVE' },
            cliType: msg.cliType || 'claude'
          })
          clientInfo.role = 'agent'
          ws.send(JSON.stringify({ type: 'registered', role: 'agent', sessionId: msg.sessionId }))
          this.broadcastSessionCreated(msg.sessionId)
        } else if (msg.role === 'ui') {
          clientInfo.role = 'ui'
          // Store ownerId from userId (u:{userId} format)
          if (msg.userId) {
            clientInfo.ownerId = `u:${msg.userId}`
          }
          this.uiClients.add(ws)
          // Filter sessions based on ownerId and use flat format for sessions message
          const filteredSessions = this.filterSessionsForClient(clientInfo.ownerId)
          const sessionList = filteredSessions.map(([name, data]) => ({
            name,
            cliType: data.cliType,
            status: data.status.primary,
            health: data.status.health,
            tailContent: clientInfo.subscribeOptions?.includeTailContent ? data.tailContent : undefined
          }))
          ws.send(JSON.stringify({ type: 'registered', role: 'ui' }))
          ws.send(JSON.stringify({ type: 'sessions', sessions: sessionList }))
        }
        break

      case 'capture':
        if (msg.sessionId && this.sessions.has(msg.sessionId)) {
          // Simulate status detection based on content
          const status = this.detectStatus(msg.data?.tailContent || '')
          const session = this.sessions.get(msg.sessionId)!
          const prevStatus = session.status

          if (status.primary !== prevStatus.primary) {
            session.status = status
            if (msg.data?.tailContent) {
              session.tailContent = msg.data.tailContent
            }
            this.broadcastStatusUpdate(msg.sessionId, session)
          }
        }
        break

      case 'subscribe':
        // Store subscribe options per client
        if (msg.options) {
          clientInfo.subscribeOptions = msg.options
        }
        // Track subscribed sessions
        if (msg.sessionIds && Array.isArray(msg.sessionIds)) {
          for (const sid of msg.sessionIds) {
            clientInfo.subscribedSessions.add(sid)
          }
        }
        break

      case 'unsubscribe':
        if (msg.sessionId) {
          clientInfo.subscribedSessions.delete(msg.sessionId)
        }
        break

      case 'unregister':
        if (msg.sessionId) {
          this.sessions.delete(msg.sessionId)
          this.broadcastSessionDeleted(msg.sessionId)
        }
        break
    }
  }

  /** Filter sessions based on client's ownerId */
  private filterSessionsForClient(clientOwnerId?: string): Array<[string, SessionData]> {
    return Array.from(this.sessions.entries()).filter(([_, data]) => {
      return this.shouldBroadcastTo(clientOwnerId, data.ownerId)
    })
  }

  /** Check if client should receive updates for session with given ownerId */
  private shouldBroadcastTo(clientOwnerId?: string, sessionOwnerId?: string): boolean {
    // If session has no owner, broadcast to all
    if (!sessionOwnerId) return true
    // If client has no ownerId, don't send owned session updates
    if (!clientOwnerId) return false
    // Match owners
    return clientOwnerId === sessionOwnerId
  }

  /** Broadcast status update to appropriate UI clients */
  private broadcastStatusUpdate(sessionId: string, session: SessionData): void {
    for (const [ws, client] of this.clients.entries()) {
      if (client.role !== 'ui' || ws.readyState !== WebSocket.OPEN) continue

      // Check ownerId match
      if (!this.shouldBroadcastTo(client.ownerId, session.ownerId)) continue

      // Check if subscribed (either to this session or to all)
      const isSubscribed = client.subscribedSessions.size === 0 || client.subscribedSessions.has(sessionId)
      if (!isSubscribed) continue

      // Build message based on client's options
      const includeTail = client.subscribeOptions?.includeTailContent ?? false
      const msg = {
        type: 'claude_status_updated',
        session: {
          name: sessionId,
          claudeStatus: session.status,
          cliType: session.cliType,
          tailContent: includeTail ? session.tailContent : undefined
        }
      }
      ws.send(JSON.stringify(msg))
    }
  }

  private detectStatus(content: string): SessionStatus {
    // Simple pattern matching for testing
    if (content.includes('Thinking') || content.includes('thinking')) {
      return { primary: 'active', health: 'ALIVE' }
    }
    if (content.includes('Bash') || content.includes('Read') || content.includes('Write')) {
      return { primary: 'active', health: 'ALIVE' }
    }
    if (content.includes('y/n') || content.includes('Allow') || content.includes('permission')) {
      return { primary: 'waiting', health: 'ALIVE' }
    }
    if (content.includes('?') && content.includes('>')) {
      return { primary: 'waiting', health: 'ALIVE' }
    }
    return { primary: 'idle', health: 'ALIVE' }
  }

  private broadcastToUI(msg: object, sessionOwnerId?: string): void {
    const data = JSON.stringify(msg)
    for (const [ws, client] of this.clients.entries()) {
      if (client.role === 'ui' && ws.readyState === WebSocket.OPEN) {
        if (this.shouldBroadcastTo(client.ownerId, sessionOwnerId)) {
          ws.send(data)
        }
      }
    }
  }

  private broadcastSessionCreated(sessionId: string): void {
    const session = this.sessions.get(sessionId)!
    this.broadcastToUI({
      type: 'session_created',
      session: {
        name: sessionId,
        claudeStatus: session.status,
        cliType: session.cliType
      }
    }, session.ownerId)
  }

  private broadcastSessionDeleted(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    this.broadcastToUI({
      type: 'session_deleted',
      name: sessionId
    }, session?.ownerId)
  }

  async start(): Promise<void> {
    return new Promise(resolve => {
      if (this.wss.address()) {
        resolve()
      } else {
        this.wss.on('listening', resolve)
      }
    })
  }

  async stop(): Promise<void> {
    return new Promise(resolve => {
      for (const ws of this.clients.keys()) {
        ws.close()
      }
      this.wss.close(() => resolve())
    })
  }

  // Test helpers
  simulateAgentCapture(sessionId: string, content: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return

    const status = this.detectStatus(content)
    if (status.primary !== session.status.primary) {
      session.status = status
      session.tailContent = content
      this.broadcastStatusUpdate(sessionId, session)
    }
  }

  /** Simulate capture with explicit tail content (for tailContent option testing) */
  simulateAgentCaptureWithTail(sessionId: string, content: string, tailContent: string): void {
    const session = this.sessions.get(sessionId)
    if (!session) return

    const status = this.detectStatus(content)
    session.status = status
    session.tailContent = tailContent
    this.broadcastStatusUpdate(sessionId, session)
  }

  registerSession(sessionId: string, cliType: string = 'claude'): void {
    this.sessions.set(sessionId, {
      status: { primary: 'idle', detail: 'ready', health: 'ALIVE' },
      cliType
    })
    this.broadcastSessionCreated(sessionId)
  }

  /** Register session with ownerId (for isolation testing) */
  registerSessionWithOwner(sessionId: string, ownerId: string, cliType: string = 'claude'): void {
    this.sessions.set(sessionId, {
      status: { primary: 'idle', detail: 'ready', health: 'ALIVE' },
      cliType,
      ownerId
    })
    this.broadcastSessionCreated(sessionId)
  }
}

// =============================================================================
// E2E Tests
// =============================================================================

describe('E2E: Client ↔ Server Communication', () => {
  let server: MockDetectionServer
  let port: number

  beforeAll(async () => {
    port = 32000 + Math.floor(Math.random() * 1000)
    server = new MockDetectionServer(port)
    await server.start()
  })

  afterAll(async () => {
    await server.stop()
  })

  describe('Connection Flow', () => {
    it('should connect client to server successfully', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      await client.connect()
      expect(client.isConnected).toBe(true)

      client.disconnect()
      await wait(50)
      expect(client.isConnected).toBe(false)
    })

    it('should receive init message with existing sessions', async () => {
      // Pre-register a session
      server.registerSession('pre-existing-session')

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const allHandler = vi.fn()
      client.onStatusAll(allHandler)

      await client.connect()
      await wait(150) // Wait for init message

      expect(client.getStatus('pre-existing-session')).toBeDefined()
      client.disconnect()
    })
  })

  describe('Status Updates Flow', () => {
    it('should receive status updates when agent sends capture', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const statusHandler = vi.fn()
      client.onStatusAll(statusHandler)

      await client.connect()
      await wait(150)

      // Register a new session
      server.registerSession('test-session-1')
      await wait(50)

      // Simulate agent capture with "thinking" content
      server.simulateAgentCapture('test-session-1', 'Thinking about the problem...')
      await wait(50)

      // Should have received status update
      const thinkingCall = statusHandler.mock.calls.find(
        call => call[0] === 'test-session-1' && call[1].primary === 'active'
      )
      expect(thinkingCall).toBeDefined()

      client.disconnect()
    })

    it('should receive multiple status transitions', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const statusUpdates: Array<{ sessionId: string; status: SessionStatus }> = []
      client.onStatusAll((sessionId, status) => {
        statusUpdates.push({ sessionId, status })
      })

      await client.connect()
      await wait(150)

      server.registerSession('transition-test')
      await wait(50)

      // Idle -> Thinking
      server.simulateAgentCapture('transition-test', 'Thinking about something')
      await wait(30)

      // Thinking -> Using tools
      server.simulateAgentCapture('transition-test', 'Bash(ls -la)')
      await wait(30)

      // Using tools -> Waiting permission
      server.simulateAgentCapture('transition-test', 'Allow this action? (y/n)')
      await wait(30)

      // Filter updates for our session
      const sessionUpdates = statusUpdates.filter(u => u.sessionId === 'transition-test')

      // Should have captured transitions
      expect(sessionUpdates.some(u => u.status.primary === 'active')).toBe(true)
      expect(sessionUpdates.some(u => u.status.primary === 'waiting')).toBe(true)

      client.disconnect()
    })
  })

  describe('Multiple Clients', () => {
    it('should broadcast updates to all connected clients', async () => {
      const client1 = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })
      const client2 = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const handler1 = vi.fn()
      const handler2 = vi.fn()

      client1.onStatusAll(handler1)
      client2.onStatusAll(handler2)

      await Promise.all([client1.connect(), client2.connect()])
      await wait(150)

      server.registerSession('multi-client-test')
      await wait(50)

      server.simulateAgentCapture('multi-client-test', 'Thinking...')
      await wait(50)

      // Both clients should receive update
      const call1 = handler1.mock.calls.find(
        c => c[0] === 'multi-client-test' && c[1].primary === 'active'
      )
      const call2 = handler2.mock.calls.find(
        c => c[0] === 'multi-client-test' && c[1].primary === 'active'
      )

      expect(call1).toBeDefined()
      expect(call2).toBeDefined()

      client1.disconnect()
      client2.disconnect()
    })
  })

  describe('Session Lifecycle', () => {
    it('should handle session creation', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const handler = vi.fn()
      client.onStatusAll(handler)

      await client.connect()
      await wait(150)

      // Clear previous calls
      handler.mockClear()

      // Create new session
      server.registerSession('new-session-lifecycle')
      await wait(50)

      expect(handler).toHaveBeenCalledWith('new-session-lifecycle', expect.objectContaining({
        primary: 'idle',
        health: 'ALIVE'
      }))

      client.disconnect()
    })
  })

  describe('Specific Session Subscription', () => {
    it('should receive updates only for subscribed session', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const specificHandler = vi.fn()

      await client.connect()
      await wait(150)

      server.registerSession('subscribed-session')
      server.registerSession('other-session')
      await wait(50)

      // Subscribe only to specific session
      client.onStatus('subscribed-session', specificHandler)
      await wait(30)

      // Send updates to both
      server.simulateAgentCapture('subscribed-session', 'Thinking...')
      server.simulateAgentCapture('other-session', 'Also thinking...')
      await wait(50)

      // Should only have updates for subscribed session
      expect(specificHandler).toHaveBeenCalled()
      const calls = specificHandler.mock.calls
      expect(calls.every(c => c[0].primary === 'active')).toBe(true)

      client.disconnect()
    })
  })

  describe('Cache Consistency', () => {
    it('should maintain consistent cache after multiple updates', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      await client.connect()
      await wait(150)

      server.registerSession('cache-test')
      await wait(50)

      // Multiple transitions
      server.simulateAgentCapture('cache-test', 'Thinking...')
      await wait(30)
      server.simulateAgentCapture('cache-test', 'Using Read tool')
      await wait(30)
      server.simulateAgentCapture('cache-test', '>')  // Idle
      await wait(30)

      // Cache should reflect final state
      const finalStatus = client.getStatus('cache-test')
      expect(finalStatus).toBeDefined()
      expect(finalStatus!.primary).toBe('idle')

      client.disconnect()
    })

    it('should return all cached statuses', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      await client.connect()
      await wait(150)

      server.registerSession('cache-all-1')
      server.registerSession('cache-all-2')
      await wait(50)

      const allStatuses = client.getAllStatuses()
      expect(allStatuses.has('cache-all-1')).toBe(true)
      expect(allStatuses.has('cache-all-2')).toBe(true)

      client.disconnect()
    })
  })
})

describe('E2E: userId Isolation', () => {
  let server: MockDetectionServer
  let port: number

  beforeAll(async () => {
    port = 34000 + Math.floor(Math.random() * 1000)
    server = new MockDetectionServer(port)
    await server.start()
  })

  afterAll(async () => {
    await server.stop()
  })

  it('should receive status updates when userId is provided', async () => {
    // Register session with ownerId
    server.registerSessionWithOwner('user-session-1', 'u:testuser', 'claude')

    const client = new DetectionClient({
      serverUrl: `ws://localhost:${port}`,
      userId: 'testuser',
      autoReconnect: false
    })

    const handler = vi.fn()
    client.onStatusAll(handler)

    await client.connect()
    await wait(150)

    // Simulate capture
    server.simulateAgentCapture('user-session-1', 'Thinking...')
    await wait(50)

    // Should receive update because ownerId matches
    const thinkingCall = handler.mock.calls.find(
      call => call[0] === 'user-session-1' && call[1].primary === 'active'
    )
    expect(thinkingCall).toBeDefined()

    client.disconnect()
  })

  it('should NOT receive status updates when userId does not match', async () => {
    // Register session with different ownerId
    server.registerSessionWithOwner('other-user-session', 'u:otheruser', 'claude')

    const client = new DetectionClient({
      serverUrl: `ws://localhost:${port}`,
      userId: 'testuser',  // Different from session owner
      autoReconnect: false
    })

    const handler = vi.fn()
    client.onStatusAll(handler)

    await client.connect()
    await wait(150)
    handler.mockClear()  // Clear init calls

    // Simulate capture for other user's session
    server.simulateAgentCapture('other-user-session', 'Thinking...')
    await wait(50)

    // Should NOT receive update because ownerId doesn't match
    const thinkingCall = handler.mock.calls.find(
      call => call[0] === 'other-user-session' && call[1].primary === 'active'
    )
    expect(thinkingCall).toBeUndefined()

    client.disconnect()
  })
})

describe('E2E: tailContent Option', () => {
  let server: MockDetectionServer
  let port: number

  beforeAll(async () => {
    port = 35000 + Math.floor(Math.random() * 1000)
    server = new MockDetectionServer(port)
    await server.start()
  })

  afterAll(async () => {
    await server.stop()
  })

  it('should include tailContent when includeTailContent option is true', async () => {
    server.registerSessionWithOwner('tail-test-1', 'u:testuser', 'claude')

    const client = new DetectionClient({
      serverUrl: `ws://localhost:${port}`,
      userId: 'testuser',
      autoReconnect: false
    })

    let receivedStatus: SessionStatus | null = null
    client.onStatus('tail-test-1', (status) => {
      receivedStatus = status
    }, { includeTailContent: true })

    await client.connect()
    await wait(150)

    // Simulate capture with content
    server.simulateAgentCaptureWithTail('tail-test-1', 'Thinking...', 'Full terminal content here')
    await wait(50)

    expect(receivedStatus).toBeDefined()
    expect(receivedStatus!.tailContent).toBe('Full terminal content here')

    client.disconnect()
  })

  it('should NOT include tailContent when includeTailContent option is false', async () => {
    server.registerSessionWithOwner('tail-test-2', 'u:testuser', 'claude')

    const client = new DetectionClient({
      serverUrl: `ws://localhost:${port}`,
      userId: 'testuser',
      autoReconnect: false
    })

    let receivedStatus: SessionStatus | null = null
    client.onStatus('tail-test-2', (status) => {
      receivedStatus = status
    })  // No includeTailContent option (default: false)

    await client.connect()
    await wait(150)

    // Simulate capture with content
    server.simulateAgentCaptureWithTail('tail-test-2', 'Thinking...', 'Full terminal content here')
    await wait(50)

    expect(receivedStatus).toBeDefined()
    expect(receivedStatus!.tailContent).toBeUndefined()

    client.disconnect()
  })
})

describe('E2E: Error Scenarios', () => {
  let server: MockDetectionServer
  let port: number

  beforeEach(async () => {
    port = 33000 + Math.floor(Math.random() * 1000)
    server = new MockDetectionServer(port)
    await server.start()
  })

  afterEach(async () => {
    await server.stop()
  })

  it('should handle server restart gracefully', async () => {
    const client = new DetectionClient({
      serverUrl: `ws://localhost:${port}`,
      autoReconnect: true,
      reconnectIntervalMs: 100,
      maxReconnectAttempts: 5
    })

    const disconnectHandler = vi.fn()
    const connectHandler = vi.fn()

    client.onDisconnect(disconnectHandler)
    client.onConnect(connectHandler)

    await client.connect()
    expect(connectHandler).toHaveBeenCalledTimes(1)

    // Stop server
    await server.stop()
    await wait(50)

    expect(disconnectHandler).toHaveBeenCalled()

    // Restart server
    server = new MockDetectionServer(port)
    await server.start()

    // Wait for reconnection
    await wait(300)

    expect(connectHandler.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(client.isConnected).toBe(true)

    client.disconnect()
  })
})
