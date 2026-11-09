/**
 * `smon prompts collect` — singleton lock, config gate, status/stop visibility.
 * HOME is redirected to a temp dir (os.homedir mocked) — never the real ~/.ist.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, rmSync, utimesSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const TEST_HOME = join(tmpdir(), `smon-collect-test-${process.pid}`)
vi.mock('os', async () => {
  const actual: any = await vi.importActual('os')
  return { ...actual, homedir: () => TEST_HOME }
})
vi.mock('@ist/connection-config', () => ({
  getDetectionServer: () => 'ws://default',
  getLoggedInUserId: () => 'u',
}))

const { acquireCollectorLock, releaseCollectorLock, runningCollectorPid, collectorLockPath, procStartTime } = await import('../state/collectorLock.js')
const { runCollector, resolveCollectorServer } = await import('../cli/collect.js')
const { listRunningInstances } = await import('../state/index.js')

const SMON = join(TEST_HOME, '.ist', 'smon')

function fakeCollector(captured: any[]) {
  return (o: any) => {
    captured.push(o)
    return { start: vi.fn(async () => {}), stop: vi.fn(), stats: { sessions: 0, serverSessions: 0, fallbackSessions: 0, captures: 0, fallbackCaptures: 0, lastTickMs: 0 } } as any
  }
}

beforeEach(() => {
  rmSync(TEST_HOME, { recursive: true, force: true })
  mkdirSync(SMON, { recursive: true })
})
afterAll(() => rmSync(TEST_HOME, { recursive: true, force: true }))

describe('collector lock', () => {
  it('single holder; dead holder is taken over', () => {
    expect(acquireCollectorLock(process.pid).ok).toBe(true)
    expect(runningCollectorPid()).toBe(process.pid)
    // another live process (our parent) cannot take it
    const other = acquireCollectorLock(process.ppid)
    expect(other).toEqual({ ok: false, pid: process.pid })
    releaseCollectorLock(process.pid)
    expect(existsSync(collectorLockPath())).toBe(false)
    writeFileSync(collectorLockPath(), '999999999') // dead pid
    expect(acquireCollectorLock(process.pid).ok).toBe(true)
    releaseCollectorLock(process.pid)
  })
})

describe('collector lock — QA LOW-5', () => {
  it('records pid + /proc start time', () => {
    expect(acquireCollectorLock(process.pid).ok).toBe(true)
    const content = readFileSync(collectorLockPath(), 'utf-8').trim()
    const start = procStartTime(process.pid)
    expect(content).toBe(start ? `${process.pid} ${start}` : String(process.pid))
    releaseCollectorLock(process.pid)
  })

  it('PID reuse: live pid with a different start time is treated as stale', () => {
    if (!procStartTime(process.ppid)) return // no /proc → pid-only semantics
    writeFileSync(collectorLockPath(), `${process.ppid} 1`) // parent alive, but not the recorded process
    expect(runningCollectorPid()).toBeNull()
    expect(acquireCollectorLock(process.pid).ok).toBe(true)
    releaseCollectorLock(process.pid)
  })

  it('empty / unreadable lock is taken over (not "success without lock")', () => {
    writeFileSync(collectorLockPath(), '')
    expect(acquireCollectorLock(process.pid).ok).toBe(true)
    expect(runningCollectorPid()).toBe(process.pid)
    releaseCollectorLock(process.pid)
  })

  it('stale-takeover race: a fresh takeover mutex held by another starter → ok:false (pid 0)', () => {
    writeFileSync(collectorLockPath(), '999999999')
    writeFileSync(`${collectorLockPath()}.takeover`, '12345')
    expect(acquireCollectorLock(process.pid)).toEqual({ ok: false, pid: 0 })
    // the lock itself was not touched by the loser
    expect(readFileSync(collectorLockPath(), 'utf-8')).toBe('999999999')
  })

  it('an abandoned (old) takeover mutex is cleared so a later attempt succeeds', () => {
    writeFileSync(collectorLockPath(), '999999999')
    const m = `${collectorLockPath()}.takeover`
    writeFileSync(m, '12345')
    const old = new Date(Date.now() - 60_000)
    utimesSync(m, old, old)
    expect(acquireCollectorLock(process.pid).ok).toBe(false) // clears the abandoned mutex
    expect(acquireCollectorLock(process.pid).ok).toBe(true)
    releaseCollectorLock(process.pid)
  })
})

describe('runCollector', () => {
  it('starts read-only collector, registers kind=collector state, cleans up on stop', async () => {
    const created: any[] = []
    const logs: string[] = []
    const stop = await runCollector({ interval: '1500', server: false }, { createCollector: fakeCollector(created), log: (m) => logs.push(m), onExit: vi.fn(), installSignals: false })
    expect(stop).toBeTypeOf('function')
    expect(created[0].useServer).toBe(false)
    const cap = created[0].capturer()
    expect(cap).not.toBeNull()
    expect((cap as any).source).toBe('collector')
    const inst = listRunningInstances()
    expect(inst).toHaveLength(1)
    expect(inst[0]).toMatchObject({ kind: 'collector', sessions: [], pid: process.pid })
    expect(runningCollectorPid()).toBe(process.pid)
    await stop!()
    expect(listRunningInstances()).toHaveLength(0)
    expect(runningCollectorPid()).toBeNull()
  })

  it('refuses when another collector holds the lock', async () => {
    writeFileSync(collectorLockPath(), String(process.ppid))
    const onExit = vi.fn()
    const logs: string[] = []
    const r = await runCollector({ server: false }, { createCollector: fakeCollector([]), log: (m) => logs.push(m), onExit, installSignals: false })
    expect(r).toBeNull()
    expect(onExit).toHaveBeenCalledWith(1)
    expect(logs.join('\n')).toMatch(/already running \(PID \d+\)/)
  })

  it('config promptCapture.enabled=false → not started, nothing stored', async () => {
    writeFileSync(join(SMON, 'config.json'), JSON.stringify({ promptCapture: { enabled: false } }))
    const onExit = vi.fn()
    const created: any[] = []
    const r = await runCollector({ server: false }, { createCollector: fakeCollector(created), log: () => {}, onExit, installSignals: false })
    expect(r).toBeNull()
    expect(onExit).toHaveBeenCalledWith(0)
    expect(created).toHaveLength(0)
    expect(existsSync(join(SMON, 'prompts'))).toBe(false)
  })

  it('server resolution: --no-server / explicit alias / config / default', () => {
    expect(resolveCollectorServer(false, {})).toBeNull()
    expect(resolveCollectorServer('local', {})).toBe('ws://localhost:3100/ws')
    expect(resolveCollectorServer(undefined, { defaultServer: 'ws://cfg' })).toBe('ws://cfg')
    expect(resolveCollectorServer(undefined, {})).toBe('ws://default')
  })
})

describe('status / stop visibility', () => {
  it('status prints the collector kind; stop collector targets it', async () => {
    writeFileSync(join(SMON, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessions: [], notifySession: '', startedAt: Date.now(), interval: 1500, kind: 'collector' }))
    const { Command } = await import('commander')
    const { registerStatusCommand } = await import('../cli/status.js')
    const out: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((m: any) => { out.push(String(m)) })
    const p = new Command()
    registerStatusCommand(p)
    await p.parseAsync(['node', 'smon', 'status'])
    spy.mockRestore()
    expect(out.join('\n')).toMatch(/prompt collector/)

    const { registerStopCommand } = await import('../cli/stop.js')
    const kill = vi.spyOn(process, 'kill').mockImplementation(((pid: number, sig?: any) => {
      if (sig === 'SIGTERM') return true
      return true
    }) as any)
    const out2: string[] = []
    const spy2 = vi.spyOn(console, 'log').mockImplementation((m: any) => { out2.push(String(m)) })
    const p2 = new Command()
    registerStopCommand(p2)
    await p2.parseAsync(['node', 'smon', 'stop', 'collector'])
    spy2.mockRestore()
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTERM')
    kill.mockRestore()
    expect(out2.join('\n')).toMatch(/Stopped prompt collector/)
    // a worker-named stop must NOT hit the collector
    expect(readdirSync(SMON)).toContain(`${process.pid}.json`)
  })
})
