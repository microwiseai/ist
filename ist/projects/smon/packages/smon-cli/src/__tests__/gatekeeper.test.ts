/**
 * smon gatekeeper — shadow mode (passbook design §3, §3B.1, §11; P3).
 * Pure core with fake deps (no tmux / no real ledger / no timers), lock with
 * fake pids, CLI start/stop/status, and the "never sends input" guarantee.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Gatekeeper, toolOf, type GatekeeperDeps, type Verdict, type WindowLike } from '../gatekeeper/core.js'
import { acquireLock, isLockLive, lockPath, readLock, statusPath } from '../gatekeeper/lock.js'
import { mapOutcome, missingExports, REQUIRED } from '../gatekeeper/deps.js'
import { ACTIVE_REFUSED, runGatekeeperStart, runGatekeeperStatus, runGatekeeperStop, type GkDeps } from '../cli/gatekeeper.js'

// ─── fakes ──────────────────────────────────────────────────────────────────

type Ev = Record<string, any>

function fakeLedger() {
  const events: Ev[] = []
  const snaps: string[] = []
  return {
    events, snaps, dropped: 0,
    append: (e: Ev) => { events.push(e) },
    snapshot: (ep: string) => { snaps.push(ep); return `snap/2026-10-09/${ep}.txt.gz` },
    flush: async () => {},
  }
}

/** Reference-diff window fake: lines of `cur` after the common prefix with the reference, else the last 3. */
function fakeWindow(ref: string | null, cur: string): WindowLike {
  const c = cur.split('\n')
  const r = ref?.split('\n') ?? []
  let k = 0
  while (k < r.length && k < c.length && r[k] === c[k]) k++
  const diff = k > 0
  const win = diff ? c.slice(k) : c.slice(-3)
  const text = win.join('\n')
  return { text, lines: win.length, omittedLines: 0, method: diff ? 'diff' : 'tail', hash: `h:${text}` }
}

const IDLE = 'work\n> '
const PROMPT = (cmd: string) => `work\nBash command\n  ${cmd}\nDo you want to proceed?\n❯ 1. Yes`

function setup(over: Partial<GatekeeperDeps> = {}) {
  const screens: Record<string, string | null> = {}
  let sessions: string[] | null = ['w1']
  let t = 1_000_000
  let n = 0
  const judged: string[] = []
  const ledger = fakeLedger()
  const deps: GatekeeperDeps = {
    listSessions: async () => sessions,
    capture: async (s) => (s in screens ? screens[s] : IDLE),
    cliTypeOf: () => 'claude',
    waiting: (screen) => (screen.includes('Do you want to proceed?') ? 'permission' : screen.includes('Which option?') ? 'question' : null),
    resolveRequest: (screen) => {
      const m = /Bash command\n {2}(.*)/.exec(screen)
      return m ? { type: 'bash', target: m[1] } : { type: 'unknown' }
    },
    identityOf: (s) => ({ name: s, profile: 'tda-worker', manager: 'smon-mgr' }),
    judge: (_s, req): Verdict => {
      judged.push(req.target ?? '')
      return req.target?.startsWith('git status') ? { effect: 'pass', reason: 'passbook', entry: 'p_00000001', scope: 'crew:smon-mgr' } : { effect: 'none', reason: 'tierD:no-match' }
    },
    extractWindow: (ref, cur) => fakeWindow(ref, cur),
    ledger,
    newEpisodeId: () => `ep_${String(++n).padStart(26, '0')}`,
    now: () => t,
    log: () => {},
    ...over,
  }
  const gk = new Gatekeeper(deps, { seenEveryMs: 0 })
  return {
    gk, ledger, judged, screens,
    setSessions: (s: string[] | null) => { sessions = s },
    advance: (ms: number) => { t += ms },
    evs: (ev?: string) => ledger.events.filter((e) => !ev || e.ev === ev),
  }
}

// ─── core ───────────────────────────────────────────────────────────────────

describe('Gatekeeper core (shadow)', () => {
  it('idle → reference; waiting → open + verdict (shadow) with the diff window', async () => {
    const x = setup()
    await x.gk.tick()
    expect(x.evs()).toEqual([])
    x.screens.w1 = PROMPT('git status')
    await x.gk.tick()
    const [open, verdict] = x.evs()
    expect(open).toMatchObject({
      ev: 'open', session: 'w1', profile: 'tda-worker', manager: 'smon-mgr', cli: 'claude', tool: 'bash',
      command: 'git status', seen: 1, shadow: true, snap: `snap/2026-10-09/${open.ep}.txt.gz`,
      window: { method: 'diff', text: 'Bash command\n  git status\nDo you want to proceed?\n❯ 1. Yes', lines: 4 },
    })
    expect(verdict).toEqual({ ev: 'verdict', ep: open.ep, by: 'gate', effect: 'pass', entry: 'p_00000001', scope: 'crew:smon-mgr', reason: 'passbook', shadow: true })
    expect(x.gk.stats.verdicts.pass).toBe(1)
  })

  it('no reference frame → tail window', async () => {
    const x = setup()
    x.screens.w1 = PROMPT('ls')
    await x.gk.tick()
    expect(x.evs('open')[0].window.method).toBe('tail')
  })

  it('same window re-detected → one episode (seen merged), judged once', async () => {
    const x = setup()
    x.screens.w1 = PROMPT('npm test')
    for (let i = 0; i < 3; i++) { await x.gk.tick(); x.advance(3000) }
    expect(x.evs('open')).toHaveLength(1)
    expect(x.judged).toEqual(['npm test'])
    expect(x.evs('seen').map((e) => e.seen)).toEqual([2, 3])
  })

  it('window changed → close (window-changed) + new episode', async () => {
    const x = setup()
    x.screens.w1 = PROMPT('npm test')
    await x.gk.tick()
    x.screens.w1 = PROMPT('npm run build')
    await x.gk.tick()
    const opens = x.evs('open')
    expect(opens.map((o) => o.command)).toEqual(['npm test', 'npm run build'])
    expect(x.evs('close')[0]).toMatchObject({ ep: opens[0].ep, outcome: 'vanished', resolvedBy: 'unknown', why: 'window-changed' })
  })

  it('prompt gone → close vanished with waitMs; reference refreshed', async () => {
    const x = setup()
    x.screens.w1 = PROMPT('npm test')
    await x.gk.tick()
    x.advance(41_000)
    x.screens.w1 = IDLE
    await x.gk.tick()
    expect(x.evs('close')[0]).toMatchObject({ outcome: 'vanished', resolvedBy: 'unknown', answer: null, waitMs: 41_000, why: 'prompt-gone' })
    expect(x.gk.openEpisodes()).toEqual({})
  })

  it('session disappears → close; enumeration failure (null) keeps state', async () => {
    const x = setup()
    x.screens.w1 = PROMPT('npm test')
    await x.gk.tick()
    x.setSessions(null)
    await x.gk.tick()
    expect(x.evs('close')).toEqual([])
    x.setSessions([])
    await x.gk.tick()
    expect(x.evs('close')[0].why).toBe('session-gone')
    expect(x.gk.stats.sessions).toBe(0)
  })

  it('question prompt → tool question, effect none, gate not consulted', async () => {
    const x = setup()
    x.screens.w1 = 'work\nWhich option?\n1. a\n2. b'
    await x.gk.tick()
    expect(x.evs('open')[0].tool).toBe('question')
    expect(x.evs('verdict')[0].effect).toBe('none')
    expect(x.judged).toEqual([])
  })

  it('gate error → cannot-judge; capture failure keeps state; a throwing session does not stop others', async () => {
    const x = setup({ judge: () => { throw new Error('boom') } })
    x.setSessions(['w1', 'w2'])
    x.screens.w1 = PROMPT('x')
    x.screens.w2 = PROMPT('y')
    await x.gk.tick()
    expect(x.evs('verdict').map((v) => v.effect)).toEqual(['cannot-judge', 'cannot-judge'])
    x.screens.w1 = null
    await x.gk.tick()
    expect(x.evs('close')).toEqual([])

    const y = setup({ capture: async (s) => { if (s === 'bad') throw new Error('tmux'); return PROMPT('ok') } })
    y.setSessions(['bad', 'good'])
    await y.gk.tick()
    expect(y.gk.stats.errors).toBe(1)
    expect(y.evs('open').map((o) => o.session)).toEqual(['good'])
  })

  it('shutdown closes open episodes', async () => {
    const x = setup()
    x.screens.w1 = PROMPT('npm test')
    await x.gk.tick()
    await x.gk.shutdown()
    expect(x.evs('close')[0].why).toBe('gatekeeper-stopped')
  })

  it('toolOf / mapOutcome', () => {
    expect(toolOf('permission', { type: 'Bash' })).toBe('bash')
    expect(toolOf('permission', { type: 'mcp:x:y' })).toBe('mcp:x:y')
    expect(toolOf('permission', { type: 'unknown' })).toBe('other')
    expect(mapOutcome({ outcome: 'MATCH' })).toBe('pass')
    expect(mapOutcome({ outcome: 'DENY' })).toBe('block')
    expect(mapOutcome({ outcome: 'NO_MATCH', humanOnly: true })).toBe('hold')
    expect(mapOutcome({ outcome: 'NO_MATCH' })).toBe('none')
  })
})

describe('never sends input', () => {
  const src = (f: string) => readFileSync(join(__dirname, '..', ...f.split('/')), 'utf-8')
  it.each(['gatekeeper/core.ts', 'gatekeeper/deps.ts', 'cli/gatekeeper.ts'])('%s has no input path (send-keys / imessenger / KeySender / Responder / approve)', (f) => {
    const code = src(f).split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n')
    expect(code).not.toMatch(/send-keys|imessenger|KeySender|Responder|approveSession|approveWithKey|keySender|sendKey/)
  })

  it('the only tmux call is capture-pane', () => {
    const tmux = src('gatekeeper/deps.ts').match(/execFile\('tmux', \[[^\]]*/g) ?? []
    expect(tmux).toHaveLength(1)
    expect(tmux[0]).toMatch(/'capture-pane'/)
  })
})

// ─── lock ───────────────────────────────────────────────────────────────────

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'smon-gk-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks() })

describe('singleton lock', () => {
  const live = { isAlive: () => true, procStartOf: () => '111' }

  it('one holder; second refused while live; release only by the holder', () => {
    const a = acquireLock('shadow', { home, pid: 10, ...live })
    expect(a.ok).toBe(true)
    const b = acquireLock('shadow', { home, pid: 11, ...live })
    expect(b.ok).toBe(false)
    expect(!b.ok && b.reason).toMatch(/already running \(pid 10, shadow/)
    if (a.ok) a.release()
    expect(existsSync(lockPath(home))).toBe(false)
  })

  it('dead pid or reused pid (procStart differs) → stale, replaced', () => {
    acquireLock('shadow', { home, pid: 10, ...live })
    const dead = acquireLock('shadow', { home, pid: 12, isAlive: (p) => p !== 10, procStartOf: () => '111' })
    expect(dead.ok && dead.replacedStale).toBe(true)
    const reused = acquireLock('shadow', { home, pid: 13, isAlive: () => true, procStartOf: (p) => (p === 12 ? '999' : '111') })
    expect(reused.ok && reused.replacedStale).toBe(true)
    expect(readLock(home)?.pid).toBe(13)
  })

  it('isLockLive', () => {
    expect(isLockLive(null)).toBe(false)
    expect(isLockLive({ pid: 1, procStart: '5', startedAt: 'x', mode: 'shadow' }, { isAlive: () => true, procStartOf: () => '5' })).toBe(true)
    expect(isLockLive({ pid: 1, procStart: '5', startedAt: 'x', mode: 'shadow' }, { isAlive: () => true, procStartOf: () => '6' })).toBe(false)
  })
})

// ─── CLI ────────────────────────────────────────────────────────────────────

describe('smon gatekeeper start|stop|status', () => {
  const owner = { inTmux: false }
  const worker = { sessionName: 'w1', source: 'env' as const, registered: true, profile: 'tda-worker', manager: 'smon-mgr' }
  const mgr = { sessionName: 'smon-mgr', source: 'env' as const, registered: true, profile: 'tda-manager' }
  const live = { isAlive: () => true, procStartOf: () => '111' }

  function fakeLoad() {
    const x = setup()
    x.screens.w1 = PROMPT('git status')
    return { x, loadDeps: async () => ({ ok: true as const, deps: (x.gk as any).d as GatekeeperDeps, ledgerDir: '/fake/ledger' }) }
  }

  it('active mode refused (no --shadow), before anything else', async () => {
    const r = await runGatekeeperStart({}, { home, caller: owner })
    expect(r).toEqual({ code: 1, out: [], err: [ACTIVE_REFUSED] })
    expect(existsSync(lockPath(home))).toBe(false)
  })

  it('worker refused; manager and owner accepted', async () => {
    expect((await runGatekeeperStart({ shadow: true }, { home, caller: worker })).err[0]).toMatch(/refused — worker profile/)
    const { loadDeps } = fakeLoad()
    for (const caller of [owner, mgr]) {
      const r = await runGatekeeperStart({ shadow: true }, { home, caller, loadDeps, maxTicks: 1, sleep: async () => {}, onStop: () => {}, log: () => {}, ...live })
      expect(r.code).toBe(0)
    }
  })

  it('old smon packages → refused with the missing exports', async () => {
    const r = await runGatekeeperStart({ shadow: true }, { home, caller: owner, loadDeps: async () => ({ ok: false, missing: ['@ist/smon-core.LedgerStore'] }) })
    expect(r.code).toBe(1)
    expect(r.err[0]).toMatch(/missing: @ist\/smon-core\.LedgerStore/)
    expect(r.err[1]).toMatch(/smon-core >= 0\.4\.0 and @ist\/smon-approval >= 0\.6\.0/)
  })

  it('foreground run: ticks, writes status, records the ledger, releases the lock', async () => {
    const { x, loadDeps } = fakeLoad()
    const r = await runGatekeeperStart({ shadow: true, interval: '1000' }, { home, caller: owner, loadDeps, maxTicks: 2, sleep: async () => {}, onStop: () => {}, log: () => {}, ...live })
    expect(r.out[0]).toMatch(/stopped after 2 tick\(s\): 1 episode\(s\) recorded/)
    expect(x.evs('open')).toHaveLength(1)
    expect(x.evs('close')[0].why).toBe('gatekeeper-stopped')
    expect(existsSync(lockPath(home))).toBe(false)
    const st = JSON.parse(readFileSync(statusPath(home), 'utf-8'))
    expect(st).toMatchObject({ state: 'stopped', mode: 'shadow', intervalMs: 1000, ticks: 2, opened: 1, ledgerDir: '/fake/ledger' })
  })

  it('stop signal ends the loop', async () => {
    const { loadDeps } = fakeLoad()
    let stop: () => void = () => {}
    let ticks = 0
    const r = await runGatekeeperStart({ shadow: true }, {
      home, caller: owner, loadDeps, log: () => {}, ...live,
      onStop: (fn) => { stop = fn },
      sleep: async () => { if (++ticks === 3) stop() },
    })
    expect(r.out[0]).toMatch(/stopped after 3 tick/)
  })

  it('already running → refused; -d spawns `gatekeeper start --shadow` in the background', async () => {
    acquireLock('shadow', { home, pid: 77, ...live })
    expect((await runGatekeeperStart({ shadow: true }, { home, caller: owner, ...live })).err[0]).toMatch(/already running \(pid 77/)
    rmSync(lockPath(home))
    const spawned: string[][] = []
    const r = await runGatekeeperStart({ shadow: true, daemon: true }, { home, caller: owner, ...live, spawnDaemon: (args) => { spawned.push(args); return 4242 } })
    expect(r.out[0]).toMatch(/pid 4242/)
    expect(spawned).toEqual([['gatekeeper', 'start', '--shadow', '--interval', '3000']])
  })

  it('stop: not running / stale lock removed / live → SIGTERM; worker refused', () => {
    expect(runGatekeeperStop({ home, caller: owner }).out[0]).toBe('Gatekeeper is not running.')
    acquireLock('shadow', { home, pid: 50, ...live })
    expect(runGatekeeperStop({ home, caller: owner, isAlive: () => false }).out[0]).toMatch(/removed a stale lock of pid 50/)
    expect(existsSync(lockPath(home))).toBe(false)
    acquireLock('shadow', { home, pid: 51, ...live })
    const killed: [number, string][] = []
    expect(runGatekeeperStop({ home, caller: mgr, ...live, kill: (p, s) => { killed.push([p, s]) } }).code).toBe(0)
    expect(killed).toEqual([[51, 'SIGTERM']])
    expect(runGatekeeperStop({ home, caller: worker, ...live }).code).toBe(1)
  })

  it('status: text and json', async () => {
    expect(runGatekeeperStatus({}, { home }).out).toEqual(['Gatekeeper: not running'])
    const { loadDeps } = fakeLoad()
    await runGatekeeperStart({ shadow: true }, { home, caller: owner, loadDeps, maxTicks: 1, sleep: async () => {}, onStop: () => {}, log: () => {}, ...live })
    acquireLock('shadow', { home, pid: 60, ...live })
    const text = runGatekeeperStatus({}, { home, ...live }).out.join('\n')
    expect(text).toMatch(/running \(shadow\) — pid 60/)
    expect(text).toMatch(/verdicts pass 1/)
    const j = JSON.parse(runGatekeeperStatus({ json: true }, { home, ...live }).out[0])
    expect(j).toMatchObject({ running: true, lock: { pid: 60 }, status: { opened: 1 } })
  })
})

describe('dependency check', () => {
  it('the pinned smon-core / smon-approval provide every gatekeeper export', async () => {
    const core = (await import('@ist/smon-core')) as Record<string, unknown>
    const approval = (await import('@ist/smon-approval')) as Record<string, unknown>
    expect(missingExports({ '@ist/smon-core': core, '@ist/smon-approval': approval })).toEqual([])
  })

  it('lists missing exports of older builds', () => {
    const fn = () => {}
    const full = Object.fromEntries(Object.entries(REQUIRED).map(([k, names]) => [k, Object.fromEntries(names.map((n) => [n, fn]))]))
    expect(missingExports(full)).toEqual([])
    expect(missingExports({ ...full, '@ist/smon-core': { createIstSessionSource: fn } })).toEqual(['@ist/smon-core.LedgerStore', '@ist/smon-core.newEpisodeId'])
    expect(missingExports({ ...full, '@ist/smon-approval': null })).toHaveLength(4)
    const throwing = new Proxy({}, { get: () => { throw new Error('strict mock') } })
    expect(missingExports({ ...full, '@ist/smon-core': throwing as any })).toHaveLength(3)
  })
})
