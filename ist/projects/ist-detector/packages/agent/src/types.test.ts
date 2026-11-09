/**
 * Types module tests - Type validation
 */

import { describe, it, expect } from 'vitest'
import type {
  SessionStatus,
  TokenUsageInfo,
  RegisterMessage,
  CaptureMessage,
  UnregisterMessage,
  DetectionRequest,
  RegisteredMessage,
  StatusMessage,
  ErrorMessage,
  ServerMessage,
  AgentConfig,
  CaptureResult
} from './types.js'

describe('SessionStatus', () => {
  it('should accept valid status values', () => {
    const status: SessionStatus = {
      primary: 'active',
      detail: 'working',
      health: 'ALIVE'
    }

    expect(status.primary).toBe('active')
    expect(status.health).toBe('ALIVE')
  })

  it('should accept all primary status values', () => {
    const statuses: SessionStatus['primary'][] = ['idle', 'active', 'waiting', 'stuck', 'dead']

    statuses.forEach(primary => {
      const status: SessionStatus = { primary, detail: null, health: 'ALIVE' }
      expect(status.primary).toBe(primary)
    })
  })

  it('should accept all health values', () => {
    const healthStates: SessionStatus['health'][] = ['ALIVE', 'STUCK', 'RECOVERED', 'DEAD']

    healthStates.forEach(health => {
      const status: SessionStatus = { primary: 'idle', detail: null, health }
      expect(status.health).toBe(health)
    })
  })

  it('should allow optional reason', () => {
    const status: SessionStatus = {
      primary: 'stuck',
      detail: 'timeout',
      health: 'STUCK',
      reason: { primary: 'No response', detail: 'Exceeded 30s' }
    }

    expect(status.reason?.primary).toBe('No response')
  })
})

describe('TokenUsageInfo', () => {
  it('should construct valid token usage', () => {
    const usage: TokenUsageInfo = {
      inputTokens: 1000,
      outputTokens: 500,
      cacheCreationTokens: 100,
      cacheReadTokens: 200,
      totalTokens: 1800,
      estimatedCostUSD: 0.025,
      messageCount: 5
    }

    expect(usage.totalTokens).toBe(1800)
    expect(usage.estimatedCostUSD).toBe(0.025)
  })
})

describe('Agent Messages', () => {
  describe('RegisterMessage', () => {
    it('should construct valid register message', () => {
      const msg: RegisterMessage = {
        type: 'register',
        role: 'agent',
        sessionId: 'test-session',
        cliType: 'claude',
        machineId: 'machine-001',
        userId: 'user@example.com',
        profile: 'default'
      }

      expect(msg.type).toBe('register')
      expect(msg.role).toBe('agent')
    })

    it('should allow minimal register message', () => {
      const msg: RegisterMessage = {
        type: 'register',
        role: 'agent',
        sessionId: 'session',
        cliType: 'cursor'
      }

      expect(msg.machineId).toBeUndefined()
    })
  })

  describe('CaptureMessage', () => {
    it('should construct valid capture message', () => {
      const msg: CaptureMessage = {
        type: 'capture',
        sessionId: 'session-001',
        data: {
          tailContent: 'Terminal output',
          timestamp: '2024-01-15T10:00:00Z'
        }
      }

      expect(msg.type).toBe('capture')
      expect(msg.data.tailContent).toBe('Terminal output')
    })

    it('should allow optional ANSI content and token usage', () => {
      const msg: CaptureMessage = {
        type: 'capture',
        sessionId: 'session-001',
        data: {
          tailContent: 'Clean text',
          ansiContent: '\x1b[32mGreen\x1b[0m',
          timestamp: new Date().toISOString()
        },
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 50,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 150,
          estimatedCostUSD: 0.01,
          messageCount: 1
        }
      }

      expect(msg.data.ansiContent).toContain('\x1b')
      expect(msg.tokenUsage?.totalTokens).toBe(150)
    })
  })

  describe('UnregisterMessage', () => {
    it('should construct valid unregister message', () => {
      const msg: UnregisterMessage = {
        type: 'unregister',
        sessionId: 'session-to-remove'
      }

      expect(msg.type).toBe('unregister')
    })
  })

  describe('DetectionRequest', () => {
    it('should construct valid detection request', () => {
      const req: DetectionRequest = {
        type: 'detect',
        sessionId: 'session-001',
        cliType: 'claude',
        data: {
          tailContent: 'Terminal output',
          timestamp: new Date().toISOString()
        }
      }

      expect(req.type).toBe('detect')
      expect(req.cliType).toBe('claude')
    })
  })
})

describe('Server Messages', () => {
  describe('RegisteredMessage', () => {
    it('should construct valid registered message', () => {
      const msg: RegisteredMessage = {
        type: 'registered',
        role: 'agent',
        sessionId: 'session-001'
      }

      expect(msg.type).toBe('registered')
    })
  })

  describe('StatusMessage', () => {
    it('should construct valid status message', () => {
      const msg: StatusMessage = {
        type: 'status',
        sessionId: 'session-001',
        status: {
          primary: 'active',
          detail: 'working',
          health: 'ALIVE'
        },
        processingTimeMs: 15
      }

      expect(msg.processingTimeMs).toBe(15)
    })
  })

  describe('ErrorMessage', () => {
    it('should construct valid error message', () => {
      const msg: ErrorMessage = {
        type: 'error',
        code: 'SESSION_NOT_FOUND',
        message: 'Session does not exist'
      }

      expect(msg.code).toBe('SESSION_NOT_FOUND')
    })
  })

  describe('ServerMessage union', () => {
    it('should discriminate by type', () => {
      const messages: ServerMessage[] = [
        { type: 'registered', role: 'agent', sessionId: 's1' },
        { type: 'status', sessionId: 's1', status: { primary: 'idle', detail: null, health: 'ALIVE' }, processingTimeMs: 10 },
        { type: 'error', code: 'ERR', message: 'Error' },
        { type: 'pong' },
        { type: 'stats' },
        { type: 'result', status: { primary: 'active', detail: null, health: 'ALIVE' }, processingTimeMs: 5 }
      ]

      const registered = messages.filter(m => m.type === 'registered')
      const errors = messages.filter(m => m.type === 'error')

      expect(registered).toHaveLength(1)
      expect(errors).toHaveLength(1)
    })
  })
})

describe('AgentConfig', () => {
  it('should define required and optional fields', () => {
    const config: AgentConfig = {
      serverUrl: 'ws://localhost:3100',
      sessionName: 'test-session',
      cliType: 'claude',
      pollIntervalMs: 200,
      tailLines: 100
    }

    expect(config.serverUrl).toBe('ws://localhost:3100')
    expect(config.useLegacyProtocol).toBeUndefined()
  })

  it('should allow callback functions', () => {
    const statusCalls: string[] = []

    const config: AgentConfig = {
      serverUrl: 'ws://localhost:3100',
      sessionName: 'test-session',
      cliType: 'claude',
      pollIntervalMs: 200,
      tailLines: 100,
      onStatus: (status) => statusCalls.push(status.primary),
      onError: (err) => console.error(err),
      onConnect: () => {},
      onDisconnect: () => {},
      onRegistered: () => {}
    }

    config.onStatus?.({ primary: 'active', detail: null, health: 'ALIVE' })
    expect(statusCalls).toEqual(['active'])
  })
})

describe('CaptureResult', () => {
  it('should construct valid capture result', () => {
    const result: CaptureResult = {
      content: 'Terminal output here\nLine 2\nLine 3',
      lineCount: 3,
      capturedAt: new Date()
    }

    expect(result.lineCount).toBe(3)
    expect(result.capturedAt).toBeInstanceOf(Date)
  })
})
