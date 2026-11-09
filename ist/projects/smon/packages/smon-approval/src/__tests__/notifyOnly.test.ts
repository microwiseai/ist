/**
 * Notify-only: smon must send ZERO keys to a notify-only session on every
 * path (approve, approve-key, reject, rich select/multiSelect/text/
 * selectThenText, retries) and only produce a manager notice.
 *
 * The spy sits at the LOWEST layer — child_process (what `imessenger key` (execFileSync),
 * and `tmux send-keys` go through) — plus the injected
 * structuredResponder, so no wrapper can hide a keystroke. (`imessenger key`
 * goes through execFileSync.)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('child_process', async (orig) => ({
  ...(await orig<typeof import('child_process')>()),
  execSync: vi.fn(() => ''),
  // imessenger key succeeds; tmux capture-pane fails (screen unreadable → the
  // pre-fire re-check keeps the legacy behaviour, as before execFileSync was mocked)
  execFileSync: vi.fn((cmd: string) => {
    if (cmd === 'tmux') throw new Error('no tmux in tests')
    return ''
  }),
  spawnSync: vi.fn(() => ({ status: 0 })),
  spawn: vi.fn(() => ({ unref() {}, on() {} })),
}))
vi.mock('../allowedTools.js', () => ({ shouldAutoApprove: vi.fn(() => ({ approved: false })) }))

import * as cp from 'child_process'
import { Approver, NotificationSender, SessionPermissionState, EntryLevel } from '../approver.js'
import { KeySender } from '../keySender.js'
import type { ApprovalStrategy, ApprovalResult as StrategyResult } from '@ist/sbot'

function dialog(command: string): string {
  return [
    '● Bash(' + command + ')',
    '─'.repeat(80),
    ' Bash command',
    '   ' + command,
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. No',
    ' Esc to cancel · Tab to amend',
  ].join('\n')
}
const SAFE = dialog('git status')
const DENY = dialog('rm -rf /')
const AMBIG = dialog('frobnicate --x')
const state: SessionPermissionState = { consecutiveApproves: 0 }

/** Every key-delivering call that reached the OS layer. */
function keyCalls(): string[] {
  const calls: string[] = []
  for (const c of vi.mocked(cp.execSync).mock.calls) calls.push(String(c[0]))
  for (const c of vi.mocked(cp.execFileSync).mock.calls) if (c[0] !== 'tmux' || !(c[1] as string[])?.includes('capture-pane')) calls.push(`${c[0]} ${(c[1] as string[] | undefined)?.join(' ') ?? ''}`)
  for (const c of vi.mocked(cp.spawnSync).mock.calls) calls.push(`${c[0]} ${(c[1] as string[] | undefined)?.join(' ') ?? ''}`)
  for (const c of vi.mocked(cp.spawn).mock.calls) calls.push(`${c[0]} ${(c[1] as string[] | undefined)?.join(' ') ?? ''}`)
  return calls.filter((s) => /imessenger|send-keys|tmux/.test(s))
}

function make(opts: {
  entryLevel?: EntryLevel
  bot?: StrategyResult['decision']
  structured?: StrategyResult['structured']
  policy?: (s: string) => boolean
  approvalKey?: boolean
}) {
  const notifier: NotificationSender = { notify: vi.fn(), log: vi.fn() }
  const decide = vi.fn(async (): Promise<StrategyResult> => ({
    decision: opts.bot ?? 'approve',
    reason: 'bot',
    ...(opts.structured ? { structured: opts.structured } : {}),
  }))
  const botStrategy: ApprovalStrategy | undefined = opts.bot ? { name: 'test-bot', decide } : undefined
  const structuredResponder = vi.fn(async () => ({ ok: true, ops: ['1'] }))
  const approver = new Approver({
    notifier,
    botStrategy,
    entryLevel: opts.entryLevel ?? 'gate-then-bot',
    structuredResponder,
    notifyOnly: opts.policy ?? ((s) => s === 'exp'),
    ...(opts.approvalKey
      ? {
          cliTypeResolver: () => 'codex',
          permissionExtractor: () => ({ kind: 'exec', target: 'git status' }),
          approvalKeyResolver: () => ({ keys: 'y', sendEnter: false, named: false }),
        }
      : {}),
  })
  return { approver, decide, structuredResponder, notifier }
}

describe('notify-only — zero keys on every path', () => {
  beforeEach(() => vi.clearAllMocks())

  const cases: Array<[string, Parameters<typeof make>[0], string]> = [
    ['Tier D MATCH (would auto-approve)', { entryLevel: 'gate-only' }, SAFE],
    ['Tier D DENY', { entryLevel: 'gate-only' }, DENY],
    ['bot approve (plain)', { bot: 'approve' }, AMBIG],
    ['bot reject', { bot: 'reject' }, AMBIG],
    ['bot rich select', { bot: 'approve', structured: { kind: 'select', index: 2 } as never }, AMBIG],
    ['bot rich multiSelect', { bot: 'approve', structured: { kind: 'multiSelect', indices: [1, 2] } as never }, AMBIG],
    ['bot rich text', { bot: 'approve', structured: { kind: 'text', text: 'hello' } as never }, AMBIG],
    ['bot rich selectThenText', { bot: 'approve', structured: { kind: 'selectThenText', index: 3, text: 'x' } as never }, AMBIG],
    ['bot-first approve', { entryLevel: 'bot-first', bot: 'approve' }, SAFE],
    ['codex adapter approve-key', { entryLevel: 'gate-only', approvalKey: true }, 'Would you like to run the following command?\n$ git status\nPress enter to confirm or esc to cancel'],
  ]

  for (const [name, opts, screen] of cases) {
    it(`${name}: notice only, bot not consulted, no keys`, async () => {
      const { approver, decide, structuredResponder } = make(opts)
      const r = await approver.handlePermission('exp', screen, state)
      expect(r.action).toBe('escalated')
      expect(r.reason).toBe('notify-only')
      expect(r.notice!.message.split('\n')[0]).toMatch(/NOTIFY-ONLY: prompt waiting, no keys sent \(/)
      expect(r.notice!.message).toContain('──────── screen: prompt ────────')
      expect(decide).not.toHaveBeenCalled()
      expect(structuredResponder).not.toHaveBeenCalled()
      expect(keyCalls()).toEqual([])
    })
  }

  it('reference verdict text: MATCH → would auto-approve, DENY → critical', async () => {
    const m = await make({ entryLevel: 'gate-only' }).approver.handlePermission('exp', SAFE, state)
    expect(m.notice!.message).toMatch(/would auto-approve: tierD:/)
    expect(m.severity).toBe('manual')
    const d = await make({ entryLevel: 'gate-only' }).approver.handlePermission('exp', DENY, state)
    expect(d.notice!.message).toMatch(/would escalate as DENY: /)
    expect(d.severity).toBe('critical')
    const b = await make({ bot: 'approve' }).approver.handlePermission('exp', AMBIG, state)
    expect(b.notice!.message).toMatch(/would ask the bot: /)
  })

  it('unparseable prompt: tagged notice, no keys', async () => {
    const r = await make({}).approver.handlePermission('exp', '☐ Pick\n 1. a\n 2. b\nEnter to select · Esc to cancel', state)
    expect(r.reason).toBe('unparseable-permission')
    expect(r.notice!.message).toMatch(/^NOTIFY-ONLY: Unparseable/)
    expect(keyCalls()).toEqual([])
  })

  it('repeated polls of the same prompt → one notice, then Already escalated', async () => {
    const { approver } = make({ entryLevel: 'gate-only' })
    const r1 = await approver.handlePermission('exp', SAFE, state)
    const r2 = await approver.handlePermission('exp', SAFE, state)
    const r3 = await approver.handlePermission('exp', SAFE, state)
    expect(r1.action).toBe('escalated')
    expect([r2.action, r3.action]).toEqual(['skipped', 'skipped'])
    expect(r2.reason).toContain('Already escalated')
    expect(keyCalls()).toEqual([])
  })

  it('other sessions keep normal behaviour (policy is per-session)', async () => {
    const r = await make({ entryLevel: 'gate-only' }).approver.handlePermission('normal', SAFE, state)
    expect(r.action).toBe('approved')
    expect(keyCalls()).toEqual(['imessenger key normal 1 --expect Yes'])
  })

  it('retry path: marker set after a first approval → later retries send nothing', async () => {
    vi.useFakeTimers()
    try {
      let notify = false
      const { approver } = make({ entryLevel: 'gate-only', policy: () => notify })
      vi.setSystemTime(0)
      expect((await approver.handlePermission('exp', SAFE, state)).action).toBe('approved')
      expect(keyCalls()).toHaveLength(1)
      notify = true
      for (const t of [16_000, 32_000, 48_000, 64_000]) {
        vi.setSystemTime(t)
        await approver.handlePermission('exp', SAFE, state)
      }
      expect(keyCalls()).toHaveLength(1) // only the pre-marker approval
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('KeySender — lowest-layer backstop', () => {
  beforeEach(() => vi.clearAllMocks())

  it('blocks approve/approve-key/reject/structured and logs, even when the Approver branch was skipped', async () => {
    const log = vi.fn()
    const responder = vi.fn(async () => ({ ok: true, ops: [] }))
    const ks = new KeySender({ isNotifyOnly: () => true, log, structuredResponder: responder })
    expect(ks.approve('exp', 1)).toBe(false)
    expect(ks.approveKey('exp', { keys: 'y', sendEnter: false, named: false })).toBe(false)
    expect(ks.reject('exp')).toBe(false)
    expect(await ks.structured('exp', { kind: 'text', text: 'x' } as never)).toEqual({ ok: false, ops: [] })
    expect(responder).not.toHaveBeenCalled()
    expect(keyCalls()).toEqual([])
    expect(ks.blocked).toBe(4)
    expect(log.mock.calls.map((c) => c[0]).every((m: string) => m.includes('[NOTIFY-ONLY] exp: BLOCKED'))).toBe(true)
  })

  it('a policy that flips between the decision and the fire still blocks the key', async () => {
    let calls = 0
    const policy = () => calls++ > 0 // false for the early check, true at fire time
    const { approver } = make({ entryLevel: 'gate-only', policy })
    const r = await approver.handlePermission('exp', SAFE, state)
    expect(r.action).toBe('skipped')
    expect(r.reason).toBe('approve-failed')
    expect(keyCalls()).toEqual([])
  })

  it('a throwing policy fails CLOSED (no keys)', () => {
    const ks = new KeySender({ isNotifyOnly: () => { throw new Error('boom') } })
    expect(ks.reject('exp')).toBe(false)
    expect(keyCalls()).toEqual([])
  })

  it('no policy → keys pass through', () => {
    new KeySender().reject('s')
    expect(keyCalls()).toEqual(['imessenger key s Escape'])
  })
})

describe('QA LOW-4 / LOW-5a', () => {
  beforeEach(() => vi.clearAllMocks())

  it('fresh fire-time policy blocks keys even when the cached decision policy is stale (marker just set)', async () => {
    const notifier: NotificationSender = { notify: vi.fn(), log: vi.fn() }
    const approver = new Approver({
      notifier,
      entryLevel: 'gate-only',
      notifyOnly: () => false, // cached view: not yet notify-only
      notifyOnlyAtFire: () => true, // fresh read at fire time: marker is set
    })
    const r = await approver.handlePermission('exp', SAFE, state)
    expect(r.action).toBe('skipped')
    expect(r.reason).toBe('approve-failed')
    expect(keyCalls()).toEqual([])
  })

  it('the package index does not export unguarded key actions', async () => {
    const idx = await import('../index.js')
    expect('approveSession' in idx).toBe(false)
    expect('rejectSession' in idx).toBe(false)
    expect('approveWithKey' in idx).toBe(false)
    expect('KeySender' in idx).toBe(true)
  })
})
