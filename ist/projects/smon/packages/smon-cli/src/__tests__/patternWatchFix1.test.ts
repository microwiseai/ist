/**
 * QA fix1 (47574b1): tmux error classification + stop confirmation (HIGH-1),
 * in-flight yield (MED-1), self-watch vs claim one-owner invariant (MED-2).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  classifyTmuxError,
  createLiveLister,
  createStopConfirmer,
  buildLiveView,
  createWatchSet,
  ownerElsewhere,
  registrationFor,
} from '../cli/watchSet.js'
import { createSessionClaims } from '../cli/sessionClaim.js'
import { createSelfWatchLock, selfWatchHolder } from '../cli/selfWatchLock.js'
import type { SmonState } from '../state/index.js'

let seq = 100
const live = (...names: string[]) => buildLiveView(names.map((n) => `ist--${n}`), [], ++seq)

describe('HIGH-1: tmux error classification', () => {
  it.each([
    'error connecting to /tmp/tmux-1000/default (Permission denied)',
    'error connecting to /tmp/tmux-1000/' + 'x'.repeat(200) + ' (File name too long)',
    'error connecting to /tmp/tmux-1000/default (Resource temporarily unavailable)', // EAGAIN
    'fork failed: Cannot allocate memory',
    'Command failed: tmux list-sessions -F #S\nprotocol version mismatch',
  ])('unknown failure → error (never "no sessions"): %s', (text) => {
    expect(classifyTmuxError(text)).toBe('error')
  })
  it.each([
    'no server running on /tmp/tmux-1000/default',
    'error connecting to /tmp/tmux-1000/default (No such file or directory)',
    'error connecting to /tmp/tmux-1000/default (Connection refused)',
  ])('no server → none: %s', (text) => {
    expect(classifyTmuxError(text)).toBe('none')
  })
  it('tmux binary missing (ENOENT spawn error) → none', () => {
    expect(classifyTmuxError('spawn tmux ENOENT', 'ENOENT')).toBe('none')
  })

  it('lister: an empty listing right after a non-empty one is UNKNOWN; a 2nd consecutive empty one is accepted', async () => {
    const answers: (string[] | null)[] = [['ist--a'], [], [], ['ist--a'], null]
    const l = createLiveLister({ listTmux: async () => answers.shift() ?? null, readRegistry: () => [], ttlMs: 0 })
    expect((await l.get())?.names).toEqual(['a'])
    expect(await l.get()).toBeNull()
    expect((await l.get())?.names).toEqual([])
    expect((await l.get())?.names).toEqual(['a'])
    expect(await l.get()).toBeNull() // error → unknown
  })

  it('stop confirmation: 2 distinct listings AND has-session "missing"; an error or the same listing never confirms', () => {
    let has: boolean | null = false
    const c = createStopConfirmer({ hasSession: () => has })
    const gone1 = live()
    expect(c.confirm('m', gone1)).toBe(false) // 1st miss
    expect(c.confirm('m', gone1)).toBe(false) // same listing again: still 1 miss
    has = null
    expect(c.confirm('m', live())).toBe(false) // 2 misses but has-session errored
    has = true
    expect(c.confirm('m', live())).toBe(false) // has-session says it exists
    has = false
    expect(c.confirm('m', live())).toBe(true)
    expect(c.confirm('m', live('m'))).toBe(false) // back → reset
    expect(c.confirm('m', live())).toBe(false)
  })

  it('explicit one-shot is NOT dropped on an unconfirmed miss (kept, still watched)', () => {
    let confirmed = false
    const ws = createWatchSet({ explicit: ['x'], patterns: [], registeredAt: 1, claim: () => true, release: () => {}, confirmStopped: () => confirmed })
    ws.reconcile(live('x'))
    let r = ws.reconcile(live())
    expect(r.ended).toEqual([])
    expect(r.changes).toEqual([])
    expect(r.watching).toEqual(['x'])
    confirmed = true
    r = ws.reconcile(live())
    expect(r.ended).toEqual(['x'])
    expect(r.changes.map((c) => c.kind)).toEqual(['stopped'])
  })
})

describe('MED-1: no yield while a decision is in flight (D1/D2 race)', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'smon-fix1-claims-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('D2 holds w-1 with a judgment in flight when earlier D1 shows up: D2 keeps it until done, D1 waits, then takes over', () => {
    const alive = new Set([1, 2])
    let all: SmonState[] = []
    const state = (pid: number, at: number): SmonState => ({ pid, sessions: [], notifySession: `m${pid}`, startedAt: at, interval: 1500, entries: { explicit: [], patterns: [{ pattern: 'w-*', registeredAt: at, sessions: [] }] } })
    const mk = (pid: number, at: number, busy: () => boolean) => {
      const claims = createSessionClaims({ dir, pid, ownerElsewhere: (s) => ownerElsewhere(s, pid, at, all), lockOptions: { isAlive: (p) => alive.has(p) } })
      return { claims, ws: createWatchSet({ explicit: [], patterns: ['w-*'], registeredAt: at, claim: (s) => claims.claim(s), release: (s) => claims.release(s), busy }) }
    }
    let d2busy = false
    const D2 = mk(2, 2000, () => d2busy)
    all = [state(2, 2000)]
    expect(D2.ws.reconcile(live('w-1')).watching).toEqual(['w-1'])
    d2busy = true // judgment in flight
    const D1 = mk(1, 1000, () => false)
    all = [state(1, 1000), state(2, 2000)]
    expect(D2.ws.reconcile(live('w-1')).watching).toEqual(['w-1']) // not yielded mid-judgment
    expect(D2.claims.isHeld('w-1')).toBe(true)
    expect(D1.ws.reconcile(live('w-1')).watching).toEqual([]) // lock held by a live D2
    // invariant: never both
    expect(D1.claims.isHeld('w-1') && D2.claims.isHeld('w-1')).toBe(false)
    d2busy = false // decision finished
    const r = D2.ws.reconcile(live('w-1'))
    expect(r.watching).toEqual([])
    expect(r.changes[0].kind).toBe('released')
    expect(D1.ws.reconcile(live('w-1')).watching).toEqual(['w-1'])
  })

  it('a busy session that stopped is kept until the decision finished, then removed', () => {
    let busy = true
    const ws = createWatchSet({ explicit: [], patterns: ['w-*'], registeredAt: 1, claim: () => true, release: () => {}, busy: () => busy })
    ws.reconcile(live('w-1'))
    expect(ws.reconcile(live()).watching).toEqual(['w-1'])
    busy = false
    const r = ws.reconcile(live())
    expect(r.watching).toEqual([])
    expect(r.changes[0].kind).toBe('stopped')
  })
})

describe('MED-2: self-watch vs claim — one owner at every step', () => {
  let home: string
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'smon-fix1-sw-')) })
  afterEach(() => { rmSync(home, { recursive: true, force: true }) })

  it('A (pattern covering manager M) waits for B (self-watching M); B yields on the next poll; then A claims', () => {
    const swDir = join(home, 'self-watch')
    const claimDir = join(home, 'claims')
    const alive = (p: number) => p === 10 || p === 20
    // B: daemon 20, notify M, self-watch. A: daemon 10, pattern 'm*' (M is not A's manager).
    const stB: SmonState = { pid: 20, sessions: [], notifySession: 'm', startedAt: 0, interval: 1500, roles: { primary: 'both', approve: [], selfWatch: { session: 'm', status: 'active' } }, entries: { explicit: [], patterns: [] } }
    const stA: SmonState = { pid: 10, sessions: [], notifySession: 'other', startedAt: 0, interval: 1500, entries: { explicit: [], patterns: [{ pattern: 'm*', registeredAt: 5000, sessions: [] }] } }
    let instances: SmonState[] = [stB]
    const bLock = createSelfWatchLock('m', {
      dir: swDir, pid: 20, isAlive: alive,
      isWatchedElsewhere: (s) => instances.some((i) => i.pid !== 20 && registrationFor(i, s) !== null),
    })
    expect(bLock.tryAcquire()).toBe(true) // B self-watches M
    const aClaims = createSessionClaims({
      dir: claimDir, pid: 10,
      ownerElsewhere: (s) => ownerElsewhere(s, 10, 5000, instances) ?? selfWatchHolder(s, { dir: swDir, selfPid: 10, isAlive: alive }),
      lockOptions: { isAlive: alive },
    })
    const aWs = createWatchSet({ explicit: [], patterns: ['m*'], registeredAt: 5000, exclude: 'other', claim: (s) => aClaims.claim(s), release: (s) => aClaims.release(s) })
    const oneOwner = () => expect(bLock.held() && aClaims.isHeld('m')).toBe(false)

    // A registers (state visible) and sees M running — B still holds the self-watch lock
    instances = [stB, stA]
    expect(aWs.reconcile(live('m')).watching).toEqual([])
    expect(aWs.standby()).toEqual(['m'])
    oneOwner()
    // B's next poll: A's registration covers M → B yields
    expect(bLock.tryAcquire()).toBe(false)
    expect(bLock.held()).toBe(false)
    oneOwner()
    // A's next poll: lock gone → A claims
    expect(aWs.reconcile(live('m')).watching).toEqual(['m'])
    oneOwner()
    // B keeps standing by while A covers M
    expect(bLock.tryAcquire()).toBe(false)
    oneOwner()
  })

  it('selfWatchHolder: own lock / dead holder → null; live other → pid', () => {
    const swDir = join(home, 'sw2')
    const l = createSelfWatchLock('mm', { dir: swDir, pid: 77, isAlive: () => true })
    expect(l.tryAcquire()).toBe(true)
    expect(selfWatchHolder('mm', { dir: swDir, selfPid: 77, isAlive: () => true })).toBeNull()
    expect(selfWatchHolder('mm', { dir: swDir, selfPid: 1, isAlive: () => true })).toBe(77)
    expect(selfWatchHolder('mm', { dir: swDir, selfPid: 1, isAlive: () => false })).toBeNull()
    expect(selfWatchHolder('none', { dir: swDir, selfPid: 1 })).toBeNull()
  })
})
