import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Approver, type NotificationSender, type SessionPermissionState } from '../approver.js'
import { promptContextFingerprint } from '../promptContext.js'
import type { ApprovalStrategy } from '@ist/sbot'

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
}))

// 2026-10-10 16:30:20 smon-mgr (approve-only self-watch): a manager re-ran
// `imessenger approve smon-mgr-sbot 1` — a NEW prompt (idle → working →
// waiting in between) — and it was escalated as `approval-ineffective` because
// Layer C keyed on session + command only. Only a prompt that is STILL the same
// after the approval key may be called ineffective.

const CMD = 'imessenger approve smon-mgr-sbot 1'

/** Claude Code screen: transcript, pending header, ─ rule, Bash dialog. */
function screen(history: string[]): string {
  return [
    ...history,
    `● Bash(${CMD})`,
    '  ⎿  Waiting…',
    '',
    '─'.repeat(60),
    ' Bash command',
    ' Approve the sbot worker prompt',
    '╌'.repeat(60),
    ` ${CMD}`,
    '╌'.repeat(60),
    ' This command requires approval',
    '',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. No',
    '',
    ' Esc to cancel · Tab to amend',
  ].join('\n')
}

/** History after the k-th run of the command has completed. */
function historyAfter(k: number): string[] {
  const h = ['● Checking the sbot worker.']
  for (let i = 0; i < k; i++) h.push(`● Bash(${CMD})`, `  ⎿  [sent] approve ${i + 1}`, '', `● Worker prompt ${i + 1} handled.`, '')
  return h
}

describe('promptContextFingerprint', () => {
  it('is stable for the same waiting screen and changes when the transcript above the dialog moved on', () => {
    expect(promptContextFingerprint(screen(historyAfter(0)))).toBe(promptContextFingerprint(screen(historyAfter(0))))
    expect(promptContextFingerprint(screen(historyAfter(1)))).not.toBe(promptContextFingerprint(screen(historyAfter(0))))
  })
  it('ignores the dialog itself and trailing blanks', () => {
    const a = screen(historyAfter(1))
    expect(promptContextFingerprint(a.replace('❯ 1. Yes', '  1. Yes'))).toBe(promptContextFingerprint(a))
    expect(promptContextFingerprint(a.replace('● Worker prompt 1 handled.', '● Worker prompt 1 handled.   '))).toBe(promptContextFingerprint(a))
  })
})

describe('Layer C — the same command in a NEW prompt is not "approval-ineffective"', () => {
  let notifier: NotificationSender
  let bot: ApprovalStrategy
  const state: SessionPermissionState = { consecutiveApproves: 0 }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    notifier = { notify: vi.fn(), log: vi.fn() }
    bot = { name: 'bot', decide: vi.fn(async () => ({ decision: 'approve' as const, reason: 'ok' })) }
  })
  afterEach(() => vi.useRealTimers())

  const make = () => new Approver({ botStrategy: bot, notifier, circuitThreshold: 99 }) // isolate Layer C from Layer B

  it('a manager re-running the same command (new prompt each time) is approved every time', async () => {
    const a = make()
    for (let k = 0; k < 6; k++) {
      vi.setSystemTime(k * 16_000) // past SESSION_COOLDOWN and APPROVAL_RETRY_DELAY
      const r = await a.handlePermission('smon-mgr', screen(historyAfter(k)), state)
      expect(r.action, `run ${k + 1}`).toBe('approved')
    }
  })

  it('a new prompt shortly after (4 s, inside the 15 s retry window) is approved, not "waiting for effect"', async () => {
    const a = make()
    expect((await a.handlePermission('smon-mgr', screen(historyAfter(0)), state)).action).toBe('approved')
    vi.setSystemTime(6_000) // past the 5 s session cooldown only
    expect((await a.handlePermission('smon-mgr', screen(historyAfter(1)), state)).action).toBe('approved')
  })

  it('the SAME prompt still on screen after the approval key is still ineffective — with a notice', async () => {
    const a = make()
    const stuck = screen(historyAfter(2))
    const rs = []
    for (let k = 0; k < 5; k++) {
      vi.setSystemTime(k * 16_000)
      rs.push(await a.handlePermission('smon-mgr', stuck, state))
    }
    expect(rs.slice(0, 4).map((r) => r.action)).toEqual(['approved', 'approved', 'approved', 'approved'])
    expect(rs[4]).toMatchObject({ action: 'escalated', reason: 'approval-ineffective', severity: 'manual' })
    expect(rs[4].notice?.message).toContain('no effect')
    expect(rs[4].notice?.message).toContain(CMD)
  })

  it('after an "approval-ineffective" escalation, a new prompt for the same command is judged again (no 270 s silence)', async () => {
    const a = make()
    const stuck = screen(historyAfter(2))
    for (let k = 0; k < 5; k++) {
      vi.setSystemTime(k * 16_000)
      await a.handlePermission('smon-mgr', stuck, state)
    }
    // the same stuck prompt stays suppressed (already escalated) …
    vi.setSystemTime(5 * 16_000)
    expect((await a.handlePermission('smon-mgr', stuck, state)).action).toBe('skipped')
    // … but once the human answered it and the manager ran the command again:
    vi.setSystemTime(6 * 16_000)
    expect((await a.handlePermission('smon-mgr', screen(historyAfter(3)), state)).action).toBe('approved')
  })
})
