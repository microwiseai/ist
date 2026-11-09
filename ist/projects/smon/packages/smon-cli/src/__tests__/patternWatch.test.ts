/**
 * Pattern-based live watch (owner design 2026-10-25 + addendum):
 *   explicit one-shot, live pattern add/remove, first registration wins (explicit or
 *   pattern), per-session claim race, handover, daemon lifetime, `smon sync`, status.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  splitWatchArgs,
  matchesPattern,
  buildLiveView,
  createLiveLister,
  registrationFor,
  ownerElsewhere,
  createWatchSet,
  formatWatchChange,
  exitReason,
  type WatchSet,
} from '../cli/watchSet.js'
import { createSessionClaims, claimsDir } from '../cli/sessionClaim.js'
import { syncDaemons } from '../cli/sync.js'
import { watchToJson, formatWatchLines, resolveSessions } from '../cli/status.js'
import { findDuplicateWatchers, type SmonState } from '../state/index.js'
import { checkRegistration } from '../cli/watch.js'

const live = (...names: string[]) => buildLiveView(names.map((n) => `ist--${n}`), [])

const daemon = (pid: number, o: Partial<SmonState> & { explicit?: [string, number][]; patterns?: [string, number][] }): SmonState => ({
  pid,
  sessions: o.sessions ?? [],
  notifySession: o.notifySession ?? `mgr${pid}`,
  startedAt: o.startedAt ?? 0,
  interval: 1500,
  ...(o.roles ? { roles: o.roles } : {}),
  entries: o.entries ?? {
    explicit: (o.explicit ?? []).map(([session, registeredAt]) => ({ session, registeredAt, watching: true })),
    patterns: (o.patterns ?? []).map(([pattern, registeredAt]) => ({ pattern, registeredAt, sessions: [] })),
  },
})

describe('splitWatchArgs / matching', () => {
  it('explicit names vs wildcard patterns; comma lists; dedupe; ist-- prefix normalized', () => {
    expect(splitWatchArgs(['w1, tda-*', 'ist--w2', 'w1', 'tda-*'])).toEqual({ explicit: ['w1', 'w2'], patterns: ['tda-*'] })
    expect(matchesPattern('tda-mgr-worker', 'tda-mgr-*')).toBe(true)
    expect(matchesPattern('tda-mgr', 'tda-mgr-*')).toBe(false)
  })

  it('live view: approval bots never match a pattern but count as running', () => {
    const v = buildLiveView(['ist--w1', 'ist--sbot-w1-approver', 'other'], [])
    expect(v.names).toEqual(['w1'])
    expect(v.isRunning('sbot-w1-approver')).toBe(true)
    expect(v.isRunning('other')).toBe(false)
  })

  it('live lister: one tmux call per ttl, null on enumeration failure', async () => {
    let calls = 0
    let t = 0
    let fail = false
    const l = createLiveLister({ listTmux: async () => { calls++; return fail ? null : ['ist--a'] }, readRegistry: () => [], ttlMs: 100, now: () => t })
    expect((await l.get())?.names).toEqual(['a'])
    await l.get()
    expect(calls).toBe(1)
    t = 200
    fail = true
    expect(await l.get()).toBeNull()
  })
})

describe('ownership — earliest registration wins, explicit or pattern', () => {
  it('owner addendum example: X explicit tda-mgr-worker (t1), Y tda-mgr-* (t2) → X owns, Y skips', () => {
    const X = daemon(10, { explicit: [['tda-mgr-worker', 1000]] })
    const Y = daemon(20, { patterns: [['tda-mgr-*', 2000]] })
    expect(ownerElsewhere('tda-mgr-worker', 20, 2000, [X, Y])).toBe(10)
    expect(ownerElsewhere('tda-mgr-worker', 10, 1000, [X, Y])).toBeNull()
    // other matches of Y's pattern are Y's
    expect(ownerElsewhere('tda-mgr-other', 20, 2000, [X, Y])).toBeNull()
  })

  it('earlier pattern beats a later explicit; equal time → lower pid', () => {
    const P = daemon(30, { patterns: [['w-*', 1000]] })
    expect(ownerElsewhere('w-1', 40, 2000, [P])).toBe(30)
    expect(ownerElsewhere('w-1', 40, 1000, [P])).toBe(30)
    expect(ownerElsewhere('w-1', 20, 1000, [P])).toBeNull()
  })

  it("a pattern never claims its own daemon's notify target; a self-watch-only daemon owns nothing", () => {
    const A = daemon(10, { patterns: [['smon-*', 1000]], notifySession: 'smon-mgr' })
    expect(registrationFor(A, 'smon-mgr')).toBeNull()
    expect(registrationFor(A, 'smon-w1')).toBe(1000)
    const selfOnly: SmonState = { pid: 11, sessions: ['m'], notifySession: 'm', startedAt: 5, interval: 1500, roles: { primary: 'both', approve: [], selfWatch: { session: 'm', status: 'active' } }, entries: { explicit: [], patterns: [] } }
    expect(registrationFor(selfOnly, 'm')).toBeNull()
  })

  it('legacy daemon (no entries): its match always counts as earliest (-Infinity) — it cannot yield', () => {
    const legacy: SmonState = { pid: 9, sessions: ['w1'], patterns: ['x-*'], notifySession: 'm', startedAt: 500, interval: 1500 }
    expect(registrationFor(legacy, 'w1')).toBe(Number.NEGATIVE_INFINITY)
    expect(registrationFor(legacy, 'x-1')).toBe(Number.NEGATIVE_INFINITY)
    expect(registrationFor(legacy, 'y')).toBeNull()
  })

  it('HIGH-3 legacy drift: a legacy daemon whose startedAt moves past ours still owns its sessions', () => {
    const current = daemon(20, { patterns: [['w-*', 1000]] })
    for (const drift of [0, 999, 1000, 5000, Date.now()]) {
      const legacy: SmonState = { pid: 30, sessions: ['w-1'], notifySession: 'm', startedAt: drift, interval: 1500 }
      expect(ownerElsewhere('w-1', 20, 1000, [current, legacy])).toBe(30)
    }
  })

  it('duplicate check: only another daemon\'s EXPLICIT entry conflicts (pattern-held sessions do not)', () => {
    const pat = daemon(10, { patterns: [['w-*', 1]], sessions: ['w-1'] })
    const exp = daemon(20, { explicit: [['w-2', 1]], sessions: ['w-2'] })
    const find = (s: string) => [pat, exp].filter((i) => i.sessions.includes(s) || i.entries!.explicit.some((e) => e.session === s))
    expect(findDuplicateWatchers(['w-1'], null, find)).toEqual([])
    expect(findDuplicateWatchers(['w-2'], null, find)).toEqual([{ session: 'w-2', pid: 20 }])
  })
})

describe('WatchSet — live add / remove, explicit one-shot', () => {
  const always = { claim: () => true, release: () => {} }

  it('new running match → added; stopped → removed at once (stop notice); stopped sessions never registered', () => {
    const ws = createWatchSet({ explicit: [], patterns: ['w-*'], registeredAt: 1, exclude: 'mgr', ...always })
    let r = ws.reconcile(live('w-1', 'mgr', 'other'))
    expect(r.watching).toEqual(['w-1'])
    expect(r.changes).toEqual([{ session: 'w-1', origin: { kind: 'pattern', pattern: 'w-*' }, kind: 'added' }])
    r = ws.reconcile(live('w-1', 'w-2', 'mgr'))
    expect(r.watching.sort()).toEqual(['w-1', 'w-2'])
    expect(r.changes.map((c) => `${c.kind}:${c.session}`)).toEqual(['added:w-2'])
    r = ws.reconcile(live('w-2', 'mgr'))
    expect(r.watching).toEqual(['w-2'])
    expect(r.changes.map((c) => `${c.kind}:${c.session}`)).toEqual(['stopped:w-1'])
    // pattern stays registered
    expect(ws.patterns()).toEqual(['w-*'])
    expect(ws.hasEntries()).toBe(true)
  })

  it('the notify target is never matched by a pattern', () => {
    const ws = createWatchSet({ explicit: [], patterns: ['smon-*'], registeredAt: 1, exclude: 'smon-mgr', ...always })
    expect(ws.reconcile(live('smon-mgr', 'smon-w')).watching).toEqual(['smon-w'])
  })

  it('explicit is one-shot: removed when it stops and NOT re-added when a session of that name returns', () => {
    const ws = createWatchSet({ explicit: ['x'], patterns: [], registeredAt: 1, ...always })
    expect(ws.reconcile(live('x')).watching).toEqual(['x'])
    const r = ws.reconcile(live())
    expect(r.ended).toEqual(['x'])
    expect(r.changes).toEqual([{ session: 'x', origin: { kind: 'explicit' }, kind: 'stopped' }])
    expect(ws.hasEntries()).toBe(false)
    expect(ws.reconcile(live('x')).watching).toEqual([])
  })

  it('explicit that also matches the own pattern: explicit wins; after it stops, a restarted session comes back via the pattern', () => {
    const ws = createWatchSet({ explicit: ['w-1'], patterns: ['w-*'], registeredAt: 1, ...always })
    ws.reconcile(live('w-1'))
    expect(ws.watching().get('w-1')).toEqual({ kind: 'explicit' })
    ws.reconcile(live())
    ws.reconcile(live('w-1'))
    expect(ws.watching().get('w-1')).toEqual({ kind: 'pattern', pattern: 'w-*' })
  })

  it('claim refused → standby (not watched); losing a claim later → released with owner pid', () => {
    let allow = true
    const released: string[] = []
    const ws = createWatchSet({ explicit: [], patterns: ['w-*'], registeredAt: 5, claim: () => allow, release: (s) => released.push(s), ownerOf: () => 77 })
    ws.reconcile(live('w-1'))
    allow = false
    const r = ws.reconcile(live('w-1'))
    expect(r.watching).toEqual([])
    expect(ws.standby()).toEqual(['w-1'])
    expect(r.changes).toEqual([{ session: 'w-1', origin: { kind: 'pattern', pattern: 'w-*' }, kind: 'released', ownerPid: 77 }])
    expect(released).toEqual(['w-1'])
  })

  it('one-line notices', () => {
    expect(formatWatchChange({ session: 'w', origin: { kind: 'pattern', pattern: 'w*' }, kind: 'added' })).toEqual({ type: 'info', message: "watch: added (pattern 'w*') — running and matching" })
    expect(formatWatchChange({ session: 'w', origin: { kind: 'pattern', pattern: 'w*' }, kind: 'stopped' })).toEqual({ type: 'stopped', message: "Session terminated — removed from watch (pattern 'w*')" })
    // explicit: the monitor already sent its own [STOPPED] line (stop confirmed over 2 listings) → info only
    expect(formatWatchChange({ session: 'w', origin: { kind: 'explicit' }, kind: 'stopped' })).toEqual({ type: 'info', message: 'watch: removed (explicit) — stopped; one-shot entry dropped, not re-added' })
    expect(formatWatchChange({ session: 'w', origin: { kind: 'explicit' }, kind: 'released', ownerPid: 9 }).message).toMatch(/owned by smon PID 9/)
    for (const k of ['added', 'stopped', 'released'] as const) {
      expect(formatWatchChange({ session: 'w', origin: { kind: 'explicit' }, kind: k }).message).not.toContain('\n')
    }
  })
})

describe('daemon lifetime', () => {
  it('manager stopped → exit; unknown (listing failed) → stay', () => {
    expect(exitReason({ manager: 'm', managerRunning: false, hasEntries: true, selfWatchActive: false })).toMatch(/notify manager m stopped/)
    expect(exitReason({ manager: 'm', managerRunning: null, hasEntries: true, selfWatchActive: false })).toBeNull()
  })
  it('no pattern, no explicit left, no active self-watch → exit; active self-watch keeps it', () => {
    expect(exitReason({ manager: 'm', managerRunning: true, hasEntries: false, selfWatchActive: false })).toMatch(/nothing left/)
    expect(exitReason({ manager: 'm', managerRunning: true, hasEntries: false, selfWatchActive: true })).toBeNull()
    expect(exitReason({ managerRunning: null, hasEntries: true, selfWatchActive: false })).toBeNull()
  })
})

describe('multi-daemon: claims + first registration (real lock files)', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'smon-claims-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  /** A simulated daemon: its WatchSet wired to real claims on `dir`, ownership from `instances`. */
  function mk(pid: number, at: number, patterns: string[], explicit: string[], instances: () => SmonState[], aliveSet: Set<number>) {
    const claims = createSessionClaims({
      dir,
      pid,
      ownerElsewhere: (s) => ownerElsewhere(s, pid, at, instances()),
      lockOptions: { isAlive: (p) => aliveSet.has(p) },
    })
    const ws = createWatchSet({ explicit, patterns, registeredAt: at, claim: (s) => claims.claim(s), release: (s) => claims.release(s) })
    const state = (): SmonState => ({
      pid, sessions: [...ws.watching().keys()], notifySession: `mgr${pid}`, startedAt: at, interval: 1500,
      entries: {
        patterns: ws.patterns().map((p) => ({ pattern: p, registeredAt: at, sessions: [] })),
        explicit: ws.explicitRemaining().map((s) => ({ session: s, registeredAt: at, watching: ws.watching().has(s) })),
      },
    })
    return { pid, ws, claims, state }
  }

  it('new session seen by both daemons at once: exactly one acts — the earliest registration, whichever reconciles first', () => {
    const alive = new Set([1, 2])
    let all: { state: () => SmonState }[] = []
    const inst = () => all.map((d) => d.state())
    const A = mk(1, 1000, ['w-*'], [], inst, alive)
    const B = mk(2, 2000, ['w-*'], [], inst, alive)
    all = [A, B]
    // B (later registration) reconciles first
    expect(B.ws.reconcile(live('w-1')).watching).toEqual([])
    expect(A.ws.reconcile(live('w-1')).watching).toEqual(['w-1'])
    expect(B.ws.reconcile(live('w-1')).watching).toEqual([])
    expect(readdirSync(dir)).toEqual(['w-1.lock'])
  })

  it('claim race with equal registration: the claim lock lets only one through', () => {
    const alive = new Set([1, 2])
    // no ownership info at all (state files not written yet) → only the lock decides
    const A = mk(1, 1000, ['w-*'], [], () => [], alive)
    const B = mk(2, 1000, ['w-*'], [], () => [], alive)
    const a = A.ws.reconcile(live('w-1')).watching
    const b = B.ws.reconcile(live('w-1')).watching
    expect([...a, ...b]).toEqual(['w-1'])
  })

  it('handover: owner exits (claims released, state gone) → next-earliest matching pattern picks the session up', () => {
    const alive = new Set([1, 2, 3])
    let all: { state: () => SmonState }[] = []
    const inst = () => all.map((d) => d.state())
    const A = mk(1, 1000, [], ['w-1'], inst, alive) // explicit, earliest
    const B = mk(2, 2000, ['w-*'], [], inst, alive)
    const C = mk(3, 3000, ['w-*'], [], inst, alive)
    all = [A, B, C]
    for (const d of [C, B, A]) d.ws.reconcile(live('w-1'))
    expect(A.ws.watching().has('w-1')).toBe(true)
    // A goes away (manager stopped): releases, state file removed
    A.ws.releaseAll(); A.claims.releaseAll(); alive.delete(1)
    all = [B, C]
    expect(C.ws.reconcile(live('w-1')).watching).toEqual([]) // B is earlier
    expect(B.ws.reconcile(live('w-1')).watching).toEqual(['w-1'])
  })

  it('handover from a crashed owner: stale claim (dead pid) is taken over', () => {
    const alive = new Set([1, 2])
    let all: { state: () => SmonState }[] = []
    const inst = () => all.map((d) => d.state())
    const A = mk(1, 1000, ['w-*'], [], inst, alive)
    const B = mk(2, 2000, ['w-*'], [], inst, alive)
    all = [A, B]
    A.ws.reconcile(live('w-1'))
    alive.delete(1) // crash: lock file left behind, state file cleaned by listRunningInstances
    all = [B]
    expect(B.ws.reconcile(live('w-1')).watching).toEqual(['w-1'])
  })

  it('a later daemon holding a claim yields once an earlier registration shows up', () => {
    const alive = new Set([1, 2])
    let all: { state: () => SmonState }[] = []
    const inst = () => all.map((d) => d.state())
    const B = mk(2, 2000, ['w-*'], [], inst, alive)
    all = [B]
    expect(B.ws.reconcile(live('w-1')).watching).toEqual(['w-1'])
    const A = mk(1, 1000, ['w-*'], [], inst, alive) // e.g. its state file appeared late
    all = [A, B]
    const r = B.ws.reconcile(live('w-1'))
    expect(r.watching).toEqual([])
    expect(r.changes[0].kind).toBe('released')
    expect(A.ws.reconcile(live('w-1')).watching).toEqual(['w-1'])
  })

  it('claims dir default', () => {
    expect(claimsDir('/h')).toBe(join('/h', '.ist', 'smon', 'claims'))
  })
})

describe('registration check (smon watch, before the daemon starts)', () => {
  const view = async () => live('w1', 'mgr')
  it('explicit not running → rejected, not stored; the rest goes on', async () => {
    const r = await checkRegistration(['w1', 'gone'], 'mgr', view, () => null)
    expect(r.accepted).toEqual(['w1'])
    expect(r.rejected).toEqual(['gone'])
    expect(r.messages[0]).toMatch(/'gone' is not running.*not stored/)
    expect(r.fatal).toBe(false)
  })
  it('explicit already owned by another daemon (explicit or pattern) → rejected', async () => {
    const r = await checkRegistration(['w1'], 'mgr', view, (s) => (s === 'w1' ? 42 : null))
    expect(r.accepted).toEqual([])
    expect(r.messages[0]).toMatch(/already owned by smon PID 42/)
  })
  it('notify manager not running → fatal', async () => {
    const r = await checkRegistration(['w1'], 'nomgr', view, () => null)
    expect(r.fatal).toBe(true)
  })
  it('enumeration failed → accepted with a warning', async () => {
    const r = await checkRegistration(['w1'], 'mgr', async () => null, () => null)
    expect(r.accepted).toEqual(['w1'])
    expect(r.messages.join()).toMatch(/not verified/)
  })
})

describe('smon sync', () => {
  it('signals current daemons with SIGUSR2; skips legacy daemons and collectors', () => {
    const sent: [number, string][] = []
    const r = syncDaemons([
      daemon(1, { patterns: [['w-*', 1]] }),
      { pid: 2, sessions: ['x'], notifySession: 'm', startedAt: 0, interval: 1500, version: '0.10.4' },
      { pid: 3, sessions: [], notifySession: '', startedAt: 0, interval: 1500, kind: 'collector' },
    ], (pid, sig) => { sent.push([pid, sig]) })
    expect(sent).toEqual([[1, 'SIGUSR2']])
    expect(r.signalled).toEqual([1])
    expect(r.skipped.map((s) => s.pid)).toEqual([2, 3])
  })
})

describe('status: patterns with registration time and their sessions', () => {
  const st: Pick<SmonState, 'entries' | 'sessions' | 'patterns' | 'notifySession'> = {
    sessions: ['w-1', 'x'],
    patterns: ['w-*'],
    notifySession: 'mgr',
    entries: {
      patterns: [{ pattern: 'w-*', registeredAt: Date.UTC(2026, 9, 25, 3, 0, 0), sessions: ['w-1'] }],
      explicit: [{ session: 'x', registeredAt: Date.UTC(2026, 9, 25, 3, 0, 0), watching: true }],
    },
  }
  it('json', () => {
    expect(watchToJson(st)).toEqual({
      patterns: [{ pattern: 'w-*', registeredAt: '2026-10-25T03:00:00.000Z', registeredAtMs: Date.UTC(2026, 9, 25, 3, 0, 0), sessions: ['w-1'] }],
      explicit: [{ session: 'x', registeredAt: '2026-10-25T03:00:00.000Z', registeredAtMs: Date.UTC(2026, 9, 25, 3, 0, 0), watching: true }],
    })
    expect(watchToJson({})).toBeNull()
  })
  it('text', () => {
    const lines = formatWatchLines(st)
    expect(lines[0]).toMatch(/^ {2}Pattern: {2}'w-\*' \(registered .*\) → w-1$/)
    expect(lines[1]).toMatch(/^ {2}Explicit: x \(registered .*\) — watching/)
  })
  it('resolvedSessions of a current daemon = what it records (no ~/.ist/logs expansion)', () => {
    expect(resolveSessions(st)).toEqual(['w-1', 'x'])
  })
})

// keep the type import used
export type _WS = WatchSet
