/**
 * Gate 5 (tmux-dip campaign README, "오류 동작이 같아야 한다"): every basic tmux function gives the
 * SAME result class as 0.4.1 (reject vs a value — false / [] / null) when the session is missing,
 * the tmux server is not running, tmux is not installed, the tmux command fails, or tmux times out.
 *
 * Oracle 1 (injected executor): the 0.4.1 functions (v0.4.1 src/tmux.ts) reproduced over the SAME
 * executor with their exact try/catch shape — 0.4.1 ran `exec(string)`, whose failure modes are the
 * same rejections. Oracle 2 (real tmux): the verbatim 0.4.1 exec strings, on a private server.
 *
 * Where 0.5.0 differs from 0.4.1 (intended, documented):
 *   - a hung tmux: 0.4.1 waited forever; now every call ends after TMUX_CALL_TIMEOUT_MS in the
 *     result class of a failed tmux call (false / [] / null / reject with TerminalTimeoutError);
 *   - capturePane's reject is the backend's typed error (TerminalSessionNotFoundError /
 *     TerminalCommandError, tmux stderr on `.stderr`) instead of exec's "Command failed: …" text.
 */
import { isolateTmux } from './isolatedTmux.js' // first: this file's real tmux goes to a private server
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest'
import { exec as execCb, execFileSync } from 'node:child_process'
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
  'tmux missing': () => Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT', errno: -2, syscall: 'spawn tmux' }),
  // the command itself fails while the session is alive (bad pane, stdout > maxBuffer, …)
  'command fails': () => Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
  // execFile timeout / killed child
  timeout: () => execErr('', { killed: true, signal: 'SIGKILL', code: null }),
} as const
type Mode = keyof typeof FAIL
const MODES = Object.keys(FAIL) as Mode[]
const ALIVE: Mode[] = ['command fails', 'timeout'] // the session exists; only the other command fails

/** Session state behind each mode: has-session fails too unless the session is alive. */
function failing(mode: Mode): Run {
  return async (_f, args) => {
    if (args[0] === 'has-session' && ALIVE.includes(mode)) return { stdout: '', stderr: '' }
    throw FAIL[mode]()
  }
}

// ---- 0.4.1 semantics over the same executor (shape copied from v0.4.1 src/tmux.ts) ----
const legacy = {
  async hasSession(run: Run) { try { await run('tmux', ['has-session', '-t', '=w']); return true } catch { return false } },
  async capturePane(run: Run) { return (await run('tmux', ['capture-pane', '-t', '=w:', '-p'])).stdout },
  async listSessions(run: Run) {
    try { return (await run('tmux', ['list-sessions', '-F', '#{session_name}'])).stdout.trim().split('\n').filter(Boolean) } catch { return [] }
  },
  async getCurrentSession(run: Run) {
    try { return (await run('tmux', ['display-message', '-p', '#S'])).stdout.trim() } catch { return null }
  },
  // send family: bare `await execAsync(...)` per step, no try/catch → the first failure rejects
  async sendKeys(run: Run) {
    await run('tmux', ['load-buffer', '-b', 'B', 'f']); await run('tmux', ['paste-buffer', '-p', '-b', 'B', '-d', '-t', '=w:'])
    await run('tmux', ['send-keys', '-t', '=w:', 'Enter'])
  },
  async sendText(run: Run) { await run('tmux', ['load-buffer', '-b', 'B', 'f']); await run('tmux', ['paste-buffer', '-p', '-b', 'B', '-d', '-t', '=w:']) },
  async sendEnter(run: Run) { await run('tmux', ['send-keys', '-t', '=w:', 'Enter']) },
  async sendEscape(run: Run) { await run('tmux', ['send-keys', '-t', '=w:', 'Escape']) },
  async sendKey(run: Run) { await run('tmux', ['send-keys', '-t', '=w:', 'y']) },
}

/** result class: 'reject' or the resolved value */
async function settle<T>(p: Promise<T>): Promise<{ reject: true } | { value: T }> {
  try { return { value: await p } } catch { return { reject: true } }
}

const withTmuxEnv = async <T>(fn: () => Promise<T>): Promise<T> => {
  const saved = { TMUX: process.env.TMUX, IST_SESSION_NAME: process.env.IST_SESSION_NAME }
  process.env.TMUX = '/tmp/fake-tmux-sock,1,0' // only read for "inside tmux?"; the executor is injected
  delete process.env.IST_SESSION_NAME
  try { return await fn() } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
}

afterAll(() => tmux._setExecutorForTests(undefined))

describe('gate 5: error semantics equal to 0.4.1 (injected executor)', () => {
  let run: ReturnType<typeof vi.fn>
  const use = (mode: Mode) => { run = vi.fn(failing(mode)); tmux._setExecutorForTests({ runArgv: run as never }) }

  describe.each(MODES)('%s', (mode) => {
    it('hasSession → same as 0.4.1 (false; true while the session is alive)', async () => {
      use(mode)
      const now = await settle(tmux.hasSession('w'))
      expect(now).toEqual(await settle(legacy.hasSession(failing(mode))))
      expect(now).toEqual({ value: ALIVE.includes(mode) })
    })

    it('capturePane → rejects (typed), same as 0.4.1 — only the capture argv, no re-check', async () => {
      use(mode)
      const now = await settle(tmux.capturePane('w'))
      expect(now).toEqual(await settle(legacy.capturePane(failing(mode))))
      expect(now).toEqual({ reject: true })
      const err = await tmux.capturePane('w').catch((e) => e)
      expect(err).toBeInstanceOf(TerminalCommandError)
      if (mode === 'no session') expect(err).toBeInstanceOf(TerminalSessionNotFoundError)
      expect(run.mock.calls.every(([, a]) => (a as string[])[0] === 'capture-pane')).toBe(true)
    })

    it('listSessions → [] (swallowed), same as 0.4.1', async () => {
      use(mode)
      const now = await settle(tmux.listSessions())
      expect(now).toEqual(await settle(legacy.listSessions(failing(mode))))
      expect(now).toEqual({ value: [] })
    })

    it('getCurrentSession (inside tmux) → null (swallowed), same as 0.4.1', async () => {
      use(mode)
      const now = await withTmuxEnv(() => settle(tmux.getCurrentSession()))
      expect(now).toEqual(await settle(legacy.getCurrentSession(failing(mode))))
      expect(now).toEqual({ value: null })
    })

    it.each([
      ['sendKeys', () => tmux.sendKeys('w', 'hi', { postPasteDelay: 0 }), legacy.sendKeys],
      ['sendText', () => tmux.sendText('w', 'hi'), legacy.sendText],
      ['sendEnter', () => tmux.sendEnter('w'), legacy.sendEnter],
      ['sendEscape', () => tmux.sendEscape('w'), legacy.sendEscape],
      ['sendKey', () => tmux.sendKey('w', 'y'), legacy.sendKey],
      ['sendLiteral (new in 0.5.0; send-keys like sendKey)', () => tmux.sendLiteral('w', 'hi'), legacy.sendKey],
    ] as const)('%s → rejects, same as 0.4.1', async (_n, call, old) => {
      use(mode)
      const now = await settle(call())
      expect(now).toEqual(await settle(old(failing(mode))))
      expect(now).toEqual({ reject: true })
    })
  })

  it('hung tmux: every call ends after TMUX_CALL_TIMEOUT_MS — false / reject / [] / null / reject', async () => {
    // 0.4.1 had no limit (hung forever); the backend's guard deadline fires at timeoutMs + 250ms.
    const hang = vi.fn((): Promise<never> => new Promise(() => {}))
    tmux._setExecutorForTests({ runArgv: hang as never })
    const t0 = Date.now()
    const [h, c, l, g, s] = await Promise.all([
      tmux.hasSession('w'),
      tmux.capturePane('w').catch((e) => e),
      tmux.listSessions(),
      withTmuxEnv(() => tmux.getCurrentSession()),
      tmux.sendEnter('w').catch((e) => e),
    ])
    const ms = Date.now() - t0
    expect(h).toBe(false)
    expect(c).toBeInstanceOf(TerminalTimeoutError)
    expect(l).toEqual([])
    expect(g).toBeNull()
    expect(s).toBeInstanceOf(TerminalTimeoutError)
    expect(ms).toBeGreaterThanOrEqual(tmux.TMUX_CALL_TIMEOUT_MS)
    expect(ms).toBeLessThan(tmux.TMUX_CALL_TIMEOUT_MS + 1500)
    // the limit is handed to the executor too (defaultExecutor: execFile timeout + SIGKILL)
    expect(hang.mock.calls.every((c) => (c[2] as { timeoutMs?: number })?.timeoutMs === tmux.TMUX_CALL_TIMEOUT_MS)).toBe(true)
  }, 15000)
})

// ---- real tmux: verbatim 0.4.1 exec strings as the oracle ----
const hasTmux = (() => { try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true } catch { return false } })()
const iso = hasTmux ? isolateTmux('bm-gate5') : undefined
const execP = promisify(execCb)

/** 0.4.1 functions, verbatim command strings, run with `env` */
const old = (env: NodeJS.ProcessEnv) => ({
  hasSession: async (s: string) => { try { await execP(`tmux has-session -t =${s}`, { env }); return true } catch { return false } },
  capturePane: async (s: string) => (await execP(`tmux capture-pane -t =${s}: -p`, { env })).stdout,
  listSessions: async () => {
    try { return (await execP('tmux list-sessions -F "#{session_name}"', { env })).stdout.trim().split('\n').filter(Boolean) } catch { return [] }
  },
  sendEnter: async (s: string) => { await execP(`tmux send-keys -t =${s}: Enter`, { env }) },
  sendKey: async (s: string, k: string) => { await execP(`tmux send-keys -t =${s}: ${k}`, { env }) },
})

async function compare(env: NodeJS.ProcessEnv, s: string) {
  const o = old(env)
  expect(await settle(tmux.hasSession(s))).toEqual(await settle(o.hasSession(s)))
  expect(await settle(tmux.capturePane(s))).toEqual(await settle(o.capturePane(s)))
  expect(await settle(tmux.sendEnter(s))).toEqual(await settle(o.sendEnter(s)))
  expect(await settle(tmux.sendKey(s, 'y'))).toEqual(await settle(o.sendKey(s, 'y')))
  // listSessions: same class ([] or a list); the list itself is compared where it is deterministic
  const [a, b] = [await settle(tmux.listSessions()), await settle(o.listSessions())]
  expect('value' in a && 'value' in b).toBe(true)
}

describe.skipIf(!hasTmux)('gate 5: real tmux — no server / missing session / tmux not installed', () => {
  beforeAll(async () => { await iso!.verify() }, 20000)
  afterAll(async () => { await iso?.teardown() }, 20000)
  afterEach(() => tmux._setExecutorForTests(undefined))

  /** executor + oracle env: an explicit env (TMUX removed) */
  const route = (env: NodeJS.ProcessEnv) =>
    tmux._setExecutorForTests({ runArgv: (f, a, o) => defaultExecutor.runArgv(f, a, { ...(o as object), env }) })

  it('no tmux server (empty TMUX_TMPDIR): false / reject / reject / reject / [] — same as 0.4.1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bm-gate5-nosrv-'))
    try {
      const env = { ...process.env, TMUX_TMPDIR: dir }
      delete env.TMUX
      route(env)
      await compare(env, 'bm-gate5-none')
      expect(await tmux.hasSession('bm-gate5-none')).toBe(false)
      expect(await tmux.listSessions()).toEqual([])
      expect(await old(env).listSessions()).toEqual([])
      await expect(tmux.capturePane('bm-gate5-none')).rejects.toBeInstanceOf(TerminalCommandError)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30000)

  it('private server running, session missing: same as 0.4.1; listSessions equal', async () => {
    await iso!.newSession('bm-gate5-other', ['sleep', '60'])
    route({ ...process.env }) // process.env already routed to the private server by isolateTmux
    await compare(process.env, 'bm-gate5-none')
    expect(await tmux.hasSession('bm-gate5-other')).toBe(true)
    await expect(tmux.capturePane('bm-gate5-none')).rejects.toBeInstanceOf(TerminalSessionNotFoundError)
    expect((await tmux.listSessions()).sort()).toEqual((await old(process.env).listSessions()).sort())
  }, 30000)

  it('tmux not installed (minimal PATH): false / reject / reject / reject / [] — same as 0.4.1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bm-gate5-nopath-')) // an empty dir as the whole PATH
    try {
      const env = { ...process.env, PATH: dir }
      delete env.TMUX
      route(env)
      // 0.4.1 exec runs /bin/sh, which then finds no tmux (exit 127) — same classes as ENOENT
      const o = old(env)
      expect(await settle(tmux.hasSession('w'))).toEqual(await settle(o.hasSession('w')))
      expect(await settle(tmux.capturePane('w'))).toEqual(await settle(o.capturePane('w')))
      expect(await settle(tmux.listSessions())).toEqual(await settle(o.listSessions()))
      expect(await settle(tmux.sendEnter('w'))).toEqual(await settle(o.sendEnter('w')))
      expect(await tmux.hasSession('w')).toBe(false)
      expect(await tmux.listSessions()).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30000)
})
