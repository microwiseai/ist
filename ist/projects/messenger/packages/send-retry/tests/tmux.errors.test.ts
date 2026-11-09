/**
 * Gate 5 (tmux-dip campaign README, "오류 동작이 같아야 한다"): hasSession / capturePane / paneInfo
 * must give the SAME result class as send-retry 0.4.1 (reject vs a value — false / '' / nulls)
 * when the session is missing, the tmux server is not running, the tmux command fails, or tmux
 * times out.
 *
 * Oracle: the 0.4.1 functions (059d36d src/tmux.ts) are reproduced below over the SAME executor,
 * keeping their exact try/catch shape — 0.4.1 ran `exec(string)`, whose failure modes are the
 * same rejections. The real-tmux block additionally runs the verbatim 0.4.1 exec strings.
 *
 * Backend ≥0.4.0-beta.4: capture runs with {throwOnError} (QA M1 fixed: a failure on a LIVE
 * session rejects again) and every tmux call has TMUX_CALL_TIMEOUT_MS (QA M4 fixed: 0.4.1 could
 * hang forever; a timeout now lands in the same class as any other tmux error of 0.4.1).
 * Only difference left: capture's reject MESSAGE is the backend's typed error (stderr kept on
 * `.stderr`), not exec's "Command failed: …" text. No consumer matches on it.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { exec as execCb } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as tmux from '../src/tmux.js'
import {
  defaultExecutor, TerminalCommandError, TerminalSessionNotFoundError, TerminalTimeoutError,
} from '@ist/terminal-backend'

type Run = (file: string, args: string[], opts?: unknown) => Promise<{ stdout: string; stderr: string }>

function execErr(msg: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`Command failed: tmux\n${msg}`), { code: 1, stderr: msg, ...extra })
}

/** Failure modes, as the executor (execFile / 0.4.1 exec) reports them. */
const FAIL = {
  'no session': () => execErr("can't find session: w"),
  'no tmux server': () => execErr('no server running on /tmp/tmux-1000/default'),
  // the command itself fails while the session is alive (bad pane, stdout > maxBuffer, …)
  'command fails': () => Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
  // execFile timeout / killed child (neither 0.4.1 nor the backend sets one today — M4)
  timeout: () => execErr('', { killed: true, signal: 'SIGTERM', code: null }),
} as const
type Mode = keyof typeof FAIL

/** Session state behind each mode: has-session fails too unless the session is alive. */
function failing(mode: Mode): Run {
  return async (_f, args) => {
    if (args[0] === 'has-session' && (mode === 'command fails' || mode === 'timeout')) return { stdout: '', stderr: '' }
    throw FAIL[mode]()
  }
}

// ---- 0.4.1 semantics over the same executor (shape copied from 059d36d) ----
const legacy = {
  async hasSession(run: Run): Promise<boolean> {
    try { await run('tmux', ['has-session', '-t', '=w']); return true } catch { return false }
  },
  async capturePane(run: Run): Promise<string> {
    const { stdout } = await run('tmux', ['capture-pane', '-t', '=w:', '-p'])
    return stdout
  },
  async paneInfo(run: Run) {
    try {
      const { stdout } = await run('tmux', ['display-message', '-p', '-t', '=w:', '#{session_created}\t#{pane_current_command}'])
      const [created, cmd] = stdout.trim().split('\t')
      const n = Number(created)
      return { sessionCreatedMs: Number.isFinite(n) && n > 0 ? n * 1000 : null, paneCommand: cmd || null }
    } catch {
      return { sessionCreatedMs: null, paneCommand: null }
    }
  },
}

/** result class: 'reject' or the resolved value */
async function settle<T>(p: Promise<T>): Promise<{ reject: true } | { value: T }> {
  try { return { value: await p } } catch { return { reject: true } }
}

const MODES = Object.keys(FAIL) as Mode[]
afterAll(() => { tmux.__setTmuxExecutorForTests(undefined); tmux.__setBackendLoaderForTests(undefined) })

describe('gate 5: error semantics equal to 0.4.1 (injected executor)', () => {
  let run: ReturnType<typeof vi.fn>
  const use = (mode: Mode) => {
    run = vi.fn(failing(mode))
    tmux.__setTmuxExecutorForTests({ runArgv: run as never })
  }

  describe.each(MODES)('%s', (mode) => {
    it('hasSession → false, same as 0.4.1', async () => {
      use(mode)
      const now = await settle(tmux.hasSession('w'))
      expect(now).toEqual(await settle(legacy.hasSession(failing(mode))))
      expect(now).toEqual({ value: mode === 'command fails' || mode === 'timeout' ? true : false })
    })

    it('paneInfo → nulls, same as 0.4.1', async () => {
      use(mode)
      const now = await settle(tmux.paneInfo('w'))
      expect(now).toEqual(await settle(legacy.paneInfo(failing(mode))))
      expect(now).toEqual({ value: { sessionCreatedMs: null, paneCommand: null } })
    })

    it('capturePane → rejects (typed), same as 0.4.1 — incl. a failure while the session is alive (M1)', async () => {
      use(mode)
      const now = await settle(tmux.capturePane('w'))
      expect(now).toEqual(await settle(legacy.capturePane(failing(mode))))
      expect(now).toEqual({ reject: true })
      const err = await tmux.capturePane('w').catch(e => e)
      expect(err).toBeInstanceOf(TerminalCommandError)
      if (mode === 'no session') expect(err).toBeInstanceOf(TerminalSessionNotFoundError)
      // only the capture argv: no has-session re-check any more
      expect(run.mock.calls.every(([, a]) => (a as string[])[0] === 'capture-pane')).toBe(true)
    })
  })

  it(`hung tmux (M4): each call ends after TMUX_CALL_TIMEOUT_MS — hasSession false / capturePane reject / paneInfo nulls`, async () => {
    // 0.4.1 had no limit (hung forever); the backend's guard deadline fires at timeoutMs + 250ms.
    // Each result is the 0.4.1 class for a failed tmux call.
    const hang = vi.fn((): Promise<never> => new Promise(() => {}))
    tmux.__setTmuxExecutorForTests({ runArgv: hang as never })
    // the backend hands the limit to the executor as well (defaultExecutor: execFile timeout + SIGKILL)
    const t0 = Date.now()
    const [h, c, p] = await Promise.all([
      tmux.hasSession('w'), tmux.capturePane('w').catch(e => e), tmux.paneInfo('w'),
    ])
    const ms = Date.now() - t0
    expect(h).toBe(false)
    expect(c).toBeInstanceOf(TerminalTimeoutError)
    expect(p).toEqual({ sessionCreatedMs: null, paneCommand: null })
    expect(ms).toBeGreaterThanOrEqual(tmux.TMUX_CALL_TIMEOUT_MS)
    expect(ms).toBeLessThan(tmux.TMUX_CALL_TIMEOUT_MS + 1500)
    expect(hang.mock.calls.every(c => (c[2] as { timeoutMs?: number })?.timeoutMs === tmux.TMUX_CALL_TIMEOUT_MS)).toBe(true)
    // sendEnter etc. reject on timeout (0.4.1: any exec error rejected)
    await expect(tmux.sendEnter('w')).rejects.toBeInstanceOf(TerminalTimeoutError)
  }, 30000) // two sequential timeouts of TMUX_CALL_TIMEOUT_MS (5s) each
})

describe('gate 5: real tmux, no session / no server (0.4.1 exec strings as oracle)', () => {
  const execP = promisify(execCb)
  let dir: string
  let env: NodeJS.ProcessEnv

  beforeEach(() => {
    // an empty socket dir → "no server running"; TMUX unset so tmux doesn't use the caller's socket
    dir = mkdtempSync(join(tmpdir(), 'sr-gate5-'))
    env = { ...process.env, TMUX_TMPDIR: dir }
    delete env.TMUX
    tmux.__setTmuxExecutorForTests({
      runArgv: (f, a, o) => defaultExecutor.runArgv(f, a, { ...o, env }),
    })
    return () => rmSync(dir, { recursive: true, force: true })
  })

  // verbatim 0.4.1 commands
  const old = {
    hasSession: async (s: string) => { try { await execP(`tmux has-session -t =${s}`, { env }); return true } catch { return false } },
    capturePane: async (s: string) => (await execP(`tmux capture-pane -t =${s}: -p -e -S -300`, { env })).stdout,
    paneInfo: async (s: string) => {
      try {
        const { stdout } = await execP(`tmux display-message -p -t =${s}: '#{session_created}\t#{pane_current_command}'`, { env })
        const [c, cmd] = stdout.trim().split('\t')
        const n = Number(c)
        return { sessionCreatedMs: Number.isFinite(n) && n > 0 ? n * 1000 : null, paneCommand: cmd || null }
      } catch { return { sessionCreatedMs: null, paneCommand: null } }
    },
  }

  async function compare(s: string) {
    expect(await settle(tmux.hasSession(s))).toEqual(await settle(old.hasSession(s)))
    expect(await settle(tmux.capturePane(s, 300, true))).toEqual(await settle(old.capturePane(s)))
    expect(await settle(tmux.paneInfo(s))).toEqual(await settle(old.paneInfo(s)))
  }

  it('no tmux server: false / reject / nulls — same as 0.4.1', async () => {
    await compare('sr-gate5-none')
    expect(await tmux.hasSession('sr-gate5-none')).toBe(false)
    await expect(tmux.capturePane('sr-gate5-none')).rejects.toThrow()
  }, 20000)

  it('server running, session missing: false / reject / nulls — same as 0.4.1', async () => {
    await execP('tmux new-session -d -s sr-gate5-other sleep 30', { env })
    try {
      await compare('sr-gate5-none')
      expect(await tmux.hasSession('sr-gate5-other')).toBe(true)
    } finally {
      await execP('tmux kill-server', { env }).catch(() => {})
    }
  }, 20000)
})

describe('L1: a failed backend import() is not cached', () => {
  it('first import fails → that call rejects; the next call loads again and works', async () => {
    const real = await import('@ist/terminal-backend')
    const loader = vi.fn()
      .mockRejectedValueOnce(new Error('Cannot find module @ist/terminal-backend'))
      .mockResolvedValue(real)
    tmux.__setBackendLoaderForTests(loader)
    const run = vi.fn(async () => ({ stdout: '', stderr: '' }))
    tmux.__setTmuxExecutorForTests({ runArgv: run })
    await expect(tmux.hasSession('w')).rejects.toThrow('Cannot find module')
    expect(await tmux.hasSession('w')).toBe(true)
    expect(await tmux.hasSession('w')).toBe(true)
    expect(loader).toHaveBeenCalledTimes(2) // the success is cached
  })
})

describe('gate 5 (N5): pasteText / pasteTextBracketed / sendEscape / sendEnter reject in every mode, same as 0.4.1', () => {
  // 0.4.1 ran each of these as a bare `await execAsync(...)` with no try/catch → any tmux error rejected.
  const legacyReject = async (run: Run, args: string[]) => { await run('tmux', args) }
  const SENDERS: Array<[string, () => Promise<void>, string[]]> = [
    ['pasteText', () => tmux.pasteText('w', 'hi'), ['load-buffer']],
    ['pasteTextBracketed', () => tmux.pasteTextBracketed('w', 'hi'), ['load-buffer']],
    ['sendEnter', () => tmux.sendEnter('w'), ['send-keys', '-t', '=w:', 'Enter']],
    ['sendEscape', () => tmux.sendEscape('w'), ['send-keys', '-t', '=w:', 'Escape']],
  ]

  describe.each(MODES)('%s', (mode) => {
    it.each(SENDERS)('%s → rejects with the executor error (stderr on line 1)', async (_n, call, legacyArgs) => {
      const run = vi.fn(failing(mode))
      tmux.__setTmuxExecutorForTests({ runArgv: run as never })
      const now = await settle(call())
      expect(now).toEqual(await settle(legacyReject(failing(mode), legacyArgs)))
      expect(now).toEqual({ reject: true })
      // the executor's own error object (same class as 0.4.1's exec reject); since QA C its message
      // leads with tmux's stderr on line 1 — stderr/code kept as they were
      const raw = FAIL[mode]() as Error & { stderr?: string; code?: unknown }
      const err = await call().catch(e => e)
      expect(err).toBeInstanceOf(Error)
      expect(err.constructor).toBe(raw.constructor)
      expect(err.stderr).toBe(raw.stderr)
      expect(err.code).toEqual(raw.code)
      if (raw.stderr) expect(err.message.split('\n')[0]).toContain(raw.stderr)
      else expect(err.message).toBe(raw.message)
    })
  })

  it('hung tmux: each rejects with TerminalTimeoutError after TMUX_CALL_TIMEOUT_MS', async () => {
    tmux.__setTmuxExecutorForTests({ runArgv: (() => new Promise(() => {})) as never })
    const t0 = Date.now()
    const errs = await Promise.all(SENDERS.map(([, call]) => call().catch(e => e)))
    const ms = Date.now() - t0
    for (const e of errs) expect(e).toBeInstanceOf(TerminalTimeoutError)
    expect(ms).toBeGreaterThanOrEqual(tmux.TMUX_CALL_TIMEOUT_MS)
    expect(ms).toBeLessThan(tmux.TMUX_CALL_TIMEOUT_MS + 1500)
  }, 15000)
})

describe('N2: a has-session timeout is not reported as "session does not exist"', () => {
  const hang = () => tmux.__setTmuxExecutorForTests({ runArgv: (() => new Promise(() => {})) as never })
  const missing = () => tmux.__setTmuxExecutorForTests({ runArgv: failing('no session') as never })

  it('checkSession: exists / missing / timeout (hasSession stays false for both — gate 5)', async () => {
    tmux.__setTmuxExecutorForTests({ runArgv: (async () => ({ stdout: '', stderr: '' })) as never })
    expect(await tmux.checkSession('w')).toBe('exists')
    missing()
    expect(await tmux.checkSession('w')).toBe('missing')
    expect(await tmux.hasSession('w')).toBe(false)
    hang()
    expect(await tmux.checkSession('w')).toBe('timeout')
  }, 15000)

  it('sendWithRetry / sendText / sendEnterWithVerify / submitIfBox: timeout → reason tmux-timeout + "timed out" message', async () => {
    const { sendWithRetry, sendText, sendEnterWithVerify, submitIfBox } = await import('../src/index.js')
    hang()
    const [a, b, c, d] = await Promise.all([
      sendWithRetry('w', 'hi'), sendText('w', 'hi'), sendEnterWithVerify('w'), submitIfBox('w', 'hi'),
    ])
    expect(a).toMatchObject({ success: false, attempts: 0, delivered: false, outcome: 'unknown', method: 'none', reason: 'tmux-timeout' })
    expect(a.error).toMatch(/timed out after 5000ms \(the session may exist\)/)
    expect(b).toEqual({ success: false, error: tmux.sessionCheckError('w', 'timeout') })
    expect(c).toMatchObject({ success: false, reason: 'tmux-timeout' })
    expect(c.error).toContain('timed out')
    expect(d).toMatchObject({ outcome: 'unobservable', enterPressed: false, reason: 'tmux-timeout' })

    missing()
    const [a2, b2, c2, d2] = await Promise.all([
      sendWithRetry('w', 'hi'), sendText('w', 'hi'), sendEnterWithVerify('w'), submitIfBox('w', 'hi'),
    ])
    // missing session: the ≤0.5.0 message verbatim, no reason
    expect(a2.error).toBe('Session "w" does not exist')
    expect(a2.reason).toBeUndefined()
    expect(b2).toEqual({ success: false, error: 'Session "w" does not exist' })
    expect(c2.error).toBe('Session "w" does not exist')
    expect(d2.reason).toBe('no-session')
  }, 15000)
})

describe('QA C: a failed tmux call keeps its stderr in the first line of the message', () => {
  /** what @ist/messenger-events reasonOf keeps: first line, ≤200 chars (with "error:<code> ") */
  const reasonOf = (e: { code?: unknown; message: string }) =>
    ('error:' + (e.code != null && e.code !== '' ? `${e.code} ` : '') + e.message.split('\n')[0].trim()).slice(0, 200)

  it('annotateTmuxError: exec error → "tmux <sub> failed: <stderr> (<first line>)"; class/stderr/code kept', () => {
    const e = Object.assign(new Error('Command failed: tmux paste-buffer -b "ist-1993367-1793350475972-1" -d -p -t =ist--smon-mgr-dip-approval:\nno current client\n'),
      { code: 1, stderr: 'no current client\n', cmd: 'tmux paste-buffer -b "ist-1993367-1793350475972-1" -d -p -t =ist--smon-mgr-dip-approval:' })
    expect(tmux.annotateTmuxError(e, 'x')).toBe(e)
    expect(e.message).toBe('tmux paste-buffer failed: no current client (Command failed: tmux paste-buffer -b "ist-1993367-1793350475972-1" -d -p -t =ist--smon-mgr-dip-approval:)')
    expect(reasonOf(e)).toMatch(/^error:1 tmux paste-buffer failed: no current client/)
    expect(e.stderr).toBe('no current client\n')
    tmux.annotateTmuxError(e, 'x') // idempotent
    expect(e.message.match(/no current client/g)).toHaveLength(1)
  })

  it('multi-line / long stderr → one line, capped at TMUX_STDERR_MESSAGE_MAX; full text stays on .stderr', () => {
    const long = 'x'.repeat(2000)
    const e = Object.assign(new Error('Command failed: tmux send-keys\nline one\n\nline two ' + long), { stderr: 'line one\n\nline two ' + long })
    tmux.annotateTmuxError(e, 'send-keys')
    const first = e.message.split('\n')
    expect(first).toHaveLength(1)
    expect(e.message.startsWith('tmux send-keys failed: line one | line two xxx')).toBe(true)
    expect(e.message).toContain('…')
    expect(e.message.length).toBeLessThan(tmux.TMUX_STDERR_MESSAGE_MAX + 100)
    expect(e.stderr.length).toBeGreaterThan(2000)
  })

  it('no stderr (timeout, ENOENT, maxBuffer) / non-Error → unchanged', () => {
    const t = new TerminalTimeoutError('tmux', ['tmux', 'send-keys'], 2000)
    const m = t.message
    expect(tmux.annotateTmuxError(t, 'send-keys')).toBe(t)
    expect(t.message).toBe(m)
    expect(tmux.annotateTmuxError('boom')).toBe('boom')
  })

  it('typed capture error (TerminalCommandError) is annotated, class kept', async () => {
    tmux.__setTmuxExecutorForTests({ runArgv: failing('no tmux server') as never })
    const err = await tmux.capturePane('w').catch(e => e)
    expect(err).toBeInstanceOf(TerminalCommandError)
    expect(err.message).toMatch(/^tmux capture-pane failed: no server running on /)
  })

  describe('real tmux, private socket dir (TMUX_TMPDIR), paste-buffer to a missing session', () => {
    let dir: string
    let env: NodeJS.ProcessEnv
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'sr-qac-'))
      env = { ...process.env, TMUX_TMPDIR: dir }
      delete env.TMUX
      tmux.__setTmuxExecutorForTests({ runArgv: (f, a, o) => defaultExecutor.runArgv(f, a, { ...o, env }) })
      return () => rmSync(dir, { recursive: true, force: true })
    })

    it('load-buffer succeeds, paste-buffer fails → the event reason names paste-buffer and tmux\'s stderr', async () => {
      const execP = promisify(execCb)
      await execP('tmux new-session -d -s sr-qac-other sleep 30', { env })
      try {
        for (const send of [tmux.pasteText, tmux.pasteTextBracketed]) {
          const err = await send('sr-qac-none', 'hello').catch(e => e)
          expect(err).toBeInstanceOf(Error)
          expect(err.stderr).toMatch(/can't find session/)
          expect(reasonOf(err)).toMatch(/^error:1 tmux paste-buffer failed: can't find session: sr-qac-none/)
        }
      } finally {
        // only this test's private server (its own socket dir)
        await execP('tmux kill-server', { env }).catch(() => {})
      }
    }, 20000)
  })
})

describe('backend selection: pickBackend (win32 → ConPty, else tmux)', () => {
  it('Linux: pickBackend is called with the messenger/basic tmux options and picks tmux', async () => {
    const real = await import('@ist/terminal-backend')
    const pick = vi.fn(real.pickBackend)
    tmux.__setTmuxExecutorForTests(undefined)
    tmux.__setBackendLoaderForTests(async () => ({ ...real, pickBackend: pick }))
    const b = await tmux.__backendForTests()
    expect(process.platform).not.toBe('win32')
    expect(b.type).toBe('tmux')
    expect(b).toBeInstanceOf(real.TmuxBackend)
    expect(pick).toHaveBeenCalledTimes(1)
    expect(pick.mock.calls[0][0]).toEqual({
      tmux: { prefix: '', exactMatch: true, quoteTarget: false, hasSessionRedirect: false, timeoutMs: tmux.TMUX_CALL_TIMEOUT_MS },
      conpty: { prefix: 'ist--', autoStartDaemon: false },
    })
    // the same options on win32 would construct ConPty (not tmux) — pickBackend's own OS switch
    expect(real.pickBackend({ ...pick.mock.calls[0][0], platform: 'win32' }).type).toBe('conpty')
    tmux.__setBackendLoaderForTests(undefined)
  })

  it('an injected executor is forwarded to the tmux backend', async () => {
    const real = await import('@ist/terminal-backend')
    const pick = vi.fn(real.pickBackend)
    tmux.__setBackendLoaderForTests(async () => ({ ...real, pickBackend: pick }))
    const run = vi.fn(async () => ({ stdout: '', stderr: '' }))
    tmux.__setTmuxExecutorForTests({ runArgv: run })
    expect(await tmux.hasSession('w')).toBe(true)
    expect(pick.mock.calls[0][0]?.tmux?.exec).toEqual({ runArgv: run })
    expect(run).toHaveBeenCalledWith('tmux', ['has-session', '-t', '=w'], expect.anything())
    tmux.__setBackendLoaderForTests(undefined)
  })
})
