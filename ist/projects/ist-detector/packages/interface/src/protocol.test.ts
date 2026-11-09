/**
 * Protocol tests - Constants and type validation
 */

import { describe, it, expect } from 'vitest'
import {
  DEFAULT_SERVER_PORT,
  DEFAULT_POLL_INTERVAL_MS,
  SESSION_TIMEOUT_MS,
  WS_BUFFER_THRESHOLD,
  type CliType,
  type ClientRole,
  type AgentRegisterMessage,
  type AgentCaptureMessage,
  type UISubscribeMessage,
  type SessionStatus,
  type CaptureData,
  type TokenUsageInfo
} from './protocol.js'

describe('Protocol Constants', () => {
  it('should have correct default server port', () => {
    expect(DEFAULT_SERVER_PORT).toBe(3100)
  })

  it('should have correct poll interval', () => {
    expect(DEFAULT_POLL_INTERVAL_MS).toBe(200)
  })

  it('should have correct session timeout', () => {
    expect(SESSION_TIMEOUT_MS).toBe(300000)  // 5 minutes
  })

  it('should have correct WebSocket buffer threshold', () => {
    expect(WS_BUFFER_THRESHOLD).toBe(64 * 1024)
  })
})

describe('Type Definitions', () => {
  describe('CliType', () => {
    it('should accept valid CLI types', () => {
      const claude: CliType = 'claude'
      const cursor: CliType = 'cursor'
      const unknown: CliType = 'unknown'

      expect(claude).toBe('claude')
      expect(cursor).toBe('cursor')
      expect(unknown).toBe('unknown')
    })
  })

  describe('ClientRole', () => {
    it('should accept valid client roles', () => {
      const agent: ClientRole = 'agent'
      const ui: ClientRole = 'ui'
      const legacyUi: ClientRole = 'legacy-ui'

      expect(agent).toBe('agent')
      expect(ui).toBe('ui')
      expect(legacyUi).toBe('legacy-ui')
    })
  })
})

describe('Message Types', () => {
  describe('AgentRegisterMessage', () => {
    it('should construct valid agent register message', () => {
      const msg: AgentRegisterMessage = {
        type: 'register',
        role: 'agent',
        sessionId: 'test-session-123',
        cliType: 'claude',
        machineId: 'machine-001',
        userId: 'user@example.com',
        profile: 'default'
      }

      expect(msg.type).toBe('register')
      expect(msg.role).toBe('agent')
      expect(msg.sessionId).toBe('test-session-123')
      expect(msg.cliType).toBe('claude')
    })

    it('should allow minimal agent register message', () => {
      const msg: AgentRegisterMessage = {
        type: 'register',
        role: 'agent',
        sessionId: 'minimal-session',
        cliType: 'cursor'
      }

      expect(msg.type).toBe('register')
      expect(msg.machineId).toBeUndefined()
    })
  })

  describe('AgentCaptureMessage', () => {
    it('should construct valid capture message', () => {
      const captureData: CaptureData = {
        tailContent: '> Task completed successfully',
        timestamp: '2024-01-15T10:30:00Z'
      }

      const msg: AgentCaptureMessage = {
        type: 'capture',
        sessionId: 'session-001',
        data: captureData
      }

      expect(msg.type).toBe('capture')
      expect(msg.data.tailContent).toContain('Task completed')
    })

    it('should allow optional token usage', () => {
      const tokenUsage: TokenUsageInfo = {
        inputTokens: 1000,
        outputTokens: 500,
        cacheCreationTokens: 100,
        cacheReadTokens: 200,
        totalTokens: 1800,
        costUSD: 0, estimatedCostUSD: 0.025,
        messageCount: 5
      }

      const msg: AgentCaptureMessage = {
        type: 'capture',
        sessionId: 'session-001',
        data: {
          tailContent: 'test content',
          timestamp: new Date().toISOString()
        },
        tokenUsage
      }

      expect(msg.tokenUsage?.totalTokens).toBe(1800)
      expect(msg.tokenUsage?.estimatedCostUSD).toBe(0.025)
    })
  })

  describe('UISubscribeMessage', () => {
    it('should construct subscribe message with single session', () => {
      const msg: UISubscribeMessage = {
        type: 'subscribe',
        sessionId: 'session-001'
      }

      expect(msg.type).toBe('subscribe')
      expect(msg.sessionId).toBe('session-001')
    })

    it('should construct subscribe message with multiple sessions', () => {
      const msg: UISubscribeMessage = {
        type: 'subscribe',
        sessionIds: ['session-001', 'session-002', 'session-003']
      }

      expect(msg.type).toBe('subscribe')
      expect(msg.sessionIds).toHaveLength(3)
    })
  })
})

describe('SessionStatus', () => {
  it('should construct valid session status', () => {
    const status: SessionStatus = {
      primary: 'active',
      health: 'ALIVE'
    }

    expect(status.primary).toBe('active')
    expect(status.health).toBe('ALIVE')
  })

  it('should allow optional reason field', () => {
    const status: SessionStatus = {
      primary: 'idle',
      health: 'DEAD',
      reason: {
        primary: 'Connection lost'
      }
    }

    expect(status.reason?.primary).toBe('Connection lost')
  })
})

describe('CaptureData', () => {
  it('should construct minimal capture data', () => {
    const data: CaptureData = {
      tailContent: 'Terminal output here',
      timestamp: '2024-01-15T10:30:00.000Z'
    }

    expect(data.tailContent).toBe('Terminal output here')
    expect(data.ansiContent).toBeUndefined()
  })

  it('should allow optional ANSI content', () => {
    const data: CaptureData = {
      tailContent: 'Clean text',
      ansiContent: '\x1b[32mGreen text\x1b[0m',
      timestamp: new Date().toISOString()
    }

    expect(data.ansiContent).toContain('\x1b[32m')
  })
})

describe('TokenUsageInfo', () => {
  it('should track all token fields', () => {
    const usage: TokenUsageInfo = {
      inputTokens: 5000,
      outputTokens: 2000,
      cacheCreationTokens: 500,
      cacheReadTokens: 1000,
      totalTokens: 8500,
      costUSD: 0, estimatedCostUSD: 0.15,
      messageCount: 10
    }

    expect(usage.inputTokens + usage.outputTokens + usage.cacheCreationTokens + usage.cacheReadTokens)
      .toBe(usage.totalTokens)
    expect(usage.messageCount).toBe(10)
  })
})
