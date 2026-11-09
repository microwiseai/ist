import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Approver, type NotificationSender, type SessionPermissionState } from '../approver.js'
import type { ApprovalStrategy, ApprovalResult as BotDecision } from '@ist/sbot'

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
}))
import { approveSession, rejectSession } from '../actions.js'

// sbot 2.6.4: when the prompt being judged closes or changes before the bot
// answers, decide() returns the fail-safe { decision: 'escalate', discarded: true }.
// That escalation is about a prompt that is gone → no key, no notice; the next
// poll judges the prompt now on screen.

const screen = (cmd: string) => `● Bash(${cmd})\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No`
const DISCARDED = { decision: 'escalate', reason: 'target prompt closed or changed — decision discarded', riskLevel: 'moderate', discarded: true } as BotDecision

describe('bot decision discarded (prompt closed/changed while judging)', () => {
  let notifier: NotificationSender
  const state: SessionPermissionState = { consecutiveApproves: 0 }
  beforeEach(() => {
    vi.clearAllMocks()
    notifier = { notify: vi.fn(), log: vi.fn() }
  })

  it.each(['gate-then-bot', 'bot-first'] as const)('%s: no key, no notice, skipped', async (entryLevel) => {
    const bot: ApprovalStrategy = { name: 'bot', decide: vi.fn(async () => DISCARDED) }
    const a = new Approver({ botStrategy: bot, notifier, entryLevel })
    const r = await a.handlePermission('w', screen('frobnicate --xyz'), state)
    expect(r).toMatchObject({ action: 'skipped', reason: 'bot-decision-discarded' })
    expect(r.notice).toBeUndefined()
    expect(r.severity).toBeUndefined()
    expect(notifier.notify).not.toHaveBeenCalled()
    expect(approveSession).not.toHaveBeenCalled()
    expect(rejectSession).not.toHaveBeenCalled()
  })

  it('the next poll judges the prompt on screen afresh (not "already processed / escalated")', async () => {
    const decide = vi.fn<ApprovalStrategy['decide']>()
      .mockResolvedValueOnce(DISCARDED)
      .mockResolvedValueOnce({ decision: 'approve', reason: 'ok' })
    const a = new Approver({ botStrategy: { name: 'bot', decide }, notifier })
    expect((await a.handlePermission('w', screen('frobnicate --xyz'), state)).action).toBe('skipped')
    const r2 = await a.handlePermission('w', screen('frobnicate --xyz'), state)
    expect(decide).toHaveBeenCalledTimes(2)
    expect(r2.action).toBe('approved')
  })

  it('a normal bot escalate (not discarded) still escalates with a notice', async () => {
    const bot: ApprovalStrategy = { name: 'bot', decide: vi.fn(async () => ({ decision: 'escalate', reason: 'unsure', riskLevel: 'moderate' }) as BotDecision) }
    const a = new Approver({ botStrategy: bot, notifier })
    const r = await a.handlePermission('w', screen('frobnicate --xyz'), state)
    expect(r.action).toBe('escalated')
    expect(r.notice?.message).toBeTruthy()
  })
})
