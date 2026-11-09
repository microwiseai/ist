/**
 * Task 7 (msg-mgr · smon-mgr · sesh-mgr): error semantics + timeouts. All opt-in; defaults unchanged.
 *   G2 capture {throwOnError}  — reject (typed) instead of '' on failure
 *   G1 listSessions {throwOnError} — only "no server running" → [], else typed error
 *   G3 timeoutMs (backend-wide + per call) — SIGKILL + TerminalTimeoutError; argv unchanged
 */
import { describe, it, expect } from 'vitest'
import { execSync } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { TmuxBackend } from './TmuxBackend.js'
import { ConPtyBackend } from '../conpty/ConPtyBackend.js'
import { defaultExecutor, type CommandExecutor, type ExecOptions } from '../exec.js'
import { TerminalCommandError, TerminalSessionNotFoundError, TerminalTimeoutError } from '../interface.js'

let hasTmux = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmux = true
} catch {
  hasTmux = false
}

/** Executor failing like execFile does (stderr + exit code), recording argv + options. */
function failing(stderr: string, code: number | string = 1) {
  const calls: Array<{ argv: string[]; opts?: ExecOptions }> = []
  const exec: CommandExecutor = {
    async runArgv(f, a, o) {
      calls.push({ argv: [f, ...a], opts: o })
      throw Object.assign(new Error(`Command failed: ${f} ${a.join(' ')}\n${stderr}`), { stderr, code })
    },
  }
  return { exec, calls }
}
function hanging() {
  const calls: Array<{ argv: string[]; opts?: ExecOptions }> = []
  const exec: CommandExecutor = {
    runArgv(f, a, o) {
      calls.push({ argv: [f, ...a], opts: o })
      return new Promise(() => {}) // never settles (executor ignores timeoutMs)
    },
  }
  return { exec, calls }
}

describe('G2 capture throwOnError', () => {
  it("default: any failure → content '' (unchanged)", async () => {
    const { exec } = failing("can't find session: gone")
    const cap = await new TmuxBackend({ exec }).capture({ session: 'gone', window: 0, pane: 0 })
    expect(cap.content).toBe('')
  })

  it("throwOnError: can't find session/pane → TerminalSessionNotFoundError; argv unchanged", async () => {
    for (const msg of ["can't find session: ist--gone", "can't find pane: 0"]) {
      const { exec, calls } = failing(msg)
      const err = await new TmuxBackend({ exec })
        .capture({ session: 'gone', window: 0, pane: 0 }, { lines: 50, throwOnError: true })
        .catch((e) => e)
      expect(err).toBeInstanceOf(TerminalSessionNotFoundError)
      expect(err.session).toBe('gone')
      expect(err.stderr).toBe(msg)
      expect(err.command).toEqual(['tmux', 'capture-pane', '-t', '=ist--gone:0.0', '-p', '-S', '-50'])
      expect(calls[0].argv).toEqual(err.command) // golden argv unaffected by the flag
    }
  })

  it('throwOnError: other failures → TerminalCommandError (with stderr / code)', async () => {
    const { exec } = failing('server exited unexpectedly', 1)
    const err = await new TmuxBackend({ exec }).capture({ session: 'x' }, { throwOnError: true }).catch((e) => e)
    expect(err).toBeInstanceOf(TerminalCommandError)
    expect(err).not.toBeInstanceOf(TerminalSessionNotFoundError)
    expect(err.code).toBe(1)
    expect(err.message).toContain('server exited unexpectedly')
  })

  it('throwOnError: an unconvertible (shell-syntax) name rejects typed instead of returning ""', async () => {
    const { exec, calls } = failing('unused')
    const b = new TmuxBackend({ exec, prefix: '', quoteTarget: false })
    expect((await b.capture({ session: 'a;b' })).content).toBe('')
    await expect(b.capture({ session: 'a;b' }, { throwOnError: true })).rejects.toBeInstanceOf(TerminalCommandError)
    expect(calls).toEqual([])
  })
})

describe('G1 listSessions throwOnError', () => {
  it('default: every failure → [] (unchanged)', async () => {
    for (const stderr of ['no server running on /tmp/tmux-1000/default', 'permission denied', '']) {
      expect(await new TmuxBackend({ exec: failing(stderr).exec }).listSessions()).toEqual([])
    }
  })

  it('throwOnError: "no server" / stale socket → [], anything else → TerminalCommandError', async () => {
    const noServer = [
      'no server running on /tmp/tmux-1000/default',
      'error connecting to /tmp/tmux-1000/default (No such file or directory)',
      'error connecting to /tmp/tmux-1000/default (Connection refused)',
    ]
    for (const s of noServer) {
      expect(await new TmuxBackend({ exec: failing(s).exec }).listSessions({ throwOnError: true })).toEqual([])
    }
    const denied = await new TmuxBackend({ exec: failing('error connecting to /tmp/x (Permission denied)').exec })
      .listSessions({ throwOnError: true })
      .catch((e) => e)
    expect(denied).toBeInstanceOf(TerminalCommandError)
    const enoent = await new TmuxBackend({ exec: failing('', 'ENOENT').exec }).listSessions({ throwOnError: true }).catch((e) => e)
    expect(enoent).toBeInstanceOf(TerminalCommandError)
    expect(enoent.code).toBe('ENOENT') // tmux binary missing is an error, not "no sessions"
  })
})

describe('G3 timeoutMs', () => {
  it('no timeout configured → executor options unchanged (no timeoutMs key)', async () => {
    const calls: Array<ExecOptions | undefined> = []
    const exec: CommandExecutor = {
      async runArgv(_f, _a, o) {
        calls.push(o)
        return { stdout: '', stderr: '' }
      },
    }
    const b = new TmuxBackend({ exec })
    await b.capture({ session: 'x' })
    await b.hasSession({ session: 'x' })
    expect(calls).toEqual([{ maxBuffer: 1024 * 1024 }, undefined])
  })

  it('backend-wide timeoutMs is passed to the executor; per-call overrides it', async () => {
    const calls: Array<ExecOptions | undefined> = []
    const exec: CommandExecutor = {
      async runArgv(_f, _a, o) {
        calls.push(o)
        return { stdout: '', stderr: '' }
      },
    }
    const b = new TmuxBackend({ exec, timeoutMs: 3000 })
    await b.hasSession({ session: 'x' })
    await b.capture({ session: 'x' }, { timeoutMs: 5000 })
    await b.listSessions({ timeoutMs: 4000 })
    expect(calls).toEqual([{ timeoutMs: 3000 }, { maxBuffer: 1024 * 1024, timeoutMs: 5000 }, { timeoutMs: 4000 }])
  })

  it('guard deadline: an executor that never settles still fails with TerminalTimeoutError', async () => {
    const { exec } = hanging()
    const b = new TmuxBackend({ exec, timeoutMs: 100 })
    const t0 = Date.now()
    const err = await b.capture({ session: 'x' }, { throwOnError: true }).catch((e) => e)
    expect(err).toBeInstanceOf(TerminalTimeoutError)
    expect(err.timeoutMs).toBe(100)
    expect(Date.now() - t0).toBeLessThan(2000)
    // follows each method's error policy: capture default → '', hasSession → false, list → []
    expect((await b.capture({ session: 'x' })).content).toBe('')
    expect(await b.hasSession({ session: 'x' })).toBe(false)
    expect(await b.listSessions()).toEqual([])
    await expect(b.listSessions({ throwOnError: true })).rejects.toBeInstanceOf(TerminalTimeoutError)
    await expect(b.sendKeys({ session: 'x' }, 'Enter', { asKeyName: true })).rejects.toBeInstanceOf(TerminalTimeoutError)
  })

  it('defaultExecutor really SIGKILLs a child that exceeds timeoutMs (marks timedOut)', async () => {
    const t0 = Date.now()
    const err = await defaultExecutor.runArgv('sleep', ['5'], { timeoutMs: 150 }).catch((e) => e)
    expect(err.timedOut).toBe(true)
    expect(err.signal).toBe('SIGKILL')
    expect(Date.now() - t0).toBeLessThan(2000)
  })

  it('backend over defaultExecutor: killed child → TerminalTimeoutError (no guard needed)', async () => {
    // Route "tmux" to a slow process via a thin executor that keeps the real kill semantics.
    const exec: CommandExecutor = {
      runArgv: (_f, _a, o) => defaultExecutor.runArgv('sleep', ['5'], o),
    }
    const t0 = Date.now()
    const err = await new TmuxBackend({ exec }).capture({ session: 'x' }, { timeoutMs: 150, throwOnError: true }).catch((e) => e)
    expect(err).toBeInstanceOf(TerminalTimeoutError)
    expect(err.command).toEqual(['tmux', 'capture-pane', '-t', '=ist--x:', '-p'])
    expect(Date.now() - t0).toBeLessThan(1500)
  })
})

describe.skipIf(!hasTmux)('REAL tmux', () => {
  it('capture throwOnError on a missing session → TerminalSessionNotFoundError (server up)', async () => {
    const b = new TmuxBackend({ prefix: '', quoteTarget: false, hasSessionRedirect: false })
    // Isolated per-worker server: start it with a holder session so tmux answers "can't find
    // session" (with NO server at all it says "no server running" → a different, typed error).
    await b.createSession('tberr-holder', { command: 'cat' })
    try {
      const err = await b.capture({ session: `no-such-${process.pid}` }, { throwOnError: true, timeoutMs: 5000 }).catch((e) => e)
      expect(err).toBeInstanceOf(TerminalSessionNotFoundError)
      expect((await b.capture({ session: `no-such-${process.pid}` })).content).toBe('') // default unchanged
    } finally {
      await b.killSession({ session: 'tberr-holder' })
    }
  })

  it('capture throwOnError with NO server → TerminalCommandError (not SessionNotFound)', async () => {
    const b = new TmuxBackend({ prefix: '' })
    const err = await b.capture({ session: 'nobody' }, { throwOnError: true, timeoutMs: 5000 }).catch((e) => e)
    expect(err).toBeInstanceOf(TerminalCommandError)
    expect(err).not.toBeInstanceOf(TerminalSessionNotFoundError)
  })

  it('listSessions throwOnError with no tmux server (isolated TMUX_TMPDIR) → []', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ist-nosrv-'))
    try {
      const exec: CommandExecutor = {
        // fresh EXISTING dir, no TMUX key (with $TMUX set tmux ignores TMUX_TMPDIR)
        runArgv: (f, a, o) => {
          const { TMUX: _t, ...env } = process.env
          return defaultExecutor.runArgv(f, a, { ...o, env: { ...env, TMUX_TMPDIR: dir } })
        },
      }
      expect(await new TmuxBackend({ exec }).listSessions({ throwOnError: true })).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('ConPtyBackend error semantics (fake supervisor module)', () => {
  // data: URL supervisor whose calls never settle, or fail with the supervisor's SessionNotFoundError.
  const HANG =
    'data:text/javascript,export class Supervisor { capture(){ return new Promise(()=>{}) } list(){ return new Promise(()=>{}) } shutdown(){} } export class PipeClient {}'
  const MISSING =
    'data:text/javascript,export class Supervisor { capture(n){ const e = new Error("session not found: " + n); e.name = "SessionNotFoundError"; throw e } list(){ throw new Error("boom") } shutdown(){} } export class PipeClient {}'

  it('capture: default rejects raw (unchanged); throwOnError → TerminalSessionNotFoundError', async () => {
    const b = new ConPtyBackend({ mode: 'direct', supervisorModule: MISSING })
    const raw = await b.capture({ session: 'gone' }).catch((e) => e)
    expect(raw.name).toBe('SessionNotFoundError')
    expect(raw).not.toBeInstanceOf(TerminalCommandError)
    const typed = await b.capture({ session: 'gone' }, { throwOnError: true }).catch((e) => e)
    expect(typed).toBeInstanceOf(TerminalSessionNotFoundError)
    expect(typed.session).toBe('ist--gone')
    const listErr = await b.listSessions({ throwOnError: true }).catch((e) => e)
    expect(listErr).toBeInstanceOf(TerminalCommandError)
  })

  it('timeoutMs bounds capture/list → TerminalTimeoutError', async () => {
    const b = new ConPtyBackend({ mode: 'direct', supervisorModule: HANG })
    await expect(b.capture({ session: 's' }, { timeoutMs: 80 })).rejects.toBeInstanceOf(TerminalTimeoutError)
    await expect(b.listSessions({ timeoutMs: 80 })).rejects.toBeInstanceOf(TerminalTimeoutError)
  })
})
