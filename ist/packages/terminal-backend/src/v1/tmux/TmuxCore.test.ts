/**
 * v1 stage 2: TmuxCore — golden argv + error/timeout policy (pure, recording executor).
 */
import { describe, it, expect } from 'vitest'
import { TmuxCore, shQuote } from './TmuxCore.js'
import type { CommandExecutor, ExecOptions } from '../../exec.js'
import {
  CapabilityUnsupportedError,
  CommandFailedError,
  InvalidNameError,
  InvalidOptionError,
  ServerUnavailableError,
  SessionNotFoundError,
  TimeoutError,
} from '../errors.js'

const INFO = '#{session_name}\t#{session_created}\t#{pane_pid}\t#{pane_current_path}\t#{pane_current_command}\t#{pane_width}\t#{pane_height}\t#{window_panes}'

function rec(stdout: string | ((args: string[]) => string) = '') {
  const calls: Array<{ args: string[]; opts?: ExecOptions }> = []
  const exec: CommandExecutor = {
    async runArgv(f, a, o) {
      expect(f).toBe('tmux')
      calls.push({ args: a, opts: o })
      return { stdout: typeof stdout === 'function' ? stdout(a) : stdout, stderr: '' }
    },
  }
  return { exec, calls, argv: () => calls.map((c) => c.args) }
}
function failing(stderr: string, extra: Record<string, unknown> = {}) {
  const exec: CommandExecutor = {
    async runArgv() {
      throw Object.assign(new Error(stderr || 'failed'), { stderr, code: 1, ...extra })
    },
  }
  return exec
}
const NO_SERVER = 'no server running on /tmp/tmux-1000/default'
const NOT_FOUND = "can't find session: ist--x"
const reject = (p: Promise<unknown>) => p.then(() => null, (e) => e)

describe('shQuote — each argv element quoted exactly once', () => {
  it('quotes and escapes single quotes', () => {
    expect(shQuote('a')).toBe(`'a'`)
    expect(shQuote(`it's`)).toBe(`'it'\\''s'`)
    expect(shQuote('$(id) `x` "q" \\ ;')).toBe(`'$(id) \`x\` "q" \\ ;'`)
  })
})

describe('golden argv', () => {
  it('createSession: anchored name, -P -F info, cwd/size/env, single-quoted argv, cold-start env', async () => {
    const r = rec('ist--w1\t1700000000\t4242\t/home/u\tbash\t120\t40\t1\n')
    const b = new TmuxCore({ exec: r.exec })
    const d = await b.createSession('w1', { argv: ['claude', '--model', "it's"], cwd: '/tmp', size: { cols: 120, rows: 40 }, env: { A: '1', B: 'x y' } })
    expect(r.argv()).toEqual([[
      'new-session', '-d', '-P', '-F', INFO, '-s', 'ist--w1', '-c', '/tmp', '-x', '120', '-y', '40',
      '-e', 'A=1', '-e', 'B=x y', `'claude' '--model' 'it'\\''s'`,
    ]])
    expect(r.calls[0].opts?.timeoutMs).toBe(15000)
    expect(r.calls[0].opts?.env).toBeDefined()
    expect(d).toEqual({ name: 'w1', createdAt: new Date(1700000000 * 1000).toISOString(), pid: 4242, cwd: '/home/u', currentCommand: 'bash', size: { cols: 120, rows: 40 }, paneCount: 1 })
  })

  it('createSession: D2 built-in deny strips secrets from the child env (always on)', async () => {
    const r = rec('ist--w\t1\t2\t/\tsh\t80\t24\t1')
    process.env.IST_SESSION_TOKEN = 'secret'
    process.env.FOO_API_KEY = 'k'
    process.env.TB_PLAIN = 'keep'
    try {
      await new TmuxCore({ exec: r.exec, coldStartEnvDeny: ['TB_EXTRA'] }).createSession('w', { argv: ['sh'] })
      const env = r.calls[0].opts!.env!
      expect(env.IST_SESSION_TOKEN).toBeUndefined()
      expect(env.FOO_API_KEY).toBeUndefined()
      expect(env.TB_PLAIN).toBe('keep')
    } finally {
      delete process.env.IST_SESSION_TOKEN
      delete process.env.FOO_API_KEY
      delete process.env.TB_PLAIN
    }
  })

  it('createSession transcript raw: same tmux call, `;` separator + pipe-pane; rendered → Unsupported BEFORE creating', async () => {
    const r = rec('ist--w\t1\t2\t/\tsh\t80\t24\t1')
    const b = new TmuxCore({ exec: r.exec })
    await b.createSession('w', { argv: ['sh'], transcript: { file: "/tmp/a b's.log", format: 'raw' } })
    expect(r.argv()[0].slice(-6)).toEqual(["'sh'", ';', 'pipe-pane', '-t', '=ist--w:', `cat >> '/tmp/a b'\\''s.log'`])
    const e = await reject(b.createSession('w2', { argv: ['sh'], transcript: { file: '/x', format: 'rendered' } }))
    expect(e).toBeInstanceOf(CapabilityUnsupportedError)
    expect(e.missing).toEqual(['transcript.atCreate.rendered'])
    expect(r.calls).toHaveLength(1) // nothing ran for w2
  })

  it('session ops: anchored targets; namespace stripped from results; namespace "" untouched', async () => {
    const r = rec((a) => (a[0] === 'list-sessions' ? 'ist--a\t1\t10\t/\tsh\t80\t24\t2\nother\t1\t11\t/\tsh\t80\t24\t1\n' : ''))
    const b = new TmuxCore({ exec: r.exec })
    await b.killSession('a')
    await b.hasSession('a')
    await b.renameSession('a', 'b')
    const list = await b.listSessions()
    expect(r.argv()).toEqual([
      ['kill-session', '-t', '=ist--a'],
      ['has-session', '-t', '=ist--a'],
      ['rename-session', '-t', '=ist--a', 'ist--b'],
      ['list-sessions', '-F', INFO],
    ])
    expect(list.map((s) => [s.name, s.paneCount])).toEqual([['a', 2]]) // 'other' is outside the namespace
    const all = await new TmuxCore({ exec: r.exec, namespace: '' }).listSessions()
    expect(all.map((s) => s.name)).toEqual(['ist--a', 'other'])
  })

  it('getSessionInfo: display-message on the active pane with the info format', async () => {
    const r = rec('ist--a\t1700000000\t99\t/w\tvim\t100\t30\t3\n')
    const d = await new TmuxCore({ exec: r.exec }).getSessionInfo('a')
    expect(r.argv()).toEqual([['display-message', '-p', '-t', '=ist--a:', INFO]])
    expect(d).toMatchObject({ name: 'a', pid: 99, cwd: '/w', currentCommand: 'vim', size: { cols: 100, rows: 30 }, paneCount: 3 })
  })

  it('capture: -p [-e] [-J] [-S -N]; text stripped, ansi raw; query timeout; maxBuffer 16MiB', async () => {
    const r = rec('\x1b[1mhi\x1b[0m\nthere\n')
    const b = new TmuxCore({ exec: r.exec })
    const c = await b.capture('a', { ansi: true, joinWrapped: true, history: 50 })
    expect(r.argv()).toEqual([['capture-pane', '-p', '-t', '=ist--a:', '-e', '-J', '-S', '-50']])
    expect(c).toMatchObject({ text: 'hi\nthere\n', ansi: '\x1b[1mhi\x1b[0m\nthere\n', lineCount: 2 })
    expect(r.calls[0].opts).toMatchObject({ timeoutMs: 5000, maxBuffer: 16 * 1024 * 1024 })
    await b.capture('a', { history: 0, timeoutMs: 1234 })
    expect(r.argv()[1]).toEqual(['capture-pane', '-p', '-t', '=ist--a:', '-S', '-0'])
    expect(r.calls[1].opts?.timeoutMs).toBe(1234)
  })

  it('pasteText: load-buffer (private temp file) → paste-buffer -p -d; submit → Enter', async () => {
    const r = rec()
    await new TmuxCore({ exec: r.exec }).pasteText('a', 'line1\nline2;', { submit: true })
    const [load, paste, enter] = r.argv()
    expect(load[0]).toBe('load-buffer')
    expect(load[1]).toBe('-b')
    expect(paste).toEqual(['paste-buffer', '-p', '-d', '-b', load[2], '-t', '=ist--a:'])
    expect(enter).toEqual(['send-keys', '-t', '=ist--a:', 'Enter'])
  })

  it('typeText: body via -l --, trailing ";" run via -H 3b', async () => {
    const r = rec()
    const b = new TmuxCore({ exec: r.exec })
    await b.typeText('a', 'hello;;')
    await b.typeText('a', 'a;b')
    await b.typeText('a', ';')
    await b.typeText('a', '')
    expect(r.argv()).toEqual([
      ['send-keys', '-t', '=ist--a:', '-l', '--', 'hello'],
      ['send-keys', '-t', '=ist--a:', '-H', '3b', '3b'],
      ['send-keys', '-t', '=ist--a:', '-l', '--', 'a;b'],
      ['send-keys', '-t', '=ist--a:', '-H', '3b'],
    ])
  })

  it('pressKeys: validated first, `--` then keys; a key ending in ";" is escaped', async () => {
    const r = rec()
    const b = new TmuxCore({ exec: r.exec })
    await b.pressKeys('a', ['Escape', 'C-c', 'M-;', ';', 'Enter'])
    expect(r.argv()).toEqual([['send-keys', '-t', '=ist--a:', '--', 'Escape', 'C-c', 'M-\\;', '\\;', 'Enter']])
    const e = await reject(b.pressKeys('a', ['Enter', 'hello']))
    expect(e).toBeInstanceOf(InvalidOptionError)
    expect(r.calls).toHaveLength(1) // nothing sent when any key is invalid
    await b.pressKeys('a', [])
    expect(r.calls).toHaveLength(1)
  })

  it('transcript: pipe-pane open/close; rendered → Unsupported; identifyProcess walks /proc', async () => {
    const r = rec((a) => (a[0] === 'list-panes' ? `${process.pid}\tist--me\n1\tist--init\n` : ''))
    const b = new TmuxCore({ exec: r.exec })
    await b.startTranscript('a', { file: '/tmp/x.log', format: 'raw' })
    await b.stopTranscript('a')
    expect(r.argv()).toEqual([
      ['pipe-pane', '-t', '=ist--a:', `cat >> '/tmp/x.log'`],
      ['pipe-pane', '-t', '=ist--a:'],
    ])
    expect(await reject(b.startTranscript('a', { file: '/x', format: 'rendered' }))).toBeInstanceOf(CapabilityUnsupportedError)
    expect(await b.identifyProcess()).toEqual({ session: 'me', via: 'process-tree' })
    expect(r.argv().at(-1)).toEqual(['list-panes', '-a', '-F', '#{pane_pid}\t#{session_name}'])
  })
})

describe('error policy (§3: throw by default, onError opt-in, contract errors never swallowed)', () => {
  it('no server: list → [], has → false, info/capture/input → SessionNotFound', async () => {
    const b = new TmuxCore({ exec: failing(NO_SERVER) })
    expect(await b.listSessions()).toEqual([])
    expect(await b.hasSession('x')).toBe(false)
    expect(await reject(b.getSessionInfo('x'))).toBeInstanceOf(SessionNotFoundError)
    expect(await reject(b.capture('x'))).toBeInstanceOf(SessionNotFoundError)
    expect(await reject(b.typeText('x', 'hi'))).toBeInstanceOf(SessionNotFoundError)
    expect(await b.identifyProcess()).toBeNull()
  })

  it('missing session: has → false; info/capture/kill → SessionNotFound; onError opt-ins', async () => {
    const b = new TmuxCore({ exec: failing(NOT_FOUND) })
    expect(await b.hasSession('x')).toBe(false)
    const e = await reject(b.getSessionInfo('x'))
    expect(e).toBeInstanceOf(SessionNotFoundError)
    expect(e.session).toBe('x')
    expect(await reject(b.killSession('x'))).toBeInstanceOf(SessionNotFoundError)
    expect(await b.getSessionInfo('x', { onError: 'null' })).toBeNull()
    expect((await b.capture('x', { onError: 'empty' })).text).toBe('')
  })

  it('other failures throw CommandFailed (G7: has does not fold errors into false) unless opted in', async () => {
    const b = new TmuxCore({ exec: failing('permission denied') })
    expect(await reject(b.hasSession('x'))).toBeInstanceOf(CommandFailedError)
    expect(await b.hasSession('x', { onError: 'false' })).toBe(false)
    expect(await reject(b.listSessions())).toBeInstanceOf(CommandFailedError)
    expect(await b.listSessions({ onError: 'empty' })).toEqual([])
    expect(await reject(b.identifyProcess())).toBeInstanceOf(CommandFailedError) // fail-closed
    expect(await b.currentSession()).toBeNull() // display: never an error
  })

  it('timeout: executor flag and guard deadline both → TimeoutError', async () => {
    const flagged = new TmuxCore({ exec: failing('', { timedOut: true }) })
    expect(await reject(flagged.capture('x'))).toBeInstanceOf(TimeoutError)
    const hang: CommandExecutor = { runArgv: () => new Promise(() => {}) }
    const e = await reject(new TmuxCore({ exec: hang }).capture('x', { timeoutMs: 50 }))
    expect(e).toBeInstanceOf(TimeoutError)
    expect(e.timeoutMs).toBe(50)
    expect(await new TmuxCore({ exec: hang, timeouts: { query: 50 } }).capture('x', { onError: 'empty' })).toMatchObject({ text: '' })
  })

  it('contract violations are thrown before execution and never swallowed', async () => {
    const r = rec()
    const b = new TmuxCore({ exec: r.exec })
    expect(await reject(b.capture('a.b', { onError: 'empty' }))).toBeInstanceOf(InvalidNameError)
    expect(await reject(b.capture('a', { onError: 'empty', lines: 5 } as never))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.hasSession('a', { onError: 'false', timeoutMs: 0 }))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.listSessions({ timeoutMs: -1 }))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.capture('a', { timeoutMs: null as never }))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.createSession('a', { argv: 'claude' as never }))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.createSession('a', { argv: ['x'], logFile: '/x' } as never))).toBeInstanceOf(InvalidOptionError)
    expect(() => b.watch('a', () => {}, {} as never)).toThrow(InvalidOptionError) // mode required
    expect(() => b.watch('a', () => {}, { mode: 'raw' })).toThrow(CapabilityUnsupportedError)
    expect(r.calls).toEqual([])
    expect(() => new TmuxCore({ prefix: '' } as never)).toThrow(InvalidOptionError)
    expect(() => new TmuxCore({ timeouts: { query: 0 } })).toThrow(InvalidOptionError)
  })

  it('ServerUnavailable class exists for server-level ops (list swallows it)', () => {
    expect(new ServerUnavailableError('tmux').code).toBe('ServerUnavailable')
  })
})

describe('capabilities', () => {
  it('tmux declaration + requireCapabilities', () => {
    const b = new TmuxCore({ exec: rec().exec })
    expect(b.interfaceVersion).toBe(1)
    expect(() => b.requireCapabilities(['input.bracketedPaste', 'transcript.raw', 'transcript.atCreate.raw', 'identity.processTree'])).not.toThrow()
    try {
      b.requireCapabilities(['watch.raw', 'transcript.rendered', 'nope' as never])
      expect.unreachable()
    } catch (e) {
      expect((e as CapabilityUnsupportedError).missing).toEqual(['watch.raw', 'transcript.rendered', 'nope'])
    }
  })
})
