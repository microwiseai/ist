/**
 * @fileoverview Type validation tests for @ist/detection-types
 *
 * Tests type guards and validates type structures at runtime.
 */
import { describe, it, expect } from 'vitest'
import type {
  PrimaryStatus,
  HealthState,
  TokenUsage,
  DetectionReason,
  DetectionResult,
  ServerSession,
  StatusPattern,
  StatusChangeEvent
} from './index'
// CLI 목록 SSOT — 로컬 사본(틀린 ['claude','cursor','unknown']) 제거하고 실제 export 검증.
import {
  REAL_CLI_TYPES,
  ALL_CLI_TYPES,
  isCliType,
  isRealCliType,
  normalizeCliType
} from './index'

// ============================================================================
// Type Guard Utilities (for testing)
// ============================================================================

const PRIMARY_STATUSES: PrimaryStatus[] = ['idle', 'active', 'waiting', 'stuck', 'dead']
const HEALTH_STATES: HealthState[] = ['ALIVE', 'STUCK', 'RECOVERED', 'DEAD']

/**
 * Type guard for PrimaryStatus
 */
function isPrimaryStatus(value: unknown): value is PrimaryStatus {
  return typeof value === 'string' && PRIMARY_STATUSES.includes(value as PrimaryStatus)
}

/**
 * Type guard for HealthState
 */
function isHealthState(value: unknown): value is HealthState {
  return typeof value === 'string' && HEALTH_STATES.includes(value as HealthState)
}

/**
 * Type guard for TokenUsage
 */
function isTokenUsage(value: unknown): value is TokenUsage {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.inputTokens === 'number' &&
    typeof v.outputTokens === 'number' &&
    typeof v.cacheCreationTokens === 'number' &&
    typeof v.cacheReadTokens === 'number' &&
    typeof v.totalTokens === 'number' &&
    typeof v.estimatedCostUSD === 'number'
  )
}

/**
 * Type guard for DetectionResult
 */
function isDetectionResult(value: unknown): value is DetectionResult {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.cliType === 'string' &&
    isPrimaryStatus(v.primary) &&
    isHealthState(v.health) &&
    typeof v.timestamp === 'string' &&
    typeof v.unchangedCount === 'number' &&
    typeof v.isReady === 'boolean' &&
    typeof v.isProcessing === 'boolean' &&
    typeof v.isIdle === 'boolean'
  )
}

// ============================================================================
// Tests
// ============================================================================

describe('PrimaryStatus', () => {
  it('accepts valid status values', () => {
    expect(isPrimaryStatus('idle')).toBe(true)
    expect(isPrimaryStatus('active')).toBe(true)
    expect(isPrimaryStatus('waiting')).toBe(true)
    expect(isPrimaryStatus('stuck')).toBe(true)
    expect(isPrimaryStatus('dead')).toBe(true)
  })

  it('rejects invalid status values', () => {
    expect(isPrimaryStatus('running')).toBe(false)
    expect(isPrimaryStatus('stopped')).toBe(false)
    expect(isPrimaryStatus('')).toBe(false)
    expect(isPrimaryStatus(null)).toBe(false)
    expect(isPrimaryStatus(undefined)).toBe(false)
    expect(isPrimaryStatus(123)).toBe(false)
  })

  it('has exactly 5 valid values', () => {
    expect(PRIMARY_STATUSES).toHaveLength(5)
  })
})

describe('HealthState', () => {
  it('accepts valid health states', () => {
    expect(isHealthState('ALIVE')).toBe(true)
    expect(isHealthState('STUCK')).toBe(true)
    expect(isHealthState('RECOVERED')).toBe(true)
    expect(isHealthState('DEAD')).toBe(true)
  })

  it('rejects lowercase variants', () => {
    expect(isHealthState('alive')).toBe(false)
    expect(isHealthState('stuck')).toBe(false)
  })

  it('rejects invalid health states', () => {
    expect(isHealthState('HEALTHY')).toBe(false)
    expect(isHealthState('UNKNOWN')).toBe(false)
  })

  it('has exactly 4 valid values', () => {
    expect(HEALTH_STATES).toHaveLength(4)
  })
})

describe('CliType (목록 SSOT)', () => {
  it('REAL_CLI_TYPES = 실제 4종', () => {
    expect([...REAL_CLI_TYPES]).toEqual(['claude', 'cursor', 'codex', 'gemini'])
  })

  it('ALL_CLI_TYPES = 4종 + unknown (5)', () => {
    expect([...ALL_CLI_TYPES]).toEqual(['claude', 'cursor', 'codex', 'gemini', 'unknown'])
  })

  it('isCliType: 4종 + unknown 수용', () => {
    for (const t of ['claude', 'cursor', 'codex', 'gemini', 'unknown']) {
      expect(isCliType(t)).toBe(true)
    }
  })

  it('isCliType: 미지원/빈값/비문자열 거부', () => {
    expect(isCliType('vscode')).toBe(false)
    expect(isCliType('copilot')).toBe(false)
    expect(isCliType('')).toBe(false)
    expect(isCliType(null)).toBe(false)
    expect(isCliType(123)).toBe(false)
  })

  it('isRealCliType: 4종 수용, unknown은 거부', () => {
    for (const t of ['claude', 'cursor', 'codex', 'gemini']) {
      expect(isRealCliType(t)).toBe(true)
    }
    expect(isRealCliType('unknown')).toBe(false)
    expect(isRealCliType('vscode')).toBe(false)
  })

  it('normalizeCliType: trim + 소문자 + 검증', () => {
    expect(normalizeCliType('  CODEX ')).toBe('codex')
    expect(normalizeCliType('Claude')).toBe('claude')
    expect(normalizeCliType('unknown')).toBe('unknown')
    expect(normalizeCliType('vscode')).toBeNull()
    expect(normalizeCliType('')).toBeNull()
  })
})

describe('TokenUsage', () => {
  it('accepts valid token usage object', () => {
    const tokenUsage: TokenUsage = {
      inputTokens: 1000,
      outputTokens: 500,
      cacheCreationTokens: 100,
      cacheReadTokens: 200,
      totalTokens: 1800,
      estimatedCostUSD: 0.05
    }
    expect(isTokenUsage(tokenUsage)).toBe(true)
  })

  it('accepts token usage with optional fields', () => {
    const tokenUsage: TokenUsage = {
      sessionId: 'session-123',
      inputTokens: 1000,
      outputTokens: 500,
      cacheCreationTokens: 100,
      cacheReadTokens: 200,
      totalTokens: 1800,
      estimatedCostUSD: 0.05,
      model: 'claude-3-opus',
      messageCount: 10,
      lastUpdated: new Date().toISOString()
    }
    expect(isTokenUsage(tokenUsage)).toBe(true)
  })

  it('rejects incomplete token usage', () => {
    expect(isTokenUsage({ inputTokens: 100 })).toBe(false)
    expect(isTokenUsage({})).toBe(false)
    expect(isTokenUsage(null)).toBe(false)
  })

  it('rejects token usage with wrong types', () => {
    expect(isTokenUsage({
      inputTokens: '1000', // should be number
      outputTokens: 500,
      cacheCreationTokens: 100,
      cacheReadTokens: 200,
      totalTokens: 1800,
      estimatedCostUSD: 0.05
    })).toBe(false)
  })
})

describe('DetectionResult', () => {
  const validDetectionResult: DetectionResult = {
    cliType: 'claude',
    primary: 'active',
    health: 'ALIVE',
    timestamp: new Date().toISOString(),
    unchangedCount: 0,
    isReady: false,
    isProcessing: true,
    isIdle: false
  }

  it('accepts valid detection result', () => {
    expect(isDetectionResult(validDetectionResult)).toBe(true)
  })

  it('accepts detection result with optional fields', () => {
    const result: DetectionResult = {
      ...validDetectionResult,
      reason: { primary: 'tool running' },
      tailContent: 'last 100 chars...',
      userInputDetected: true,
      userInputTimestamp: new Date().toISOString()
    }
    expect(isDetectionResult(result)).toBe(true)
  })

  it('rejects detection result with invalid primary status', () => {
    const result = {
      ...validDetectionResult,
      primary: 'invalid'
    }
    expect(isDetectionResult(result)).toBe(false)
  })

  it('rejects detection result with invalid health state', () => {
    const result = {
      ...validDetectionResult,
      health: 'healthy'
    }
    expect(isDetectionResult(result)).toBe(false)
  })

  it('rejects incomplete detection result', () => {
    expect(isDetectionResult({ cliType: 'claude' })).toBe(false)
    expect(isDetectionResult({})).toBe(false)
  })
})

describe('ServerSession', () => {
  it('validates minimal server session structure', () => {
    const session: ServerSession = {
      name: 'test-session',
      claudeStatus: null
    }
    expect(session.name).toBe('test-session')
    expect(session.claudeStatus).toBeNull()
  })

  it('validates full server session structure', () => {
    const session: ServerSession = {
      name: 'test-session',
      claudeStatus: {
        primary: 'active',
        health: 'ALIVE'
      },
      cliType: 'claude',
      tokenUsage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheCreationTokens: 10,
        cacheReadTokens: 20,
        totalTokens: 180,
        estimatedCostUSD: 0.01
      },
      claudeSessionId: 'session-id-123',
      profile: 'default',
      lastStatusChange: Date.now(),
      userId: 'user-123'
    }
    expect(session.name).toBe('test-session')
    expect(session.claudeStatus?.primary).toBe('active')
    expect(session.cliType).toBe('claude')
  })
})

describe('StatusPattern', () => {
  it('validates status pattern structure', () => {
    const pattern: StatusPattern = {
      name: 'thinking',
      pattern: /Thinking\.\.\./,
      description: 'Detects thinking indicator'
    }
    expect(pattern.name).toBe('thinking')
    expect(pattern.pattern).toBeInstanceOf(RegExp)
    expect(pattern.pattern.test('Thinking...')).toBe(true)
  })
})

describe('StatusChangeEvent', () => {
  it('validates status change event structure', () => {
    const previousStatus: DetectionResult = {
      cliType: 'claude',
      primary: 'idle',
      health: 'ALIVE',
      timestamp: new Date().toISOString(),
      unchangedCount: 5,
      isReady: true,
      isProcessing: false,
      isIdle: true
    }

    const currentStatus: DetectionResult = {
      cliType: 'claude',
      primary: 'active',
      health: 'ALIVE',
      timestamp: new Date().toISOString(),
      unchangedCount: 0,
      isReady: false,
      isProcessing: true,
      isIdle: false
    }

    const event: StatusChangeEvent = {
      sessionName: 'test-session',
      previousStatus,
      currentStatus,
      timestamp: Date.now()
    }

    expect(event.sessionName).toBe('test-session')
    expect(event.previousStatus?.primary).toBe('idle')
    expect(event.currentStatus.primary).toBe('active')
    expect(typeof event.timestamp).toBe('number')
  })

  it('allows null previousStatus for new sessions', () => {
    const event: StatusChangeEvent = {
      sessionName: 'new-session',
      previousStatus: null,
      currentStatus: {
        cliType: 'claude',
        primary: 'idle',
        health: 'ALIVE',
        timestamp: new Date().toISOString(),
        unchangedCount: 0,
        isReady: true,
        isProcessing: false,
        isIdle: true
      },
      timestamp: Date.now()
    }

    expect(event.previousStatus).toBeNull()
  })
})

describe('DetectionReason', () => {
  it('validates detection reason structure', () => {
    const reason: DetectionReason = {
      primary: 'Tool execution detected',
      health: 'Normal response time'
    }
    expect(reason.primary).toBe('Tool execution detected')
  })

  it('allows partial detection reason', () => {
    const reason: DetectionReason = {
      primary: 'Idle state'
    }
    expect(reason.primary).toBe('Idle state')
    expect(reason.health).toBeUndefined()
  })

  it('allows empty detection reason', () => {
    const reason: DetectionReason = {}
    expect(reason.primary).toBeUndefined()
  })
})
