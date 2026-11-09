import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// imessenger key migration (messenger-cli 0.6.0): exit 7 (no dialog) / 8
// (--expect mismatch) / no parsed option → escalate, never retried, never a
// blind '1'.

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  approveWithKey: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
  captureSession: vi.fn(() => null),
}))

import { Approver, type NotificationSender, type SessionPermissionState } from '../approver.js'
import { AutoApproveRules } from '../autoApproveRules.js'
import { approveSession, approveWithKey } from '../actions.js'

const menu = (cmd: string) =>
  ` Bash command\n\n   ${cmd}\n   Run it\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don't ask again for: ${cmd.split(' ')[0]}:*\n   3. No\n\n Esc to cancel · Tab to amend`

let notifier: NotificationSender
const state = (): SessionPermissionState => ({ consecutiveApproves: 0 })

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(1_700_000_000_000)
  notifier = { notify: vi.fn(), log: vi.fn() }
})
afterEach(() => vi.useRealTimers())

const approver = (extra: Record<string, unknown> = {}) =>
  new Approver({ entryLevel: 'gate-only', notifier, autoApproveRules: new AutoApproveRules(['^npm test']), ...extra })

describe('imessenger key refusal → escalate (no retry)', () => {
  it.each([
    ['no-dialog', 'imessenger key: no open dialog (exit 7)'],
    ['expect-mismatch', 'imessenger key: screen does not match "Yes" (exit 8)'],
  ] as const)('%s → escalated manual; the same prompt is not re-fired', async (refused, detail) => {
    vi.mocked(approveSession).mockReturnValue({ refused, detail } as never)
    const a = approver()
    const r = await a.handlePermission('w', menu('npm test'), state())
    expect(r.action).toBe('escalated')
    expect(r.reason).toBe(`key-refused:${refused}`)
    expect(r.severity).toBe('manual')
    expect(r.notice?.message).toContain(detail)
    expect(approveSession).toHaveBeenCalledWith('w', 1, 'Yes')

    vi.setSystemTime(1_700_000_005_000)
    const again = await a.handlePermission('w', menu('npm test'), state())
    expect(again.action).not.toBe('approved')
    expect(approveSession).toHaveBeenCalledTimes(1)
  })

  it('transient failure (false) keeps the old skipped/approve-failed path', async () => {
    vi.mocked(approveSession).mockReturnValue(false)
    const r = await approver().handlePermission('w', menu('npm test'), state())
    expect(r.action).toBe('skipped')
    expect(r.reason).toBe('approve-failed')
  })

  it('menu that cannot be parsed → escalated, no key at all (no blind 1)', async () => {
    const screen = ' Bash command\n\n   npm test\n\n Do you want to proceed?\n ❯ Yes\n   No\n Esc to cancel'
    const r = await approver({ requireVisibleMenu: false }).handlePermission('w', screen, state())
    expect(approveSession).not.toHaveBeenCalled()
    expect(r.action).not.toBe('approved')
  })

  it('adapter key refusal (codex exit 7) → escalated', async () => {
    vi.mocked(approveWithKey).mockReturnValue({ refused: 'no-dialog', detail: 'exit 7' } as never)
    const a = approver({
      cliTypeResolver: () => 'codex',
      approvalKeyResolver: () => ({ keys: 'y', sendEnter: false, named: false }),
    })
    const r = await a.handlePermission('cx', menu('npm test'), state())
    expect(approveWithKey).toHaveBeenCalledTimes(1)
    expect(r.action).toBe('escalated')
    expect(r.reason).toBe('key-refused:no-dialog')
  })
})
