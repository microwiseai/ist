/**
 * Server interface tests - Type validation and interface compliance
 */

import { describe, it, expect } from 'vitest'
import type {
  DetectionServerConfig,
  ManagedSession,
  ISessionManager,
  MessageContext,
  IMessageHandler,
  IStatusDetector,
  IBroadcaster,
  IDetectionServer,
  ServerStats,
  AgentClientInfo,
  UIClientInfo,
  ClientInfo
} from './server.js'
import type { SessionStatus, CaptureData } from './protocol.js'

describe('DetectionServerConfig', () => {
  it('should accept minimal config', () => {
    const config: DetectionServerConfig = {}

    expect(config.port).toBeUndefined()
    expect(config.debug).toBeUndefined()
  })

  it('should accept full config', () => {
    const config: DetectionServerConfig = {
      port: 8080,
      debug: true,
      sessionTimeoutMs: 120000,
      cleanupIntervalMs: 60000
    }

    expect(config.port).toBe(8080)
    expect(config.debug).toBe(true)
    expect(config.sessionTimeoutMs).toBe(120000)
  })
})

describe('ManagedSession', () => {
  it('should construct valid managed session', () => {
    const session: ManagedSession = {
      sessionId: 'session-001',
      cliType: 'claude',
      status: {
        primary: 'active',
        health: 'ALIVE'
      },
      lastUpdate: new Date(),
      agentConnected: true,
      startedAt: new Date()
    }

    expect(session.sessionId).toBe('session-001')
    expect(session.cliType).toBe('claude')
    expect(session.agentConnected).toBe(true)
  })

  it('should allow optional fields', () => {
    const session: ManagedSession = {
      sessionId: 'session-002',
      cliType: 'cursor',
      machineId: 'machine-abc',
      userId: 'user@example.com',
      profile: 'work',
      status: {
        primary: 'idle',
        health: 'ALIVE'
      },
      lastUpdate: new Date(),
      agentConnected: false,
      tokenUsage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 150,
        costUSD: 0, estimatedCostUSD: 0.01,
        messageCount: 2
      },
      startedAt: new Date()
    }

    expect(session.machineId).toBe('machine-abc')
    expect(session.tokenUsage?.totalTokens).toBe(150)
  })
})

describe('MessageContext', () => {
  it('should construct minimal context', () => {
    const ctx: MessageContext = {
      clientId: 'client-123'
    }

    expect(ctx.clientId).toBe('client-123')
    expect(ctx.role).toBeUndefined()
  })

  it('should construct full context', () => {
    const ctx: MessageContext = {
      clientId: 'client-456',
      role: 'agent',
      machineId: 'machine-001',
      sessionId: 'session-001'
    }

    expect(ctx.role).toBe('agent')
    expect(ctx.sessionId).toBe('session-001')
  })
})

describe('ServerStats', () => {
  it('should construct valid server stats', () => {
    const stats: ServerStats = {
      agentCount: 5,
      uiClientCount: 3,
      sessionCount: 5,
      sessionIds: ['s1', 's2', 's3', 's4', 's5'],
      uptimeMs: 3600000
    }

    expect(stats.agentCount).toBe(5)
    expect(stats.sessionIds).toHaveLength(5)
    expect(stats.uptimeMs).toBe(3600000)
  })
})

describe('ClientInfo Types', () => {
  describe('AgentClientInfo', () => {
    it('should construct valid agent client info', () => {
      const info: AgentClientInfo = {
        role: 'agent',
        sessionId: 'primary-session',
        sessionIds: new Set(['primary-session', 'secondary-session']),
        cliType: 'claude',
        captureCount: 42,
        connectedAt: new Date(),
        lastActivity: new Date()
      }

      expect(info.role).toBe('agent')
      expect(info.sessionIds.size).toBe(2)
      expect(info.captureCount).toBe(42)
    })
  })

  describe('UIClientInfo', () => {
    it('should construct valid UI client info', () => {
      const info: UIClientInfo = {
        role: 'ui',
        machineId: 'desktop-001',
        subscribedSessions: new Set(['session-a', 'session-b']),
        connectedAt: new Date(),
        lastActivity: new Date()
      }

      expect(info.role).toBe('ui')
      expect(info.subscribedSessions.has('session-a')).toBe(true)
    })
  })

  describe('ClientInfo union', () => {
    it('should discriminate by role', () => {
      const clients: ClientInfo[] = [
        {
          role: 'agent',
          sessionId: 's1',
          sessionIds: new Set(['s1']),
          cliType: 'claude',
          captureCount: 10,
          connectedAt: new Date(),
          lastActivity: new Date()
        },
        {
          role: 'ui',
          subscribedSessions: new Set(),
          connectedAt: new Date(),
          lastActivity: new Date()
        },
        {
          role: undefined,
          connectedAt: new Date(),
          lastActivity: new Date()
        }
      ]

      const agents = clients.filter((c): c is AgentClientInfo => c.role === 'agent')
      const uis = clients.filter((c): c is UIClientInfo => c.role === 'ui')

      expect(agents).toHaveLength(1)
      expect(uis).toHaveLength(1)
    })
  })
})

describe('Interface Compliance', () => {
  it('ISessionManager should define required methods', () => {
    // Mock implementation to verify interface shape
    const mockManager: ISessionManager = {
      getSessions: () => new Map(),
      getSession: (_id: string) => undefined,
      upsertSession: (id: string, _data) => ({
        sessionId: id,
        cliType: 'unknown',
        status: { primary: 'idle', health: 'ALIVE' },
        lastUpdate: new Date(),
        agentConnected: false,
        startedAt: new Date()
      }),
      removeSession: () => true,
      getSessionList: () => [],
      cleanupStaleSessions: () => []
    }

    expect(mockManager.getSessions()).toBeInstanceOf(Map)
    expect(mockManager.getSessionList()).toEqual([])
  })

  it('IStatusDetector should define required methods', () => {
    const mockDetector: IStatusDetector = {
      detect: (_data: CaptureData) => ({
        primary: 'idle',
        health: 'ALIVE'
      } as SessionStatus),
      reset: () => {}
    }

    const result = mockDetector.detect({
      tailContent: 'test',
      timestamp: new Date().toISOString()
    })

    expect(result.primary).toBe('idle')
  })

  it('IBroadcaster should define required methods', () => {
    const broadcasts: string[] = []

    const mockBroadcaster: IBroadcaster = {
      broadcastToUI: () => { broadcasts.push('ui') },
      broadcastToSubscribed: () => { broadcasts.push('subscribed') },
      broadcastToMachine: () => { broadcasts.push('machine') },
      sendToClient: () => true
    }

    mockBroadcaster.broadcastToUI({ type: 'registered', role: 'ui' })
    mockBroadcaster.broadcastToSubscribed('s1', { type: 'registered', role: 'ui' })

    expect(broadcasts).toEqual(['ui', 'subscribed'])
  })
})
