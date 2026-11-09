import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  approveWithKey: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
  captureSession: vi.fn(() => null),
}))

import { Approver, type NotificationSender } from '../approver.js'
import { parseScope, viewFor, type PassEntry } from '../passbook.js'
import { approveSession } from '../actions.js'

// a-cli request (0.6.6): ApproverOptions.passbookFor(session) → { passbook, identity }
// merged into that session's Tier D options; absent → behaviour unchanged.

const menu = (cmd: string) =>
  ` Bash command\n\n   ${cmd}\n   Run it\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend`
const fleet = parseScope('fleet')
const entry = (id: string, effect: PassEntry['effect'], cmd: string, scope = 'fleet'): PassEntry => {
  const s = parseScope(scope)
  return { id, scope: s.ok ? s.value : (fleet.ok ? fleet.value : { kind: 'fleet' }), effect, match: { cmd }, by: 'owner', at: 't' }
}

let notifier: NotificationSender
beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(1_700_000_000_000)
  notifier = { notify: vi.fn(), log: vi.fn() }
})
afterEach(() => vi.useRealTimers())

const gateOnly = (extra: Record<string, unknown> = {}) => new Approver({ notifier, entryLevel: 'gate-only', ...extra })

describe('ApproverOptions.passbookFor', () => {
  it('pass entry applies only to the session it is given for', async () => {
    const entries = [entry('p_fz', 'pass', 'frobnicate')]
    const a = gateOnly({ passbookFor: (s: string) => (s === 'w1' ? { passbook: entries, identity: { name: 'w1' } } : undefined) })
    expect((await a.handlePermission('w1', menu('frobnicate --x'), { consecutiveApproves: 0 })).action).toBe('approved')
    vi.setSystemTime(1_700_000_010_000)
    expect((await a.handlePermission('w2', menu('frobnicate --x'), { consecutiveApproves: 0 })).action).toBe('escalated')
    expect(approveSession).toHaveBeenCalledTimes(1)
  })

  it('block entry turns a SAFE command into a DENY for that session only', async () => {
    const entries = [entry('p_ls', 'block', 'ls')]
    const a = gateOnly({ passbookFor: (s: string) => (s === 'w1' ? { passbook: entries } : undefined) })
    const r1 = await a.handlePermission('w1', menu('ls -la'), { consecutiveApproves: 0 })
    expect(r1.action).toBe('escalated')
    expect(r1.reason).toContain('passbook:p_ls')
    vi.setSystemTime(1_700_000_010_000)
    expect((await a.handlePermission('w2', menu('ls -la'), { consecutiveApproves: 0 })).action).toBe('approved')
  })

  it('identity scopes the entries (crew:M applies to M\'s workers only)', async () => {
    const entries = [entry('p_crew', 'pass', 'frobnicate', 'crew:smon-mgr')]
    const ids: Record<string, { name: string; manager?: string }> = { w1: { name: 'w1', manager: 'smon-mgr' }, w2: { name: 'w2', manager: 'glpkg-mgr' } }
    const a = gateOnly({ passbookFor: (s: string) => ({ passbook: entries, identity: ids[s] }) })
    expect((await a.handlePermission('w1', menu('frobnicate'), { consecutiveApproves: 0 })).action).toBe('approved')
    vi.setSystemTime(1_700_000_010_000)
    expect((await a.handlePermission('w2', menu('frobnicate'), { consecutiveApproves: 0 })).action).toBe('escalated')
  })

  it('accepts a prebuilt PassbookView', async () => {
    const view = viewFor([entry('p_v', 'pass', 'frobnicate')], { name: 'w1' })
    const a = gateOnly({ passbookFor: () => ({ passbook: view }) })
    expect((await a.handlePermission('w1', menu('frobnicate'), { consecutiveApproves: 0 })).action).toBe('approved')
  })

  it('absent / undefined / throwing → behaviour unchanged', async () => {
    for (const extra of [{}, { passbookFor: () => undefined }, { passbookFor: () => { throw new Error('x') } }]) {
      vi.mocked(approveSession).mockClear()
      const a = gateOnly(extra)
      expect((await a.handlePermission('w', menu('frobnicate'), { consecutiveApproves: 0 })).action).toBe('escalated')
      vi.setSystemTime(Date.now() + 10_000)
      expect((await a.handlePermission('w', menu('ls -la'), { consecutiveApproves: 0 })).action).toBe('approved')
      vi.setSystemTime(Date.now() + 10_000)
    }
  })
})
