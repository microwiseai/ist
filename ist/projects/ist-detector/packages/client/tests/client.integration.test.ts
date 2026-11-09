/**
 * Client Integration Tests
 *
 * Tests DetectionClient connection, subscription, and query functionality.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import { DetectionClient } from '../src/client.js'
import type { SessionStatus } from '../src/types.js'

// =============================================================================
// Test Helpers
// =============================================================================

function wait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function createMockServer(port: number): WebSocketServer {
  return new WebSocketServer({ port })
}

/**
 * Safely close a WebSocketServer with timeout
 * Handles already-closed servers gracefully
 * Also terminates all client connections
 */
async function safeCloseServer(server: WebSocketServer, timeoutMs = 1000): Promise<void> {
  return new Promise<void>((resolve) => {
    // Check if server is already closed or not listening
    const address = server.address()
    if (!address) {
      resolve()
      return
    }

    // Terminate all client connections first
    server.clients.forEach(client => {
      client.terminate()
    })

    const timeout = setTimeout(() => {
      resolve()
    }, timeoutMs)

    server.close(() => {
      clearTimeout(timeout)
      resolve()
    })
  })
}

// =============================================================================
// DetectionClient Unit Tests (with mocked server)
// =============================================================================

describe('DetectionClient', () => {
  let server: WebSocketServer
  let port: number

  beforeEach(async () => {
    port = 31000 + Math.floor(Math.random() * 1000)
    server = createMockServer(port)
    await new Promise<void>(resolve => server.on('listening', resolve))
  })

  afterEach(async () => {
    await safeCloseServer(server)
  })

  describe('Connection', () => {
    it('should connect to server', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      await client.connect()
      expect(client.isConnected).toBe(true)

      client.disconnect()
    })

    it('should emit connect event on connection', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const connectHandler = vi.fn()
      client.onConnect(connectHandler)

      await client.connect()
      expect(connectHandler).toHaveBeenCalledTimes(1)

      client.disconnect()
    })

    it('should emit disconnect event on disconnect', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const disconnectHandler = vi.fn()
      client.onDisconnect(disconnectHandler)

      await client.connect()
      client.disconnect()

      await wait(50)
      expect(disconnectHandler).toHaveBeenCalled()
    })

    it('should fail to connect to non-existent server', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port + 999}`, // Non-existent
        autoReconnect: false
      })

      await expect(client.connect()).rejects.toThrow()
    })

    it('should handle multiple connect calls gracefully', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      await client.connect()
      await client.connect() // Should not throw

      expect(client.isConnected).toBe(true)
      client.disconnect()
    })
  })

  describe('Subscription', () => {
    it('should subscribe to specific session', async () => {
      let subscribeReceived = false

      server.on('connection', (ws) => {
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString())
          // Send registered response when client registers
          if (msg.type === 'register' && msg.role === 'ui') {
            ws.send(JSON.stringify({ type: 'registered', role: 'ui' }))
          }
          // Check for subscribe with sessionIds array (correct protocol)
          if (msg.type === 'subscribe' && msg.sessionIds?.includes('test-session')) {
            subscribeReceived = true
          }
        })
      })

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      await client.connect()
      const handler = vi.fn()
      client.onStatus('test-session', handler)

      await wait(50)
      expect(subscribeReceived).toBe(true)

      client.disconnect()
    })

    it('should unsubscribe when handler is removed', async () => {
      let unsubscribeReceived = false

      server.on('connection', (ws) => {
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString())
          if (msg.type === 'unsubscribe' && msg.sessionId === 'test-session') {
            unsubscribeReceived = true
          }
        })
      })

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      await client.connect()
      const handler = vi.fn()
      const unsubscribe = client.onStatus('test-session', handler)

      unsubscribe()

      await wait(50)
      expect(unsubscribeReceived).toBe(true)

      client.disconnect()
    })

    it('should subscribe to all sessions', async () => {
      let subscribeAll = false

      server.on('connection', (ws) => {
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString())
          // Send registered response when client registers
          if (msg.type === 'register' && msg.role === 'ui') {
            ws.send(JSON.stringify({ type: 'registered', role: 'ui' }))
          }
          // Subscribe to all = empty sessionIds array
          if (msg.type === 'subscribe' && Array.isArray(msg.sessionIds) && msg.sessionIds.length === 0) {
            subscribeAll = true
          }
        })
      })

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      await client.connect()
      client.onStatusAll(vi.fn())

      await wait(50)
      expect(subscribeAll).toBe(true)

      client.disconnect()
    })
  })

  describe('Status Updates', () => {
    it('should receive and cache status updates', async () => {
      server.on('connection', (ws) => {
        // Send status update after connection
        setTimeout(() => {
          ws.send(JSON.stringify({
            type: 'claude_status_updated',
            session: {
              name: 'test-session',
              claudeStatus: {
                primary: 'active',
                detail: 'thinking',
                health: 'ALIVE'
              }
            }
          }))
        }, 50)
      })

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const statusHandler = vi.fn()
      client.onStatusAll(statusHandler)

      await client.connect()
      await wait(100)

      expect(statusHandler).toHaveBeenCalledWith('test-session', {
        primary: 'active',
        detail: 'thinking',
        health: 'ALIVE'
      })

      // Check cache
      const cached = client.getStatus('test-session')
      expect(cached).toEqual({
        primary: 'active',
        detail: 'thinking',
        health: 'ALIVE'
      })

      client.disconnect()
    })

    it('should call specific session handler', async () => {
      server.on('connection', (ws) => {
        setTimeout(() => {
          ws.send(JSON.stringify({
            type: 'claude_status_updated',
            session: {
              name: 'my-session',
              claudeStatus: {
                primary: 'waiting',
                detail: 'permission',
                health: 'ALIVE'
              }
            }
          }))
        }, 50)
      })

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const handler = vi.fn()
      await client.connect()
      client.onStatus('my-session', handler)

      await wait(100)

      expect(handler).toHaveBeenCalledWith({
        primary: 'waiting',
        detail: 'permission',
        health: 'ALIVE'
      })

      client.disconnect()
    })

    it('should handle init message with multiple sessions', async () => {
      server.on('connection', (ws) => {
        ws.send(JSON.stringify({
          type: 'init',
          sessions: [
            {
              name: 'session-1',
              claudeStatus: { primary: 'idle', detail: 'ready', health: 'ALIVE' }
            },
            {
              name: 'session-2',
              claudeStatus: { primary: 'active', detail: 'thinking', health: 'ALIVE' }
            }
          ]
        }))
      })

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      await client.connect()
      await wait(50)

      const allStatuses = client.getAllStatuses()
      expect(allStatuses.size).toBe(2)
      expect(allStatuses.get('session-1')?.primary).toBe('idle')
      expect(allStatuses.get('session-2')?.primary).toBe('active')

      client.disconnect()
    })

    it('should handle session_created message', async () => {
      server.on('connection', (ws) => {
        setTimeout(() => {
          ws.send(JSON.stringify({
            type: 'session_created',
            session: {
              name: 'new-session',
              claudeStatus: { primary: 'idle', detail: 'ready', health: 'ALIVE' }
            }
          }))
        }, 50)
      })

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const allHandler = vi.fn()
      client.onStatusAll(allHandler)

      await client.connect()
      await wait(100)

      expect(allHandler).toHaveBeenCalledWith('new-session', expect.any(Object))
      expect(client.getStatus('new-session')).toBeDefined()

      client.disconnect()
    })

    it('should handle session_deleted message', async () => {
      server.on('connection', (ws) => {
        // First send init
        ws.send(JSON.stringify({
          type: 'init',
          sessions: [{ name: 'to-delete', claudeStatus: { primary: 'idle', detail: null, health: 'ALIVE' } }]
        }))

        // Then delete
        setTimeout(() => {
          ws.send(JSON.stringify({
            type: 'session_deleted',
            name: 'to-delete'
          }))
        }, 50)
      })

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      await client.connect()
      await wait(20)
      expect(client.getStatus('to-delete')).toBeDefined()

      await wait(50)
      expect(client.getStatus('to-delete')).toBeUndefined()

      client.disconnect()
    })
  })

  describe('Error Handling', () => {
    it('should emit error on server error message', async () => {
      server.on('connection', (ws) => {
        setTimeout(() => {
          ws.send(JSON.stringify({
            type: 'error',
            code: 'TEST_ERROR',
            message: 'Test error message'
          }))
        }, 50)
      })

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const errorHandler = vi.fn()
      client.onError(errorHandler)

      await client.connect()
      await wait(100)

      expect(errorHandler).toHaveBeenCalled()
      const error = errorHandler.mock.calls[0][0]
      expect(error.message).toContain('TEST_ERROR')

      client.disconnect()
    })

    it('should handle malformed messages gracefully', async () => {
      server.on('connection', (ws) => {
        setTimeout(() => {
          ws.send('not valid json')
        }, 50)
      })

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const errorHandler = vi.fn()
      client.onError(errorHandler)

      await client.connect()
      await wait(100)

      expect(errorHandler).toHaveBeenCalled()
      client.disconnect()
    })
  })

  describe('Reconnection', () => {
    it('should attempt reconnection when enabled', async () => {
      // Use different port for reconnection test to avoid port conflicts
      const reconnectPort = port + 1
      let reconnectServer = createMockServer(reconnectPort)
      await new Promise<void>(resolve => reconnectServer.on('listening', resolve))

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${reconnectPort}`,
        autoReconnect: true,
        reconnectIntervalMs: 100,
        maxReconnectAttempts: 5
      })

      // Track reconnection via events
      let connectCount = 0
      let disconnectCount = 0
      client.onConnect(() => connectCount++)
      client.onDisconnect(() => disconnectCount++)

      await client.connect()
      expect(client.isConnected).toBe(true)
      expect(connectCount).toBe(1)

      // Close server and wait for disconnect event
      const disconnectPromise = new Promise<void>(resolve => {
        const unsub = client.onDisconnect(() => { unsub(); resolve() })
      })
      await safeCloseServer(reconnectServer)
      await disconnectPromise
      expect(client.isConnected).toBe(false)

      // Restart server on same port
      reconnectServer = createMockServer(reconnectPort)
      await new Promise<void>(resolve => reconnectServer.on('listening', resolve))

      // Wait for reconnection (give more time for retry cycle)
      await wait(500)
      expect(client.isConnected).toBe(true)
      expect(connectCount).toBe(2) // Should have reconnected

      client.disconnect()
      await safeCloseServer(reconnectServer)
    }, 10000)

    it('should stop reconnecting after max attempts', async () => {
      const errorHandler = vi.fn()

      // Don't create server - force connection failure
      await new Promise<void>(resolve => server.close(() => resolve()))

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: true,
        reconnectIntervalMs: 50,
        maxReconnectAttempts: 2
      })

      client.onError(errorHandler)

      try {
        await client.connect()
      } catch {
        // Expected to fail
      }

      // Wait for reconnection attempts
      await wait(300)

      // Should have received max reconnect error
      const maxReconnectError = errorHandler.mock.calls.find(
        call => call[0].message.includes('Max reconnect')
      )
      expect(maxReconnectError).toBeDefined()

      client.disconnect()
    })
  })

  describe('Handler Management', () => {
    it('should allow removing connect handler', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const handler = vi.fn()
      const unsubscribe = client.onConnect(handler)
      unsubscribe()

      await client.connect()
      expect(handler).not.toHaveBeenCalled()

      client.disconnect()
    })

    it('should allow removing disconnect handler', async () => {
      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const handler = vi.fn()
      const unsubscribe = client.onDisconnect(handler)
      unsubscribe()

      await client.connect()
      client.disconnect()

      await wait(50)
      expect(handler).not.toHaveBeenCalled()
    })

    it('should allow removing error handler', async () => {
      server.on('connection', (ws) => {
        setTimeout(() => {
          ws.send(JSON.stringify({ type: 'error', code: 'E', message: 'test' }))
        }, 50)
      })

      const client = new DetectionClient({
        serverUrl: `ws://localhost:${port}`,
        autoReconnect: false
      })

      const handler = vi.fn()
      const unsubscribe = client.onError(handler)
      unsubscribe()

      await client.connect()
      await wait(100)

      expect(handler).not.toHaveBeenCalled()
      client.disconnect()
    })
  })
})
