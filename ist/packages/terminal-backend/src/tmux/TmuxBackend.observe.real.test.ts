/**
 * TmuxBackend 0.4.0-beta.1 observation surfaces — argv golden (real-bash legacy oracle) + REAL tmux:
 *   capture {joinWrapped} (-J) · getSessionInfo (display-message formats) ·
 *   startOutputLog/stopOutputLog (pipe-pane, PipePaneProcessor byte shape) · watch mode contract.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { TmuxBackend } from './TmuxBackend.js'
import { defaultExecutor, type CommandExecutor } from '../exec.js'
import { TerminalFeatureUnsupportedError } from '../interface.js'
import { legacyArgv } from './legacyArgv.testutil.js'

let hasTmux = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmux = true
} catch {
  hasTmux = false
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function recorder(stdout = '') {
  const calls: string[][] = []
  const exec: CommandExecutor = {
    async runArgv(f, a) {
      calls.push([f, ...a])
      return { stdout, stderr: '' }
    },
  }
  return { exec, calls }
}
function spy() {
  const calls: string[][] = []
  const exec: CommandExecutor = {
    async runArgv(f, a, o) {
      calls.push([f, ...a])
      return defaultExecutor.runArgv(f, a, o)
    },
  }
  return { exec, calls }
}
function rawKill(name: string) {
  try {
    execSync(`tmux kill-session -t "=${name}" 2>/dev/null`, { stdio: 'ignore' })
  } catch {
    /* gone */
  }
}

/** PipePaneProcessor addresses the session by its BARE name: `tmux pipe-pane -t S …`. */
const PIPEPANE = { prefix: '', exactMatch: false, quoteTarget: false, bareLocationTarget: true } as const
const MESSENGER = { prefix: '', exactMatch: true, quoteTarget: false, hasSessionRedirect: false } as const

describe('argv golden (pure)', () => {
  it('capture: default unchanged; joinWrapped adds -J (before -S)', async () => {
    const { exec, calls } = recorder()
    const b = new TmuxBackend({ exec })
    await b.capture({ session: 'foo', window: 0, pane: 0 }, { lines: 300 })
    await b.capture({ session: 'foo', window: 0, pane: 0 }, { lines: 300, joinWrapped: true })
    await b.capture({ session: 'foo', window: 0, pane: 0 }, { ansi: true, joinWrapped: true })
    expect(calls).toEqual([
      legacyArgv('tmux capture-pane -t "=ist--foo:0.0" -p -S -300'),
      legacyArgv('tmux capture-pane -t "=ist--foo:0.0" -p -J -S -300'),
      legacyArgv('tmux capture-pane -t "=ist--foo:0.0" -p -e -J'),
    ])
  })

  it('getSessionInfo: send-retry paneInfo shape `display-message -p -t =NAME: <fmt>`', async () => {
    const { exec, calls } = recorder('ist--w1\t1790000000\t4242\tclaude\n')
    const b = new TmuxBackend({ ...MESSENGER, exec })
    const info = await b.getSessionInfo({ session: 'ist--w1' })
    expect(calls[0]).toEqual([
      'tmux', 'display-message', '-p', '-t', '=ist--w1:',
      '#{session_name}\t#{session_created}\t#{pane_pid}\t#{pane_current_command}',
    ])
    expect(info).toEqual({
      name: 'ist--w1',
      createdAt: new Date(1790000000 * 1000).toISOString(),
      pid: 4242,
      currentCommand: 'claude',
    })
  })

  it('getSessionInfo: unparseable fields → explicit null', async () => {
    const { exec } = recorder('ist--w1\t\t\t\n')
    const info = await new TmuxBackend({ exec }).getSessionInfo({ session: 'w1' })
    expect(info).toEqual({ name: 'ist--w1', createdAt: null, pid: null, currentCommand: null })
  })

  it('startOutputLog/stopOutputLog: PipePaneProcessor byte-identical argv', async () => {
    const { exec, calls } = recorder()
    const b = new TmuxBackend({ ...PIPEPANE, exec })
    await b.startOutputLog({ session: 'ist-demo' }, '/tmp/ist-pipe-raw-ist-demo')
    await b.stopOutputLog({ session: 'ist-demo' })
    expect(calls).toEqual([
      legacyArgv(`tmux pipe-pane -t ist-demo 'cat >> /tmp/ist-pipe-raw-ist-demo'`),
      legacyArgv(`tmux pipe-pane -t ist-demo ''`),
    ])
  })

  it('startOutputLog: non-plain path is single-quoted for the pipe shell', async () => {
    const { exec, calls } = recorder()
    await new TmuxBackend({ ...PIPEPANE, exec }).startOutputLog({ session: 's' }, "/tmp/a b/it's $x.raw")
    expect(calls[0][4]).toBe(`cat >> '/tmp/a b/it'\\''s $x.raw'`)
  })

  it("'rendered' output log and watch{mode:'raw'} → Unsupported; feature flags agree", async () => {
    const { exec, calls } = recorder()
    const b = new TmuxBackend({ exec })
    await expect(b.startOutputLog({ session: 's' }, '/tmp/x', { format: 'rendered' })).rejects.toBeInstanceOf(TerminalFeatureUnsupportedError)
    expect(() => b.watch({ session: 's' }, () => {}, { mode: 'raw' })).toThrow(TerminalFeatureUnsupportedError)
    expect(calls).toEqual([])
    expect(b.supportsFeature('watch-raw')).toBe(false)
    for (const f of ['session-info', 'capture-join', 'output-log'] as const) expect(b.supportsFeature(f)).toBe(true)
  })
})

describe.skipIf(!hasTmux)('REAL tmux', () => {
  const S = `ist--tbobs-${process.pid}`
  const dir = mkdtempSync(join(tmpdir(), 'ist-obs-'))
  afterAll(() => {
    rawKill(S)
    rmSync(dir, { recursive: true, force: true })
  })

  it('getSessionInfo / joinWrapped / output log / watch screen against a live pane', async () => {
    const { exec } = spy()
    const b = new TmuxBackend({ ...MESSENGER, exec })
    const before = Date.now()
    await b.createSession(S, { command: 'cat' })
    await sleep(300)

    // getSessionInfo — real values
    const info = await b.getSessionInfo({ session: S })
    expect(info!.name).toBe(S)
    expect(info!.currentCommand).toBe('cat')
    expect(info!.pid).toBeGreaterThan(0)
    expect(Date.parse(info!.createdAt!)).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 - 1000)
    expect(await b.getSessionInfo({ session: `${S}-nope` })).toBeNull()

    // output log (raw pipe-pane) — path with a space exercises the quoting
    const log = join(dir, 'pane out.raw')
    await b.startOutputLog({ session: S }, log)
    await sleep(100)
    const width = (await b.getPaneSize({ session: S }))!.width // default-size varies per tmux config
    const long = 'J'.repeat(width - 10) + 'K'.repeat(40) // > pane width → soft-wraps in the pane
    await b.sendKeys({ session: S }, long, { literal: true, enter: true })
    await sleep(400)
    await b.stopOutputLog({ session: S })
    await sleep(100)
    await b.sendKeys({ session: S }, 'AFTERSTOP', { literal: true, enter: true })
    await sleep(300)
    expect(existsSync(log)).toBe(true)
    const raw = readFileSync(log, 'utf8')
    expect(raw).toContain('KKKK')
    expect(raw).not.toContain('AFTERSTOP')

    // capture -J: joined only on request
    expect((await b.capture({ session: S })).content).not.toContain(long)
    expect((await b.capture({ session: S }, { joinWrapped: true })).content).toContain(long)

    // watch mode 'screen' (explicit) — full screen on change
    const seen: string[] = []
    const h = b.watch({ session: S }, (c) => seen.push(c), { mode: 'screen', intervalMs: 50 })
    await sleep(150)
    await b.sendKeys({ session: S }, 'WATCHSCREEN', { literal: true, enter: true })
    const t0 = Date.now()
    while (!seen.some((c) => c.includes('WATCHSCREEN')) && Date.now() - t0 < 15000) await sleep(50)
    h.stop()
    expect(seen.some((c) => c.includes('WATCHSCREEN') && c.includes('AFTERSTOP'))).toBe(true)
  })
})
