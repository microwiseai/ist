import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Approver, bridgeStructured, NotificationSender, SessionPermissionState, StructuredResponder } from '../approver.js'
import type { ApprovalStrategy, ApprovalResult as StrategyResult, StructuredDecision } from '@ist/sbot'

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  approveWithKey: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
}))
vi.mock('../allowedTools.js', () => ({
  shouldAutoApprove: vi.fn(() => ({ approved: false })),
}))

import { approveSession } from '../actions.js'
import { shouldAutoApprove } from '../allowedTools.js'

/** Parseable NO_MATCH permission WITH a visible menu (→ reaches the bot in L2). */
function permScreen(command: string): string {
  return `● Bash(${command})\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No`
}
const NO_MATCH = permScreen('frobnicate --xyz')
const state: SessionPermissionState = { consecutiveApproves: 0 }

/** Build an Approver whose bot returns `botResult`, with an optional responder. */
function makeApprover(
  botResult: Partial<StrategyResult>,
  opts: { responder?: StructuredResponder; circuitThreshold?: number; circuitRateLimit?: number; requireVisibleMenu?: boolean } = {}
) {
  const notifier: NotificationSender = { notify: vi.fn(), log: vi.fn() }
  const decide = vi.fn(async (): Promise<StrategyResult> => ({
    decision: 'approve',
    reason: 'bot ok',
    riskLevel: 'safe',
    ...botResult,
  }))
  const botStrategy: ApprovalStrategy = { name: 'test-bot', decide }
  const responder = opts.responder ?? vi.fn(async () => ({ ok: true, ops: ['fired'] }))
  const approver = new Approver({
    botStrategy,
    entryLevel: 'gate-then-bot',
    notifier,
    structuredResponder: responder as StructuredResponder,
    circuitThreshold: opts.circuitThreshold,
    circuitRateLimit: opts.circuitRateLimit,
    requireVisibleMenu: opts.requireVisibleMenu,
  })
  return { approver, decide, responder: responder as ReturnType<typeof vi.fn>, notifier }
}

describe('bridgeStructured — StructuredDecision → StructuredResponse', () => {
  it('maps the 4 rich kinds (with reason)', () => {
    expect(bridgeStructured({ kind: 'select', index: 3 }, 'r')).toEqual({ kind: 'select', index: 3, reason: 'r' })
    expect(bridgeStructured({ kind: 'multiSelect', indices: [1, 3] })).toEqual({ kind: 'multiSelect', indices: [1, 3] })
    expect(bridgeStructured({ kind: 'text', text: 'hi' })).toEqual({ kind: 'text', text: 'hi' })
    expect(bridgeStructured({ kind: 'selectThenText', index: 2, text: 'why' }, 'r')).toEqual({
      kind: 'selectThenText', index: 2, text: 'why', reason: 'r',
    })
  })
  it('returns null for the non-rich kinds (handled by the legacy decision path)', () => {
    for (const kind of ['approve', 'reject', 'escalate', 'abstain'] as const) {
      expect(bridgeStructured({ kind } as StructuredDecision)).toBeNull()
    }
  })
})

describe('WS4 Track3 — Approver routes rich decisions to the responder', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(shouldAutoApprove).mockReturnValue({ approved: false })
  })

  it('rich multiSelect → responder called with bridged response; approved; legacy key NOT used', async () => {
    const { approver, responder } = makeApprover({ structured: { kind: 'multiSelect', indices: [1, 3] }, reason: 'both safe' })
    const r = await approver.handlePermission('s', NO_MATCH, state)
    expect(responder).toHaveBeenCalledTimes(1)
    expect(responder).toHaveBeenCalledWith('s', { kind: 'multiSelect', indices: [1, 3], reason: 'both safe' }, undefined)
    expect(r.action).toBe('approved')
    expect(approveSession).not.toHaveBeenCalled()
  })

  it('rich select → responder called with {select,index}', async () => {
    const { approver, responder } = makeApprover({ structured: { kind: 'select', index: 2 } })
    const r = await approver.handlePermission('s', NO_MATCH, state)
    expect(responder).toHaveBeenCalledWith('s', expect.objectContaining({ kind: 'select', index: 2 }), undefined)
    expect(r.action).toBe('approved')
  })

  it('rich text / selectThenText route to the responder', async () => {
    for (const structured of [
      { kind: 'text', text: 'hold' } as StructuredDecision,
      { kind: 'selectThenText', index: 1, text: 'note' } as StructuredDecision,
    ]) {
      vi.clearAllMocks()
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: false })
      const { approver, responder } = makeApprover({ structured })
      const r = await approver.handlePermission('s', NO_MATCH, state)
      expect(responder).toHaveBeenCalledTimes(1)
      expect(r.action).toBe('approved')
    }
  })

  it('plain approve (no structured) → legacy key path, responder NOT called', async () => {
    const { approver, responder } = makeApprover({ structured: undefined })
    const r = await approver.handlePermission('s', NO_MATCH, state)
    expect(responder).not.toHaveBeenCalled()
    expect(approveSession).toHaveBeenCalledWith('s', 1, 'Yes')
    expect(r.action).toBe('approved')
  })

  it('structured{approve} (non-rich) → legacy key path, responder NOT called', async () => {
    const { approver, responder } = makeApprover({ structured: { kind: 'approve' } })
    const r = await approver.handlePermission('s', NO_MATCH, state)
    expect(responder).not.toHaveBeenCalled()
    expect(approveSession).toHaveBeenCalled()
    expect(r.action).toBe('approved')
  })

  describe('hard-guards hold on the rich path (responder never fires unsafely)', () => {
    it('no visible menu (queued input) → suppressed, responder NOT called', async () => {
      const queued = '● Bash(frobnicate --xyz)\n❯ 1. Yes\n  2. No\n❯ Press up to edit queued messages'
      const { approver, responder } = makeApprover({ structured: { kind: 'multiSelect', indices: [1] } })
      const r = await approver.handlePermission('s', queued, state)
      expect(r.action).toBe('skipped')
      expect(r.reason).toContain('suppressed')
      expect(responder).not.toHaveBeenCalled()
    })

    it('circuit OPEN at threshold → escalate before firing, responder NOT called', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-08-12T00:00:00Z'))
      try {
        const { approver, responder } = makeApprover(
          { structured: { kind: 'multiSelect', indices: [1] } },
          { circuitRateLimit: 1 } // design v2 §12: distinct targets → rate ceiling
        )
        // 1st rich fire succeeds (window 0 < threshold 1). Distinct NO_MATCH
        // targets so each reaches the bot (SAFE commands would MATCH and bypass it).
        const r1 = await approver.handlePermission('s', permScreen('frobnicate --aaa'), state)
        expect(r1.action).toBe('approved')
        expect(responder).toHaveBeenCalledTimes(1)
        // 2nd (distinct target, >5s later) trips the circuit → escalate, no 2nd fire.
        vi.setSystemTime(new Date('2026-08-12T00:00:06Z'))
        const r2 = await approver.handlePermission('s', permScreen('frobnicate --bbb'), state)
        expect(r2.action).toBe('escalated')
        expect(r2.reason).toContain('circuit-open')
        expect(responder).toHaveBeenCalledTimes(1) // still 1 — the 2nd was blocked
      } finally {
        vi.useRealTimers()
      }
    })

    it('denylist DENY → escalate critical, never reaches the responder', async () => {
      const { approver, responder } = makeApprover({ structured: { kind: 'multiSelect', indices: [1] } })
      const r = await approver.handlePermission('s', permScreen('rm -rf /'), state)
      expect(r.action).toBe('escalated')
      expect(r.severity).toBe('critical')
      expect(responder).not.toHaveBeenCalled()
    })
  })

  describe('responder failure / absence → safe outcomes', () => {
    it('no responder configured + rich → escalate (fail-safe, no silent drop)', async () => {
      const notifier: NotificationSender = { notify: vi.fn(), log: vi.fn() }
      const decide = vi.fn(async (): Promise<StrategyResult> => ({
        decision: 'approve', reason: 'r', riskLevel: 'safe', structured: { kind: 'multiSelect', indices: [1] },
      }))
      const approver = new Approver({ botStrategy: { name: 'b', decide }, entryLevel: 'gate-then-bot', notifier })
      const r = await approver.handlePermission('s', NO_MATCH, state)
      expect(r.action).toBe('escalated')
      expect(r.reason).toContain('no-responder')
      expect(approveSession).not.toHaveBeenCalled()
    })

    it('responder returns {ok:false} → skipped structured-fire-failed', async () => {
      const responder = vi.fn(async () => ({ ok: false, ops: [] }))
      const { approver } = makeApprover({ structured: { kind: 'text', text: 'x' } }, { responder })
      const r = await approver.handlePermission('s', NO_MATCH, state)
      expect(r.action).toBe('skipped')
      expect(r.reason).toBe('structured-fire-failed')
    })

    it('responder throws → treated as failure (skipped), never propagates', async () => {
      const responder = vi.fn(async () => { throw new Error('driver down') })
      const { approver } = makeApprover({ structured: { kind: 'text', text: 'x' } }, { responder })
      const r = await approver.handlePermission('s', NO_MATCH, state)
      expect(r.action).toBe('skipped')
      expect(r.reason).toBe('structured-fire-failed')
    })
  })
})
