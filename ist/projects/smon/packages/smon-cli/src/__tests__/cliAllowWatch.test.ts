/**
 * CLI permission-file watch (design §7) — fake fs, injected clock (no real
 * files, timers or messaging), gatekeeper wiring, and `smon pass report`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { DEFAULT_CLI_ADAPTER } from '@ist/smon-approval'
import { CliAllowWatcher, formatAlert, readAllowList, type WatchFs } from '../gatekeeper/cliAllowWatch.js'
import { buildPassReport, renderPassReport, runPassReport } from '../cli/passReport.js'
import { runGatekeeperStart, type CliWatchLike } from '../cli/gatekeeper.js'
import { Gatekeeper, type GatekeeperDeps } from '../gatekeeper/core.js'

const HOME = '/h'
const ROOT = '/h/manager24'

/** In-memory fs: files with content + mtime; directories derived from paths. */
function fakeFs(files: Record<string, string>) {
  const f = new Map<string, { text: string; mtimeMs: number }>(Object.entries(files).map(([p, t]) => [p, { text: t, mtimeMs: 1 }]))
  let reads = 0
  const fs: WatchFs = {
    stat: (p) => (f.has(p) ? { mtimeMs: f.get(p)!.mtimeMs } : null),
    readFile: (p) => { reads++; return f.get(p)?.text ?? null },
    listDir: (dir) => {
      const names = new Map<string, boolean>()
      for (const p of f.keys()) {
        if (!p.startsWith(dir + '/')) continue
        const rest = p.slice(dir.length + 1).split('/')
        names.set(rest[0], rest.length > 1 || names.get(rest[0]) === true)
      }
      return [...names].map(([name, dir]) => ({ name, dir, symlink: false }))
    },
  }
  return {
    fs,
    reads: () => reads,
    write: (p: string, text: string) => { const cur = f.get(p); f.set(p, { text, mtimeMs: (cur?.mtimeMs ?? 0) + 1 }) },
    touch: (p: string) => { f.get(p)!.mtimeMs++ },
  }
}

const settings = (allow: string[]) => JSON.stringify({ permissions: { allow }, hooks: {} })

function setup(files: Record<string, string>, over: { send?: (to: string, text: string) => boolean } = {}) {
  const ffs = fakeFs(files)
  let t = 0
  const sent: [string, string][] = []
  const events: any[] = []
  let id = 0
  const w = new CliAllowWatcher({
    patterns: DEFAULT_CLI_ADAPTER.permissionConfigPaths({ home: HOME }),
    scanRoots: [ROOT],
    fs: ffs.fs,
    ledger: { append: (e) => { events.push(e) } },
    send: over.send ?? ((to, text) => { sent.push([to, text]); return true }),
    now: () => t,
    newId: () => `cfg_${String(++id).padStart(8, '0')}`,
  })
  return { w, ffs, sent, events, advance: (ms: number) => { t += ms } }
}

const FILES = {
  '/h/.claude/settings.json': settings(['Read(*)']),
  '/h/.claude/settings.local.json': settings([]),
  '/h/manager24/proj/a/.claude/settings.local.json': settings(['Bash(ls:*)']),
  '/h/manager24/proj/a/src/x.ts': 'x',
  '/h/manager24/proj/a/node_modules/dep/.claude/settings.json': settings(['Bash(*)']),
  '/h/manager24/.git/x/.claude/settings.json': settings(['Bash(*)']),
}

describe('CliAllowWatcher', () => {
  it('uses the smon-approval claude adapter paths; finds repo files, skips node_modules / hidden dirs', () => {
    const x = setup(FILES)
    x.w.tick()
    expect(x.w.files()).toEqual(['/h/.claude/settings.json', '/h/.claude/settings.local.json', '/h/manager24/proj/a/.claude/settings.local.json'])
    expect(x.events).toEqual([]) // first sighting = baseline
  })

  it('new entry → one notice per target + ledger event; removals and unchanged files are silent', () => {
    const x = setup(FILES)
    x.w.tick()
    const file = '/h/manager24/proj/a/.claude/settings.local.json'
    x.ffs.write(file, settings(['Bash(ls:*)', 'Bash(git commit:*)', 'Bash(rm -rf:*)']))
    x.advance(15_000)
    x.w.tick()
    expect(x.sent.map(([to]) => to)).toEqual(['smon-mgr', 'general-mgr'])
    expect(x.sent[0][1]).toBe(`[smon] CLI-ALLOW-ADDED ${file} +2: Bash(git commit:*), Bash(rm -rf:*)`)
    expect(x.events).toEqual([{
      ev: 'cli-allow-added', ep: 'cfg_00000001', file, added: ['Bash(git commit:*)', 'Bash(rm -rf:*)'], count: 2, total: 3,
      line: x.sent[0][1], notified: ['smon-mgr', 'general-mgr'], notifyFailed: [],
    }])
    x.ffs.write(file, settings(['Bash(ls:*)']))
    x.advance(15_000)
    x.w.tick()
    expect(x.events).toHaveLength(1)
  })

  it('polls only every pollMs and reads a file only when its mtime changed', () => {
    const x = setup(FILES)
    x.w.tick()
    const reads = x.ffs.reads()
    x.ffs.write('/h/.claude/settings.json', settings(['Read(*)', 'Bash(npm:*)']))
    x.advance(5_000)
    x.w.tick()
    expect(x.events).toHaveLength(0) // throttled
    x.advance(10_000)
    x.w.tick()
    expect(x.events).toHaveLength(1)
    expect(x.ffs.reads()).toBe(reads + 1)
  })

  it('broken JSON is skipped; the next valid write is diffed against the last good list', () => {
    const x = setup(FILES)
    x.w.tick()
    x.ffs.write('/h/.claude/settings.json', '{ broken')
    x.advance(15_000); x.w.tick()
    expect(x.events).toHaveLength(0)
    x.ffs.write('/h/.claude/settings.json', settings(['Read(*)', 'WebFetch(*)']))
    x.advance(15_000); x.w.tick()
    expect(x.events[0].added).toEqual(['WebFetch(*)'])
  })

  it('a settings file created after the initial scan is found on rescan; all its entries count as added', () => {
    const x = setup(FILES)
    x.w.tick()
    x.ffs.write('/h/manager24/proj/b/.claude/settings.local.json', settings(['Bash(curl:*)']))
    x.advance(10 * 60_000)
    x.w.tick()
    expect(x.events[0]).toMatchObject({ file: '/h/manager24/proj/b/.claude/settings.local.json', added: ['Bash(curl:*)'], count: 1 })
  })

  it('failed notice → recorded, retried with backoff; success or give-up recorded as cli-allow-notify', () => {
    let down = true
    const x = setup(FILES, { send: (to) => !(down && to === 'general-mgr') })
    x.w.tick()
    x.ffs.write('/h/.claude/settings.json', settings(['Read(*)', 'Bash(x:*)']))
    x.advance(15_000); x.w.tick()
    expect(x.events[0]).toMatchObject({ notified: ['smon-mgr'], notifyFailed: ['general-mgr'] })
    x.advance(15_000); x.w.tick() // attempt 2 fails
    expect(x.events).toHaveLength(1)
    down = false
    x.advance(30_000); x.w.tick() // attempt 3 ok
    expect(x.events[1]).toEqual({ ev: 'cli-allow-notify', ep: x.events[0].ep, to: 'general-mgr', ok: true, attempts: 3 })

    const y = setup(FILES, { send: () => false })
    y.w.tick()
    y.ffs.write('/h/.claude/settings.json', settings(['Read(*)', 'Bash(y:*)']))
    for (let i = 0; i < 12; i++) { y.advance(60_000); y.w.tick() }
    const gaveUp = y.events.filter((e) => e.ev === 'cli-allow-notify')
    expect(gaveUp.map((e) => [e.to, e.ok, e.attempts])).toEqual([['smon-mgr', false, 5], ['general-mgr', false, 5]])
    expect(y.w.stats.notifyFailures).toBe(2)
  })

  it('exit code 3 (undelivered) is never retried — first send or a retry', () => {
    const undelivered = () => { throw Object.assign(new Error('not delivered'), { status: 3 }) }
    const calls: string[] = []
    const x = setup(FILES, { send: (to) => { calls.push(to); if (to === 'general-mgr') undelivered(); return true } })
    x.w.tick()
    x.ffs.write('/h/.claude/settings.json', settings(['Read(*)', 'Bash(z:*)']))
    x.advance(15_000); x.w.tick()
    for (let i = 0; i < 10; i++) { x.advance(60_000); x.w.tick() }
    expect(calls).toEqual(['smon-mgr', 'general-mgr'])
    expect(x.events[0]).toMatchObject({ notified: ['smon-mgr'], notifyFailed: ['general-mgr'] })
    expect(x.events[1]).toEqual({ ev: 'cli-allow-notify', ep: x.events[0].ep, to: 'general-mgr', ok: false, attempts: 1, undelivered: true })
    expect(x.w.stats.notifyFailures).toBe(1)

    // other failure first (retried), then exit 3 on the retry → stops there
    let n = 0
    const y = setup(FILES, { send: () => { n++; if (n === 1) return false; undelivered(); return true } })
    ;(y.w as any).o.alertTo = ['m']
    y.w.tick()
    y.ffs.write('/h/.claude/settings.json', settings(['Read(*)', 'Bash(q:*)']))
    y.advance(15_000); y.w.tick()
    for (let i = 0; i < 10; i++) { y.advance(60_000); y.w.tick() }
    expect(n).toBe(2)
    expect(y.events.filter((e) => e.ev === 'cli-allow-notify')).toEqual([{ ev: 'cli-allow-notify', ep: y.events[0].ep, to: 'm', ok: false, attempts: 2, undelivered: true }])
  })

  it('timeout (uncertain) is never retried and is logged — first send or a retry', () => {
    const timeout = () => { throw Object.assign(new Error('spawnSync imessenger ETIMEDOUT'), { code: 'ETIMEDOUT', signal: 'SIGTERM' }) }
    const calls: string[] = []
    const logs: string[] = []
    const ffs = fakeFs(FILES)
    let t = 0
    const events: any[] = []
    const w = new CliAllowWatcher({
      patterns: DEFAULT_CLI_ADAPTER.permissionConfigPaths({ home: HOME }), scanRoots: [ROOT], fs: ffs.fs,
      ledger: { append: (e) => { events.push(e) } }, alertTo: ['a', 'b'],
      send: (to) => { calls.push(to); if (to === 'b') timeout(); if (to === 'a' && calls.length === 1) return false; if (to === 'a') timeout(); return true },
      now: () => t, log: (m) => logs.push(m), newId: () => 'cfg_t',
    })
    w.tick()
    ffs.write('/h/.claude/settings.json', settings(['Read(*)', 'Bash(t:*)']))
    t += 15_000; w.tick()
    for (let i = 0; i < 10; i++) { t += 60_000; w.tick() }
    // a: fail → retried once → timeout → stop; b: timeout → never retried
    expect(calls).toEqual(['a', 'b', 'a'])
    expect(events.filter((e) => e.ev === 'cli-allow-notify')).toEqual([
      { ev: 'cli-allow-notify', ep: 'cfg_t', to: 'b', ok: false, attempts: 1, uncertain: true },
      { ev: 'cli-allow-notify', ep: 'cfg_t', to: 'a', ok: false, attempts: 2, uncertain: true },
    ])
    expect(logs.filter((l) => /delivery uncertain, not retried/.test(l))).toHaveLength(2)
    expect(w.stats.notifyFailures).toBe(2)
  })

  it('never writes the watched files (fs surface has no write) and never throws', () => {
    const x = setup(FILES)
    x.ffs.fs.listDir = () => { throw new Error('EIO') }
    expect(() => x.w.tick()).not.toThrow()
  })

  it('helpers', () => {
    expect(readAllowList('{"permissions":{"allow":["a",1,"b"]}}')).toEqual(['a', 'b'])
    expect(readAllowList('{}')).toEqual([])
    expect(readAllowList('nope')).toBeNull()
    expect(formatAlert('/f', ['a', 'b', 'c', 'd', 'e'])).toBe('[smon] CLI-ALLOW-ADDED /f +5: a, b, c …(+2)')
    expect(formatAlert('/f', ['x'.repeat(100)])).toMatch(/\+1: x{79}…$/)
  })
})

describe('smon pass report', () => {
  const events = [
    { ev: 'open', ep: 'ep_1', ts: '2026-10-09T10:00:00Z', session: 'w1', command: 'npm test', window: { text: '', lines: 0, method: 'tail', hash: 'h' } },
    { ev: 'verdict', ep: 'ep_1', ts: '2026-10-09T10:00:00Z', by: 'gate', effect: 'none', reason: 'x' },
    { ev: 'close', ep: 'ep_1', ts: '2026-10-09T10:01:00Z', outcome: 'vanished', resolvedBy: 'unknown', waitMs: 60_000 },
    { ev: 'open', ep: 'ep_2', ts: '2026-10-09T11:00:00Z', session: 'w2', command: 'git push', window: { text: '', lines: 0, method: 'tail', hash: 'h' } },
    { ev: 'verdict', ep: 'ep_2', ts: '2026-10-09T11:00:00Z', by: 'gate', effect: 'hold', reason: 'y' },
    { ev: 'cli-allow-added', ep: 'cfg_1', ts: '2026-10-09T12:00:00Z', file: '/r/.claude/settings.local.json', added: ['Bash(rm:*)'], count: 1, total: 4, notified: ['smon-mgr'], notifyFailed: ['general-mgr'] },
    { ev: 'cli-allow-notify', ep: 'cfg_1', ts: '2026-10-09T12:05:00Z', to: 'general-mgr', ok: false, attempts: 5 },
  ]

  it('episodes and CLI permission-file additions (with notice outcome)', () => {
    const r = buildPassReport(events as any)
    expect(r.episodes).toMatchObject({ total: 2, open: 1, effects: { none: 1, hold: 1 }, totalWaitMs: 60_000, medianWaitMs: 60_000 })
    expect(r.cliAdditions).toEqual([{ ts: '2026-10-09T12:00:00Z', file: '/r/.claude/settings.local.json', count: 1, added: ['Bash(rm:*)'], notified: ['smon-mgr'], notifyFailed: ['general-mgr'], retries: [{ to: 'general-mgr', ok: false, attempts: 5 }] }])
    const text = renderPassReport(r).join('\n')
    expect(text).toMatch(/CLI permission-file additions: 1/)
    expect(text).toMatch(/\/r\/\.claude\/settings\.local\.json {2}\+1 {2}\[noticed smon-mgr; NOT noticed general-mgr\]/)
    expect(text).toMatch(/\+ Bash\(rm:\*\)/)
  })

  it('reads the ledger directory; --since filters; bad --since → exit 1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'smon-report-'))
    try {
      writeFileSync(join(dir, '2026-10-09.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n{broken\n')
      const all = JSON.parse((await runPassReport({ json: true }, { ledgerDir: dir })).out[0])
      expect(all.episodes.total).toBe(2)
      expect(all.brokenLines).toBe(1)
      const late = JSON.parse((await runPassReport({ json: true, since: '2026-10-09T10:30:00Z' }, { ledgerDir: dir })).out[0])
      expect(late.episodes.total).toBe(1)
      expect(late.cliAdditions).toHaveLength(1)
      expect((await runPassReport({ since: 'yesterday-ish' }, { ledgerDir: dir })).code).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('gatekeeper wiring', () => {
  let home: string
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'smon-gkcw-')) })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  function loadDeps() {
    const ledger = { append: () => {}, snapshot: () => null, flush: async () => {}, dropped: 0 }
    const deps: GatekeeperDeps = {
      listSessions: async () => [], capture: async () => null, cliTypeOf: () => undefined, waiting: () => null,
      resolveRequest: () => ({ type: 'unknown' }), identityOf: (n) => ({ name: n }), judge: () => ({ effect: 'none', reason: '' }),
      extractWindow: () => ({ text: '', lines: 0, omittedLines: 0, method: 'tail', hash: '' }), ledger,
      newEpisodeId: () => 'ep_x', now: () => 0, log: () => {},
    }
    void Gatekeeper
    return async () => ({ ok: true as const, deps, ledgerDir: '/l' })
  }
  const base = (over: object = {}) => ({ home, caller: { inTmux: false }, loadDeps: loadDeps(), sleep: async () => {}, onStop: () => {}, log: () => {}, isAlive: () => true, procStartOf: () => '1', ...over })

  it('ticks the watch every loop (shadow mode too) and reports it in the status file', async () => {
    let ticks = 0
    let got: any
    const fake: CliWatchLike = { tick: () => { ticks++ }, stats: { files: 3, alerts: 1, notifyFailures: 0 }, files: () => [] }
    await runGatekeeperStart({ shadow: true, alertTo: 'a,b', scanRoot: ['/x'] }, base({ maxTicks: 3, cliWatch: (o: any) => { got = o; return fake } }) as any)
    expect(ticks).toBe(3)
    expect(got).toMatchObject({ alertTo: ['a', 'b'], scanRoots: ['/x'], home })
    const st = JSON.parse(readFileSync(join(home, '.ist', 'smon', 'gatekeeper.status.json'), 'utf-8'))
    expect(st.cliWatch).toEqual({ files: 3, alerts: 1, notifyFailures: 0, alertTo: ['a', 'b'], scanRoots: ['/x'] })
  })

  it('defaults: alert smon-mgr + general-mgr, scan ~/manager24; --no-cli-watch turns it off', async () => {
    let got: any
    await runGatekeeperStart({ shadow: true }, base({ maxTicks: 1, cliWatch: (o: any) => { got = o; return { tick() {}, stats: {}, files: () => [] } } }) as any)
    expect(got).toMatchObject({ alertTo: ['smon-mgr', 'general-mgr'], scanRoots: [join(home, 'manager24')] })
    let created = false
    await runGatekeeperStart({ shadow: true, cliWatch: false }, base({ maxTicks: 1, cliWatch: () => { created = true; return { tick() {}, stats: {}, files: () => [] } } }) as any)
    expect(created).toBe(false)
    expect(JSON.parse(readFileSync(join(home, '.ist', 'smon', 'gatekeeper.status.json'), 'utf-8')).cliWatch).toBeNull()
  })

  it('-d passes the watch options to the daemon', async () => {
    mkdirSync(join(home, '.ist', 'smon'), { recursive: true })
    const spawned: string[][] = []
    await runGatekeeperStart({ shadow: true, daemon: true, cliWatch: false, alertTo: 'x', scanRoot: ['/r'] }, base({ spawnDaemon: (a: string[]) => { spawned.push(a); return 1 } }) as any)
    expect(spawned[0]).toEqual(['gatekeeper', 'start', '--shadow', '--interval', '3000', '--no-cli-watch', '--alert-to', 'x', '--scan-root', '/r'])
  })

  it('notify.ts only sends messages (imessenger send), never prompt answers or keys', () => {
    const code = (f: string) => readFileSync(join(__dirname, '..', f), 'utf-8')
      .split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n')
    const notify = code('gatekeeper/notify.ts')
    const send = code('messenger/cliSend.ts')
    expect(notify).toMatch(/imessengerSend\(/)
    expect(send).toMatch(/\['send', to, text\]/)
    expect(send).not.toMatch(/'--from'/)
    for (const src of [notify, send]) expect(src).not.toMatch(/approve|cancel|send-keys|tmux/i)
  })
})
