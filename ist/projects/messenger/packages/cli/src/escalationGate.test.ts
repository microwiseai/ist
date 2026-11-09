import { describe, it, expect } from 'vitest'
import {
  readLive, escalationsFor, sessionAliases, parseApprovalConfig, resolveIdentity, isApprover, decideGate, isSmonProcess,
  LIVE_STALE_AFTER_MS, type LiveIo, type GateInput, type LiveEscalation, type ApprovalConfig, type Identity, type IdentityIo,
} from './escalationGate.js'
import { targetSig } from './dialogParse.js'

const NOW = 1_800_000_000_000
const CMD = 'glpkg publish --push false 2>&1 | tail -8'
const SIG = targetSig(CMD)
const OTHER_SIG = targetSig('npm test')

// ── readLive ────────────────────────────────────────────────────────────────

function io(files: Record<string, unknown>, alive: number[] = [], now = NOW): LiveIo {
  return {
    list: () => Object.keys(files),
    read: (n) => (typeof files[n] === 'string' ? (files[n] as string) : JSON.stringify(files[n])),
    isAlive: (pid) => alive.includes(pid),
    now,
  }
}
const liveFile = (pid: number, sessions: unknown[], lastUpdated = NOW - 1000) => ({ schemaVersion: 1, pid, startedAt: 1, lastUpdated, sessions })
const waitingEsc = (session: string, esc: LiveEscalation, role = 'primary') =>
  ({ session, role, state: 'waiting', waitingStatus: 'escalated', escalation: { at: 1, reason: 'r', file: null, delivery: 'delivered', ...esc } })

describe('readLive (smon live contract v1)', () => {
  it('merges every fresh file; a session may appear in several files / roles', () => {
    const r = readLive(io({
      '1.json': liveFile(1, [waitingEsc('w', { verdict: 'deny', sig: SIG })]),
      '2.json': liveFile(2, [waitingEsc('w', { verdict: 'uncertain', sig: SIG }, 'self-watch'), { session: 'x', state: 'idle' }]),
    }, [1, 2]))
    expect(r.status).toBe('fresh')
    expect(r.sessions.map((s) => s.session)).toEqual(['w', 'w', 'x'])
    expect(escalationsFor(r, new Set(['w'])).map((e) => e.verdict)).toEqual(['deny', 'uncertain'])
  })

  it('stale: dead pid or lastUpdated older than 30s → ignored; nothing fresh → none', () => {
    const r = readLive(io({
      '1.json': liveFile(1, [waitingEsc('w', { verdict: 'deny', sig: SIG })]), // dead
      '2.json': liveFile(2, [waitingEsc('w', { verdict: 'deny', sig: SIG })], NOW - LIVE_STALE_AFTER_MS - 1),
    }, [2]))
    expect(r).toEqual({ status: 'none', sessions: [] })
    expect(readLive(io({}))).toEqual({ status: 'none', sessions: [] })
  })

  it("a live daemon's broken file → unreadable (fail-closed); a dead one's is ignored", () => {
    expect(readLive(io({ '3.json': '{not json' }, [3])).status).toBe('unreadable')
    expect(readLive(io({ '3.json': { schemaVersion: 2, lastUpdated: NOW, sessions: [] } }, [3])).status).toBe('unreadable')
    expect(readLive(io({ '3.json': '{not json' }, [])).status).toBe('none')
  })

  it('dir unreadable → unreadable; non-<pid>.json names are skipped', () => {
    expect(readLive({ ...io({}), list: () => { throw new Error('EACCES') } }).status).toBe('unreadable')
    expect(readLive(io({ 'x.tmp': 'junk' }, [1])).status).toBe('none')
  })

  it('escalationsFor: only waiting + escalated, by IST or tmux name', () => {
    const r = readLive(io({ '1.json': liveFile(1, [
      waitingEsc('w', { verdict: 'deny', sig: SIG }),
      { session: 'w', state: 'waiting', waitingStatus: 'judging', escalation: null },
    ]) }, [1]))
    expect(escalationsFor(r, sessionAliases({ name: 'w', tmuxSession: 'ist--w' }))).toHaveLength(1)
    expect(escalationsFor(r, sessionAliases({ name: 'ist--w', tmuxSession: 'ist--w' }))).toHaveLength(1)
    expect(escalationsFor(r, sessionAliases({ name: 'v', tmuxSession: 'ist--v' }))).toHaveLength(0)
  })
})

// ── approvers key ───────────────────────────────────────────────────────────

describe('parseApprovalConfig', () => {
  const entry = { package: '@ist/x@1.2.3', session: 'w', sig: SIG, expiresAt: NOW + 1, addedBy: 'comp-mgr' }
  it('valid shapes', () => {
    expect(parseApprovalConfig({ approvers: ['foreman-1'], stableAllow: [] })).toEqual({ approvers: ['foreman-1'], stableAllow: [] })
    expect(parseApprovalConfig({ approvers: [] })).toEqual({ approvers: [], stableAllow: [] })
    expect(parseApprovalConfig({ approvers: ['f'], stableAllow: [entry] })?.stableAllow).toHaveLength(1)
  })
  it('malformed → null (no approvers, fail-closed)', () => {
    for (const bad of [
      null, 'x', [], {}, { approvers: 'foreman-1' }, { approvers: [1] }, { approvers: [''] },
      { approvers: ['f'], stableAllow: {} },
      { approvers: ['f'], stableAllow: [{ ...entry, session: undefined }] },
      { approvers: ['f'], stableAllow: [{ ...entry, sig: 'abc' }] },
      { approvers: ['f'], stableAllow: [{ ...entry, expiresAt: '2026' }] },
      { approvers: ['f'], stableAllow: [{ ...entry, cwd: 3 }] },
      { approvers: ['f'], stableAllow: [{ ...entry, usedAt: 'yes' }] },
    ]) expect(parseApprovalConfig(bad), JSON.stringify(bad)).toBeNull()
  })
})

// ── identity ────────────────────────────────────────────────────────────────

function proc(tree: Record<number, { ppid: number; args: string[] }>, panes: Record<number, string>, envPane: string | null = null): IdentityIo {
  return {
    ppidOf: (p) => tree[p]?.ppid ?? null,
    cmdline: (p) => tree[p]?.args ?? null,
    panes: () => new Map(Object.entries(panes).map(([k, v]) => [Number(k), v])),
    envPaneSession: () => envPane,
  }
}
const SMON = ['/usr/bin/node', '/home/u/.nvm/lib/node_modules/@ist/smon-cli/dist/index.js', 'watch', 'w']

describe('resolveIdentity', () => {
  it('nearest pane ancestor → its session (shells in between)', () => {
    const t = { 10: { ppid: 9, args: ['sh', '-c', 'imessenger key …'] }, 9: { ppid: 8, args: ['node', 'claude'] }, 8: { ppid: 1, args: ['bash'] } }
    expect(resolveIdentity(10, proc(t, { 8: 'ist--foreman-1' }))).toEqual({ kind: 'session', session: 'ist--foreman-1', src: 'pane' })
  })
  it('the smon daemon (execFile, no shell) → smon, even when it runs inside a pane', () => {
    const t = { 20: { ppid: 8, args: SMON }, 8: { ppid: 1, args: ['bash'] } }
    expect(resolveIdentity(20, proc(t, { 8: 'ist--smon-mgr' }))).toEqual({ kind: 'smon', session: null, src: 'smon-process' })
  })
  it('no pane, not smon → unknown; flags/env are not consulted', () => {
    expect(resolveIdentity(30, proc({ 30: { ppid: 1, args: ['cron'] } }, {}))).toEqual({ kind: 'unknown', session: null, src: null })
  })
  it('$TMUX_PANE naming another session is logged, the pane ancestry wins', () => {
    const t = { 10: { ppid: 8, args: ['bash'] }, 8: { ppid: 1, args: ['bash'] } }
    expect(resolveIdentity(10, proc(t, { 8: 'ist--w' }, 'ist--foreman-1'))).toMatchObject({ session: 'ist--w', paneEnvMismatch: 'ist--foreman-1' })
  })
  it('isSmonProcess: installed and dev paths only', () => {
    expect(isSmonProcess(SMON)).toBe(true)
    expect(isSmonProcess(['node', '/w/projects/smon/packages/smon-cli/dist/index.js'])).toBe(true)
    expect(isSmonProcess(['node', '/x/my-smon-cli.js'])).toBe(false)
  })
  it('isApprover compares with and without ist--', () => {
    const id: Identity = { kind: 'session', session: 'ist--foreman-1', src: 'pane' }
    expect(isApprover(id, ['foreman-1'])).toBe(true)
    expect(isApprover({ ...id, session: 'foreman-1' }, ['foreman-1'])).toBe(true)
    expect(isApprover({ ...id, session: 'ist--comp-mgr' }, ['foreman-1'])).toBe(false)
    expect(isApprover({ kind: 'smon', session: null, src: 'smon-process' }, ['foreman-1'])).toBe(false)
  })
})

// ── decideGate ──────────────────────────────────────────────────────────────

const FOREMAN: Identity = { kind: 'session', session: 'ist--foreman-1', src: 'pane' }
const COMP: Identity = { kind: 'session', session: 'ist--comp-mgr', src: 'pane' }
const SMON_ID: Identity = { kind: 'smon', session: null, src: 'smon-process' }
const ALLOW = (over: Record<string, unknown> = {}) => ({ package: '@ist/x@1.2.3', session: 'w', sig: SIG, expiresAt: NOW + 60_000, addedBy: 'comp-mgr', ...over })
const CONFIG = (stableAllow: unknown[] = [ALLOW()]): ApprovalConfig => parseApprovalConfig({ approvers: ['foreman-1'], stableAllow })!

function input(over: Partial<GateInput> & { verdict?: 'deny' | 'uncertain'; escSig?: string | null } = {}): GateInput {
  const { verdict = 'deny', escSig = SIG, ...rest } = over
  return {
    command: 'key',
    live: { status: 'fresh', sessions: [] },
    escalations: [{ id: 'w-1', verdict, rule: 'tierD:deny:remote-write:glpkg publish', target: CMD, sig: escSig }],
    dialogKind: 'command',
    screenSig: SIG,
    identity: FOREMAN,
    config: CONFIG(),
    aliases: new Set(['w', 'ist--w']),
    hasExpectCommand: true,
    rejectOnly: false,
    now: NOW,
    ...rest,
  }
}

describe('decideGate — handoff test list (Q2/Q4 final)', () => {
  it('deny + (session, sig) match + unexpired + unused → foreman-1 allowed, entry to consume', () => {
    const d = decideGate(input())
    expect(d).toMatchObject({ allow: true, gate: 'stable-allow', escalationId: 'w-1', verdict: 'deny' })
    expect(d.allow && d.consume).toMatchObject({ session: 'w', sig: SIG })
  })
  it('same entry the second time (usedAt set) → refused', () => {
    expect(decideGate(input({ config: CONFIG([ALLOW({ usedAt: NOW - 1 })]) }))).toMatchObject({ allow: false, reason: 'gate-deny-human-only' })
  })
  it('session mismatch → refused', () => {
    expect(decideGate(input({ config: CONFIG([ALLOW({ session: 'other' })]) }))).toMatchObject({ allow: false, reason: 'gate-deny-human-only' })
  })
  it('sig mismatch (entry for another command) → refused', () => {
    expect(decideGate(input({ config: CONFIG([ALLOW({ sig: OTHER_SIG })]) }))).toMatchObject({ allow: false, reason: 'gate-deny-human-only' })
  })
  it('expired → refused', () => {
    expect(decideGate(input({ config: CONFIG([ALLOW({ expiresAt: NOW })]) }))).toMatchObject({ allow: false, reason: 'gate-deny-human-only' })
  })
  it('stableAllow empty → refused', () => {
    expect(decideGate(input({ config: CONFIG([]) }))).toMatchObject({ allow: false, reason: 'gate-deny-human-only' })
  })
  it('entry with cwd while the live escalation has none (or another) → refused; same cwd → allowed', () => {
    expect(decideGate(input({ config: CONFIG([ALLOW({ cwd: '/repo' })]) })).allow).toBe(false)
    const withCwd = input({ config: CONFIG([ALLOW({ cwd: '/repo' })]) })
    withCwd.escalations[0].cwd = '/other'
    expect(decideGate(withCwd).allow).toBe(false)
    withCwd.escalations[0].cwd = '/repo'
    expect(decideGate(withCwd).allow).toBe(true)
  })
  it('uncertain → foreman-1 allowed (no stableAllow needed)', () => {
    expect(decideGate(input({ verdict: 'uncertain', config: CONFIG([]) }))).toMatchObject({ allow: true, gate: 'approver', verdict: 'uncertain' })
  })
  it('non-approver (comp-mgr included) → refused, also on uncertain', () => {
    expect(decideGate(input({ identity: COMP }))).toMatchObject({ allow: false, reason: 'gate-not-approver' })
    expect(decideGate(input({ identity: COMP, verdict: 'uncertain' }))).toMatchObject({ allow: false, reason: 'gate-not-approver' })
    expect(decideGate(input({ identity: { kind: 'unknown', session: null, src: null }, verdict: 'uncertain' })).allow).toBe(false)
  })
  it('key malformed / missing (config null) → no approvers: foreman-1 refused, smon still passes', () => {
    expect(decideGate(input({ config: null, verdict: 'uncertain' }))).toMatchObject({ allow: false, reason: 'gate-not-approver' })
    expect(decideGate(input({ config: null, identity: SMON_ID }))).toMatchObject({ allow: true, gate: 'smon' })
  })
})

describe('decideGate — other rules', () => {
  it('nothing escalated for the target → not-escalated', () => {
    expect(decideGate(input({ escalations: [], identity: COMP }))).toMatchObject({ allow: true, gate: 'not-escalated' })
  })
  it('approver without --expect-command → refused', () => {
    expect(decideGate(input({ verdict: 'uncertain', hasExpectCommand: false }))).toMatchObject({ allow: false, reason: 'gate-needs-expect-command' })
  })
  it('screen sig differs from the escalation, or command only partly visible (sig null) → approver refused', () => {
    expect(decideGate(input({ verdict: 'uncertain', screenSig: OTHER_SIG }))).toMatchObject({ allow: false, reason: 'gate-sig-mismatch' })
    expect(decideGate(input({ verdict: 'uncertain', screenSig: null }))).toMatchObject({ allow: false, reason: 'gate-sig-mismatch' })
    expect(decideGate(input({ identity: COMP, screenSig: null }))).toMatchObject({ allow: false, reason: 'gate-not-approver' })
  })
  it('approve / approve-key on an escalated dialog → always refused (even smon / approvers)', () => {
    for (const command of ['approve', 'approve-key'] as const) {
      expect(decideGate(input({ command, identity: SMON_ID }))).toMatchObject({ allow: false, reason: 'gate-deprecated-command' })
      expect(decideGate(input({ command, verdict: 'uncertain' }))).toMatchObject({ allow: false, reason: 'gate-deprecated-command' })
    }
  })
  it('reject only (Escape) → never gated', () => {
    expect(decideGate(input({ identity: COMP, rejectOnly: true }))).toMatchObject({ allow: true, gate: 'off' })
  })
  it('a deny among several matching escalations (roles) wins', () => {
    const g = input({ verdict: 'uncertain', config: CONFIG([]) })
    g.escalations.push({ id: 'w-2', verdict: 'deny', sig: SIG })
    expect(decideGate(g)).toMatchObject({ allow: false, reason: 'gate-deny-human-only', escalationId: 'w-2' })
  })
})

describe('decideGate — smon down (Q1: fail-closed for command dialogs)', () => {
  const down = (over: Partial<GateInput> = {}) => input({ live: { status: 'none', sessions: [] }, escalations: [], ...over })
  it('command dialog: non-approver refused; approver (with --expect-command) and smon allowed', () => {
    expect(decideGate(down({ identity: COMP }))).toMatchObject({ allow: false, reason: 'gate-no-live' })
    expect(decideGate(down())).toMatchObject({ allow: true, gate: 'approver' })
    expect(decideGate(down({ hasExpectCommand: false }))).toMatchObject({ allow: false, reason: 'gate-needs-expect-command' })
    expect(decideGate(down({ identity: SMON_ID }))).toMatchObject({ allow: true, gate: 'smon' })
  })
  it('unreadable live state is treated the same', () => {
    expect(decideGate(down({ live: { status: 'unreadable', sessions: [], detail: 'x' }, identity: COMP }))).toMatchObject({ allow: false, reason: 'gate-no-live' })
  })
  it('a dialog without a command frame, or no dialog → not gated', () => {
    expect(decideGate(down({ identity: COMP, dialogKind: 'other' }))).toMatchObject({ allow: true, gate: 'off' })
    expect(decideGate(down({ identity: COMP, dialogKind: 'none' }))).toMatchObject({ allow: true, gate: 'off' })
  })
})

// ── Known limitation (win32, QA H2): pinned, not a policy. Identity is Linux-only (/proc +
// tmux list-panes); on Windows every caller — smon included — is 'unknown'. Policy for win32 is
// pending (msg-mgr); until then this is the fail-closed behavior and must not change silently.
describe('win32 known limitation: caller identity is always unknown', () => {
  // What realIdentityIo yields on Windows: no tmux (panes empty), no /proc (cmdline / ppid null)
  const WIN_IO: IdentityIo = { ppidOf: () => null, cmdline: () => null, panes: () => { throw new Error('tmux not found') }, envPaneSession: () => null }
  const UNKNOWN: Identity = { kind: 'unknown', session: null, src: null }

  it('resolveIdentity → unknown (even for the smon daemon)', () => {
    expect(resolveIdentity(4242, WIN_IO)).toEqual(UNKNOWN)
  })

  it('smon down (no live file) + command dialog → refused gate-no-live for everyone', () => {
    const d = decideGate(input({ identity: UNKNOWN, live: { status: 'none', sessions: [] }, escalations: [] }))
    expect(d).toMatchObject({ allow: false, reason: 'gate-no-live' })
  })

  it('escalated (uncertain, sig matches, --expect-command) → refused (not an approver)', () => {
    const d = decideGate(input({ identity: UNKNOWN, verdict: 'uncertain' }))
    expect(d.allow).toBe(false)
  })

  it('still allowed: Escape only; fresh live without escalation; non-command dialog with smon down', () => {
    expect(decideGate(input({ identity: UNKNOWN, rejectOnly: true })).allow).toBe(true)
    expect(decideGate(input({ identity: UNKNOWN, escalations: [] }))).toMatchObject({ allow: true, gate: 'not-escalated' })
    expect(decideGate(input({ identity: UNKNOWN, live: { status: 'none', sessions: [] }, escalations: [], dialogKind: 'other', screenSig: null })).allow).toBe(true)
  })
})
