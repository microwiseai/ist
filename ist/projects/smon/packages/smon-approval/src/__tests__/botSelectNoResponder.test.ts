import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Live bug 2026-10-09 (28 escalations, e.g. escalations/keeper-mgr-20261009-100745-703.txt):
// in the watch daemon (gate-then-bot, no structured responder wired) a bot
// answer `select N` escalated "select response but no responder configured"
// even for a plain 1/2/3 permission menu. Now: select of the plain one-time
// approve → the ordinary approval key; remember / reject / other → escalate
// with the reason.

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  approveWithKey: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
  captureSession: vi.fn(() => null),
}))

import { Approver, type NotificationSender } from '../approver.js'
import { resolveBotSelect } from '../promptSelection.js'
import { approveSession } from '../actions.js'
import type { ApprovalStrategy, ApprovalResult as StrategyResult } from '@ist/sbot'

// real screen (keeper-mgr 10:07:45), verbatim
const SCREEN = ` Bash command
 Check PoC worker screen once
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 │ tmux capture-pane -p -t ist--keeper-mgr-poc 2>/dev/null | grep -v '^\\s*$' | tail -12
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 This command requires approval

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for tmux capture-pane and grep -v '^\\s*$' commands in
      /home/crimson/manager24/workspace-center/integrated-session-tools/projects/context-keeper
   3. No

 Esc to cancel · Tab to amend`

let notifier: NotificationSender
beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(1_700_000_000_000)
  notifier = { notify: vi.fn(), log: vi.fn() }
})
afterEach(() => vi.useRealTimers())

const botSelects = (index: number) =>
  new Approver({
    botStrategy: {
      name: 'bot',
      decide: vi.fn(async (): Promise<StrategyResult> => ({
        decision: 'approve', reason: `select ${index}`, structured: { kind: 'select', index },
      } as StrategyResult)),
    } as ApprovalStrategy,
    entryLevel: 'gate-then-bot',
    notifier,
    // no structuredResponder — the watch daemon
  })

describe('watch daemon: bot `select N` with no structured responder', () => {
  it('select 1 (Yes) → ordinary approval key, option 1', async () => {
    const r = await botSelects(1).handlePermission('keeper-mgr', SCREEN, { consecutiveApproves: 0 })
    expect(r.action).toBe('approved')
    expect(approveSession).toHaveBeenCalledTimes(1)
    expect(vi.mocked(approveSession).mock.calls[0]).toEqual(['keeper-mgr', 1, 'Yes'])
  })

  it("select 2 (Yes, and don't ask again) → escalate, no key, reason says why", async () => {
    const r = await botSelects(2).handlePermission('keeper-mgr', SCREEN, { consecutiveApproves: 0 })
    expect(r.action).toBe('escalated')
    expect(r.reason).toBe('rich-response:select-not-approve')
    expect(r.notice?.message).toContain("don't-ask-again")
    expect(approveSession).not.toHaveBeenCalled()
  })

  it('select 3 (No) → escalate, no key', async () => {
    const r = await botSelects(3).handlePermission('keeper-mgr', SCREEN, { consecutiveApproves: 0 })
    expect(r.action).toBe('escalated')
    expect(approveSession).not.toHaveBeenCalled()
  })

  it('select 9 (not on the menu) → escalate', async () => {
    const r = await botSelects(9).handlePermission('keeper-mgr', SCREEN, { consecutiveApproves: 0 })
    expect(r.action).toBe('escalated')
    expect(r.notice?.message).toContain('not on the menu')
  })

  it('pre-fire re-check still applies: prompt closed → no key', async () => {
    const a = new Approver({
      botStrategy: { name: 'bot', decide: vi.fn(async () => ({ decision: 'approve', reason: 'x', structured: { kind: 'select', index: 1 } } as StrategyResult)) } as ApprovalStrategy,
      entryLevel: 'gate-then-bot',
      notifier,
      captureScreen: () => '● Bash(tmux capture-pane …)\n  ⎿  ok\n\n> ',
    })
    const r = await a.handlePermission('keeper-mgr', SCREEN, { consecutiveApproves: 0 })
    expect(r.reason).toBe('suppressed:prompt-closed-before-fire')
    expect(approveSession).not.toHaveBeenCalled()
  })
})

describe('resolveBotSelect', () => {
  it.each<[number, string]>([[1, 'fire'], [2, 'escalate'], [3, 'escalate']])('option %i → %s', (i, want) => {
    expect(resolveBotSelect(SCREEN, i).action).toBe(want)
  })
  it('no parseable menu → escalate', () => {
    expect(resolveBotSelect('working…', 1).action).toBe('escalate')
  })
})
