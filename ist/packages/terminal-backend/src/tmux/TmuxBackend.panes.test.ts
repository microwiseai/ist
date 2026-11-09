/**
 * Task 8 (tda/cli + smon-approval): listPanes / getSessionOfPane.
 * Golden argv (getSessionOfPane = legacy `display-message -p -t <pane> '#S'`; listPanes = README
 * exception: superset of tda's `list-panes -a -F '#{pane_pid} #S'`), error policy (task-7 rules),
 * REAL tmux (multi-pane session), and ConPTY (one pane per session).
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execSync } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { TmuxBackend } from './TmuxBackend.js'
import { ConPtyBackend } from '../conpty/ConPtyBackend.js'
import { defaultExecutor, type CommandExecutor, type ExecOptions } from '../exec.js'
import { TerminalCommandError, TerminalSessionNotFoundError, TerminalTimeoutError } from '../interface.js'
import { legacyArgv } from './legacyArgv.testutil.js'

let hasTmux = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmux = true
} catch {
  hasTmux = false
}
const FMT = '#{pane_id}\t#{pane_pid}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_active}'

function ok(stdout: string) {
  const calls: Array<{ argv: string[]; opts?: ExecOptions }> = []
  const exec: CommandExecutor = {
    async runArgv(f, a, o) {
      calls.push({ argv: [f, ...a], opts: o })
      return { stdout, stderr: '' }
    },
  }
  return { exec, calls }
}
function failing(stderr: string, code: number | string = 1) {
  const exec: CommandExecutor = {
    async runArgv() {
      throw Object.assign(new Error(stderr || 'failed'), { stderr, code })
    },
  }
  return exec
}

describe('listPanes / getSessionOfPane — golden argv + parsing (pure)', () => {
  it('listPanes() → list-panes -a -F <fmt>; parses TAB rows (names with spaces)', async () => {
    const { exec, calls } = ok('%3\t1201\tist--w 1\t0\t0\t1\n%4\t1202\tist--w 1\t0\t1\t0\n')
    const panes = await new TmuxBackend({ exec }).listPanes()
    expect(calls[0].argv).toEqual(['tmux', 'list-panes', '-a', '-F', FMT])
    expect(panes).toEqual([
      { paneId: '%3', panePid: 1201, sessionName: 'ist--w 1', windowIndex: 0, paneIndex: 0, active: true },
      { paneId: '%4', panePid: 1202, sessionName: 'ist--w 1', windowIndex: 0, paneIndex: 1, active: false },
    ])
  })

  it('listPanes(t) → list-panes -s -t <session target> -F <fmt> (per convention)', async () => {
    const def = ok('')
    await new TmuxBackend({ exec: def.exec }).listPanes({ session: 'w1' })
    expect(def.calls[0].argv).toEqual(legacyArgv(`tmux list-panes -s -t "=ist--w1" -F '${FMT}'`))
    const msg = ok('')
    await new TmuxBackend({ exec: msg.exec, prefix: '', quoteTarget: false }).listPanes({ session: 'ist--w1' })
    expect(msg.calls[0].argv).toEqual(['tmux', 'list-panes', '-s', '-t', '=ist--w1', '-F', FMT])
  })

  it("getSessionOfPane → legacy `display-message -p -t <pane> '#S'`; empty output → null", async () => {
    const hit = ok('ist--w1\n')
    expect(await new TmuxBackend({ exec: hit.exec }).getSessionOfPane('%3')).toBe('ist--w1')
    expect(hit.calls[0].argv).toEqual(legacyArgv(`tmux display-message -p -t %3 '#S'`))
    const miss = ok('\n') // tmux prints an empty line (exit 0) for an unknown pane id
    expect(await new TmuxBackend({ exec: miss.exec }).getSessionOfPane('%999')).toBeNull()
  })

  it('timeoutMs reaches the executor; none → options unchanged', async () => {
    const a = ok('')
    const b = new TmuxBackend({ exec: a.exec })
    await b.listPanes()
    await b.listPanes(undefined, { timeoutMs: 3000 })
    await b.getSessionOfPane('%1', { timeoutMs: 4000 })
    expect(a.calls.map((c) => c.opts)).toEqual([undefined, { timeoutMs: 3000 }, { timeoutMs: 4000 }])
  })
})

describe('error policy (task-7 rules)', () => {
  const NO_SERVER = 'no server running on /tmp/tmux-1000/default'

  it('default: any failure → [] / null', async () => {
    for (const s of [NO_SERVER, "can't find session: x", 'permission denied']) {
      const b = new TmuxBackend({ exec: failing(s) })
      expect(await b.listPanes()).toEqual([])
      expect(await b.listPanes({ session: 'x' })).toEqual([])
      expect(await b.getSessionOfPane('%1')).toBeNull()
    }
  })

  it('throwOnError: no server → [] / null; missing session → SessionNotFound; else typed', async () => {
    const noSrv = new TmuxBackend({ exec: failing(NO_SERVER) })
    expect(await noSrv.listPanes(undefined, { throwOnError: true })).toEqual([])
    expect(await noSrv.getSessionOfPane('%1', { throwOnError: true })).toBeNull()

    const missing = new TmuxBackend({ exec: failing("can't find session: ist--x") })
    const err = await missing.listPanes({ session: 'x' }, { throwOnError: true }).catch((e) => e)
    expect(err).toBeInstanceOf(TerminalSessionNotFoundError)
    expect(err.session).toBe('x')
    expect(await missing.getSessionOfPane('%1', { throwOnError: true })).toBeNull() // pane gone = null

    const denied = new TmuxBackend({ exec: failing('permission denied') })
    await expect(denied.listPanes(undefined, { throwOnError: true })).rejects.toBeInstanceOf(TerminalCommandError)
    await expect(denied.getSessionOfPane('%1', { throwOnError: true })).rejects.toBeInstanceOf(TerminalCommandError)
  })

  it('timeout: guard deadline → TerminalTimeoutError with throwOnError, [] / null without', async () => {
    const hang: CommandExecutor = { runArgv: () => new Promise(() => {}) }
    const b = new TmuxBackend({ exec: hang, timeoutMs: 80 })
    expect(await b.listPanes()).toEqual([])
    await expect(b.listPanes(undefined, { throwOnError: true })).rejects.toBeInstanceOf(TerminalTimeoutError)
    expect(await b.getSessionOfPane('%1')).toBeNull()
  })

  it('feature flag list-panes: tmux + conpty true', () => {
    expect(new TmuxBackend().supportsFeature('list-panes')).toBe(true)
    expect(new ConPtyBackend({ mode: 'direct' }).supportsFeature('list-panes')).toBe(true)
  })
})

describe.skipIf(!hasTmux)('REAL tmux', () => {
  const S = `ist--tbpanes-${process.pid}`
  afterAll(() => {
    try {
      execSync(`tmux kill-session -t "=${S}" 2>/dev/null`, { stdio: 'ignore' })
    } catch {
      /* gone */
    }
  })

  it('multi-pane session: listPanes(t) = 2 (smon multi-pane check), -a includes them, pane → session', async () => {
    const b = new TmuxBackend({ prefix: '', quoteTarget: false, hasSessionRedirect: false })
    await b.createSession(S, { command: 'cat' })
    execSync(`tmux split-window -d -t "=${S}:" cat`) // test-side setup only
    const mine = await b.listPanes({ session: S }, { throwOnError: true, timeoutMs: 5000 })
    expect(mine).toHaveLength(2)
    expect(mine.every((p) => p.sessionName === S && p.panePid > 0 && /^%\d+$/.test(p.paneId))).toBe(true)
    expect(mine.filter((p) => p.active)).toHaveLength(1)
    const all = await b.listPanes()
    for (const p of mine) expect(all).toContainEqual(p)
    expect(await b.getSessionOfPane(mine[1].paneId)).toBe(S)
    expect(await b.getSessionOfPane('%999999')).toBeNull()
    expect(await b.listPanes({ session: `${S}-nope` })).toEqual([])
    await expect(b.listPanes({ session: `${S}-nope` }, { throwOnError: true })).rejects.toBeInstanceOf(TerminalSessionNotFoundError)
  })

  it('no tmux server (isolated TMUX_TMPDIR) → [] / null even with throwOnError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ist-nosrv-p-'))
    try {
      const exec: CommandExecutor = {
        // fresh EXISTING dir, no TMUX key (with $TMUX set tmux ignores TMUX_TMPDIR)
        runArgv: (f, a, o) => {
          const { TMUX: _t, ...env } = process.env
          return defaultExecutor.runArgv(f, a, { ...o, env: { ...env, TMUX_TMPDIR: dir } })
        },
      }
      const b = new TmuxBackend({ exec })
      expect(await b.listPanes(undefined, { throwOnError: true })).toEqual([])
      expect(await b.getSessionOfPane('%1', { throwOnError: true })).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('ConPtyBackend listPanes / getSessionOfPane (direct mode, real pty)', () => {
  const NORC = ['--norc', '--noprofile']

  it('one pane per session, synthetic ids round-trip; missing → [] / null / typed', async () => {
    const b = new ConPtyBackend({ mode: 'direct' })
    try {
      const a = await b.createSession('pa', { command: 'bash', args: NORC })
      await b.createSession('pb', { command: 'bash', args: NORC })
      const all = await b.listPanes!()
      expect(all).toContainEqual({ paneId: 'conpty:ist--pa', panePid: a.pid, sessionName: 'ist--pa', windowIndex: 0, paneIndex: 0, active: true })
      expect(all.map((p) => p.sessionName).sort()).toEqual(['ist--pa', 'ist--pb'])
      expect(await b.listPanes!({ session: 'pa' })).toHaveLength(1)
      expect(await b.getSessionOfPane!('conpty:ist--pb')).toBe('ist--pb')
      expect(await b.getSessionOfPane!('conpty:ist--gone')).toBeNull()
      expect(await b.getSessionOfPane!('%3')).toBeNull() // a tmux id is never ours
      expect(await b.listPanes!({ session: 'gone' })).toEqual([])
      await expect(b.listPanes!({ session: 'gone' }, { throwOnError: true })).rejects.toBeInstanceOf(TerminalSessionNotFoundError)
    } finally {
      await b.dispose()
    }
  })

  it('daemon unreachable = "no server" → [] / null even with throwOnError', async () => {
    const pipe = join(tmpdir(), `ist-nodaemon-${process.pid}.sock`)
    const b = new ConPtyBackend({ mode: 'daemon', pipePath: pipe, autoStartDaemon: false })
    expect(await b.listPanes!(undefined, { throwOnError: true })).toEqual([])
    expect(await b.getSessionOfPane!('conpty:x', { throwOnError: true })).toBeNull()
  })
})
