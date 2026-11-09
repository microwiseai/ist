import { describe, it, expect } from 'vitest'
import type {
  SessionState,
  SessionPermissionState,
  ApprovalResult,
  ApprovalHandler,
  MonitorOptions,
} from '../monitor.js'

/**
 * SessionMonitor unit tests
 *
 * Note: Full integration tests for SessionMonitor require:
 * - detection-server running
 * - tmux sessions
 *
 * These tests focus on type exports and interface contracts.
 */

describe('SessionMonitor types', () => {
  it('should export SessionState type', () => {
    const states: SessionState[] = ['idle', 'working', 'waiting', 'stopped']
    expect(states).toHaveLength(4)
  })

  it('should have correct SessionPermissionState interface', () => {
    const state: SessionPermissionState = {
      consecutiveApproves: 5,
    }
    expect(state.consecutiveApproves).toBe(5)
  })

  it('should have correct ApprovalResult interface', () => {
    const result: ApprovalResult = {
      action: 'approved',
      reason: 'safe operation',
      consecutiveApproves: 1,
    }
    expect(result.action).toBe('approved')
    expect(result.reason).toBe('safe operation')
    expect(result.consecutiveApproves).toBe(1)
  })

  it('should support all ApprovalResult actions', () => {
    const actions: ApprovalResult['action'][] = ['approved', 'rejected', 'escalated', 'skipped']
    expect(actions).toHaveLength(4)
  })
})

describe('ApprovalHandler interface', () => {
  it('should be implementable', async () => {
    const mockHandler: ApprovalHandler = {
      async handlePermission(session, screen, state) {
        return {
          action: 'approved',
          reason: 'test',
          consecutiveApproves: state.consecutiveApproves + 1,
        }
      },
    }

    const result = await mockHandler.handlePermission('worker-1', 'screen content', {
      consecutiveApproves: 0,
    })

    expect(result.action).toBe('approved')
    expect(result.consecutiveApproves).toBe(1)
  })

  it('should support escalation', async () => {
    const escalatingHandler: ApprovalHandler = {
      async handlePermission() {
        return {
          action: 'escalated',
          reason: 'dangerous operation',
          consecutiveApproves: 0,
        }
      },
    }

    const result = await escalatingHandler.handlePermission('worker-1', 'rm -rf /', {
      consecutiveApproves: 0,
    })

    expect(result.action).toBe('escalated')
  })
})

describe('MonitorOptions', () => {
  it('should require notifySession', () => {
    const options: MonitorOptions = {
      notifySession: 'manager',
    }
    expect(options.notifySession).toBe('manager')
  })

  it('should accept optional fields', () => {
    const handler: ApprovalHandler = {
      async handlePermission() {
        return { action: 'approved', reason: '', consecutiveApproves: 0 }
      },
    }

    const options: MonitorOptions = {
      notifySession: 'manager',
      interval: 2000,
      verbose: true,
      dryRun: true,
      approvalHandler: handler,
      waitingThreshold: 60000,
      serverUrl: 'http://localhost:3000',
      userId: 'testuser',
      patterns: ['worker-*'],
      expandPatternFn: (p) => [p.replace('*', '1')],
    }

    expect(options.interval).toBe(2000)
    expect(options.verbose).toBe(true)
    expect(options.approvalHandler).toBe(handler)
  })
})
