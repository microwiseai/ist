import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Release compatibility (0.6.0): the existing `smon watch` approval path —
// gate MATCH → `imessenger approve <s> <n>` key, and NO_MATCH → bot → key —
// must behave exactly as before with P1 (passbook), P3 (breaker / responder
// modules) and 0aec502 (pre-fire re-check on by default) in the build.

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  approveWithKey: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
  captureSession: vi.fn(() => null),
}))

import { Approver, type NotificationSender, type SessionPermissionState } from '../approver.js'
import { AutoApproveRules } from '../autoApproveRules.js'
import { evaluateTierD } from '../deterministicGate.js'
import { approveSession, captureSession } from '../actions.js'
import type { ApprovalStrategy, ApprovalResult as StrategyResult } from '@ist/sbot'

const menu = (cmd: string) =>
  ` Bash command\n\n   ${cmd}\n   Run it\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don't ask again for: ${cmd.split(' ')[0]}:*\n   3. No\n\n Esc to cancel · Tab to amend`

let notifier: NotificationSender
let decide: ReturnType<typeof vi.fn>
const state = (): SessionPermissionState => ({ consecutiveApproves: 0 })

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(1_700_000_000_000)
  notifier = { notify: vi.fn(), log: vi.fn() }
  decide = vi.fn(async (): Promise<StrategyResult> => ({ decision: 'approve', reason: 'bot ok' }))
})
afterEach(() => vi.useRealTimers())

const approver = (extra: Record<string, unknown> = {}) =>
  new Approver({
    botStrategy: { name: 'bot', decide } as ApprovalStrategy,
    entryLevel: 'gate-then-bot',
    notifier,
    autoApproveRules: new AutoApproveRules(['^npm test']),
    ...extra,
  })

describe('legacy watch path — unchanged', () => {
  it('gate MATCH (rule) → imessenger approve with option 1 (never the remember option 2), bot not called', async () => {
    const r = await approver().handlePermission('w', menu('npm test'), state())
    expect(r.action).toBe('approved')
    expect(approveSession).toHaveBeenCalledTimes(1)
    expect(vi.mocked(approveSession).mock.calls[0]).toEqual(['w', 1, 'Yes'])
    expect(decide).not.toHaveBeenCalled()
  })

  it('NO_MATCH → bot approve → key', async () => {
    const r = await approver().handlePermission('w', menu('frobnicate --x'), state())
    expect(decide).toHaveBeenCalledTimes(1)
    expect(r.action).toBe('approved')
    expect(approveSession).toHaveBeenCalledTimes(1)
  })

  it('DENY → escalated critical, no key, no bot', async () => {
    const r = await approver().handlePermission('w', menu('rm -rf /'), state())
    expect(r.action).toBe('escalated')
    expect(approveSession).not.toHaveBeenCalled()
    expect(decide).not.toHaveBeenCalled()
  })

  it('pre-fire re-check: screen unreadable (default capture → null) → legacy behaviour', async () => {
    vi.mocked(captureSession).mockReturnValue(null)
    expect((await approver().handlePermission('w', menu('npm test'), state())).action).toBe('approved')
  })

  it('pre-fire re-check: live screen is the same prompt captured differently (-J joins, different indent) → fires', async () => {
    const long = `npm test -- ${'--flag '.repeat(30)}`.trim()
    // detection-time screen: the long command soft-wrapped across lines
    const wrapped = menu(long).replace(long, `${long.slice(0, 80)}\n${long.slice(80, 160)}\n${long.slice(160)}`)
    const live = `● earlier output\n${menu(long)}` // joined (-J) + extra history above
    const r = await approver({ captureScreen: () => live }).handlePermission('w', wrapped, state())
    expect(r.action).toBe('approved')
    expect(approveSession).toHaveBeenCalledTimes(1)
  })

  it('pre-fire re-check: prompt already closed → no key (stray-input fix)', async () => {
    const live = '● Bash(npm test)\n  ⎿  12 passed\n\n╭──────╮\n│ >    │\n╰──────╯'
    const r = await approver({ captureScreen: () => live }).handlePermission('w', menu('npm test'), state())
    expect(r.reason).toBe('suppressed:prompt-closed-before-fire')
    expect(approveSession).not.toHaveBeenCalled()
  })

  it('pre-fire re-check: a DIFFERENT prompt is now open → no key', async () => {
    const r = await approver({ captureScreen: () => menu('npm publish') }).handlePermission('w', menu('npm test'), state())
    expect(r.reason).toBe('suppressed:prompt-closed-before-fire')
    expect(approveSession).not.toHaveBeenCalled()
  })
})

describe('no passbook → gate verdicts identical', () => {
  const corpus = [
    'npm test', 'ls -la', 'git status', 'rm -rf /', 'git push origin main', "imessenger send m 'x'",
    'grep a b > out.txt', 'cd /tmp && ls', "python3 - <<'EOF'\nprint(1)\nEOF", 'for f in a; do ls $f; done',
    'cat ~/.ssh/id_rsa', 'ls */.claude/settings*.json', "smon allow add '^x'",
  ]
  it.each(corpus)('%s', (t) => {
    const req = { type: 'bash', action: 'execute', target: t, fullMatch: t } as never
    const rules = new AutoApproveRules(['^npm test', '^imessenger '])
    const a = evaluateTierD('w', req, { autoApproveRules: rules, unparseableRouting: 'policy' })
    const b = evaluateTierD('w', req, { autoApproveRules: rules, unparseableRouting: 'policy', passbook: [] })
    const c = evaluateTierD('w', req, { autoApproveRules: rules, unparseableRouting: 'policy', passbook: undefined, identity: { name: 'w' } })
    expect(b).toEqual(a)
    expect(c).toEqual(a)
  })
})
