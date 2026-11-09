/**
 * Task 12 (R-CAP (b)(c), 0.4.0-beta.7): option-key validation + requireFeatures.
 *
 * Part 1 (pinned BEFORE the change): every KNOWN option key — constructor and per-call — is
 * accepted exactly as before (no throw). Keys whose value is `undefined` request nothing and stay
 * accepted (spread-built option objects).
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { TmuxBackend } from './tmux/TmuxBackend.js'
import { ConPtyBackend } from './conpty/ConPtyBackend.js'
import { pickBackend } from './pickBackend.js'
import type { CommandExecutor } from './exec.js'
import { TerminalFeatureUnsupportedError, TerminalInvalidOptionError, type ITerminalBackend, type TerminalFeature } from './interface.js'
import { requireFeatures } from './index.js'

function fakeExec(stdout = ''): CommandExecutor {
  return { runArgv: async () => ({ stdout, stderr: '' }) }
}

const ALL_TMUX_CTOR = {
  prefix: 'ist--',
  exactMatch: true,
  quoteTarget: false,
  hasSessionRedirect: false,
  lifecycleAnchor: true,
  quoteCommand: true,
  quoteOptionValue: true,
  maxBuffer: 1024 * 1024,
  bareLocationTarget: false,
  combineAnsiFlag: false,
  sendKeysQuote: 'double' as const,
  coldStartEnvDeny: ['X_TOKEN', /_SECRET$/],
  timeoutMs: 5000,
}
const ALL_CONPTY_CTOR = {
  mode: 'daemon' as const,
  prefix: 'ist--',
  pipePath: join(tmpdir(), `ist-opts-${process.pid}.sock`),
  useConptyDll: false,
  supervisorModule: '@ist/conpty-supervisor',
  attachModule: '@ist/conpty-attach',
  autoStartDaemon: false,
}

describe('known option keys are accepted (pinned pre-change behaviour)', () => {
  it('constructors + pickBackend accept every known key (and undefined-valued keys)', () => {
    expect(() => new TmuxBackend({ ...ALL_TMUX_CTOR, exec: fakeExec() })).not.toThrow()
    expect(() => new TmuxBackend({ prefix: undefined, timeoutMs: undefined })).not.toThrow()
    expect(() => new ConPtyBackend(ALL_CONPTY_CTOR)).not.toThrow()
    expect(() => pickBackend({ tmux: { ...ALL_TMUX_CTOR, exec: fakeExec() }, conpty: ALL_CONPTY_CTOR, platform: 'linux' })).not.toThrow()
    expect(() => pickBackend({ tmux: ALL_TMUX_CTOR, conpty: ALL_CONPTY_CTOR, platform: 'win32' })).not.toThrow()
    expect(() => pickBackend({ tmux: undefined, conpty: undefined, platform: undefined })).not.toThrow()
  })

  it('TmuxBackend: every per-call option key is accepted', async () => {
    const b = new TmuxBackend({ exec: fakeExec(), prefix: '' })
    const t = { session: 's', window: 0, pane: 0 }
    await b.capture(t, { lines: 10, ansi: true, joinWrapped: true, throwOnError: false, timeoutMs: 1000 })
    await b.capture(t, { lines: undefined, ansi: undefined })
    await b.listSessions({ throwOnError: false, timeoutMs: 1000 })
    await b.listPanes(t, { throwOnError: false, timeoutMs: 1000 })
    await b.getSessionOfPane('%1', { throwOnError: false, timeoutMs: 1000 })
    await b.sendKeys(t, 'Enter', { asKeyName: true, enter: false, literal: undefined })
    await b.sendKeys(t, 'hi', { literal: true, enter: true })
    await b.sendText(t, 'hi', { bracketed: true })
    await b.startOutputLog(t, '/dev/null', { format: 'raw' })
    await b.stopOutputLog(t, { format: 'raw' })
    await b.createSession('s', { command: 'cat', args: ['-u'], cwd: '/', env: { A: '1' }, cols: 80, rows: 24, logFile: undefined })
    b.watch(t, () => {}, { mode: 'screen', intervalMs: 50 }).stop()
  })

  it('ConPtyBackend (direct, real pty): every per-call option key is accepted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ist-opts-log-'))
    const b = new ConPtyBackend({ mode: 'direct' })
    try {
      await b.createSession('opts', { command: 'bash', args: ['--norc', '--noprofile'], cwd: '/', env: { A: '1' }, cols: 80, rows: 24 })
      const t = { session: 'opts' }
      await b.capture(t, { lines: 10, ansi: true, joinWrapped: true, throwOnError: true, timeoutMs: 5000 })
      await b.listSessions({ throwOnError: true, timeoutMs: 5000 })
      await b.listPanes(t, { throwOnError: true, timeoutMs: 5000 })
      await b.getSessionOfPane('conpty:ist--opts', { throwOnError: true, timeoutMs: 5000 })
      await b.sendKeys(t, 'Enter', { asKeyName: true, enter: false })
      await b.sendKeys(t, 'x', { literal: true })
      await b.sendText(t, 'echo hi', { bracketed: true })
      await b.startOutputLog(t, join(dir, 'o.log'), { format: 'raw' })
      await b.stopOutputLog(t, { format: 'raw' })
      b.watch(t, () => {}, { mode: 'raw', intervalMs: 50 }).stop()
      // let node-pty flush its async write queue before the pty closes (else EBADF noise)
      const until = Date.now() + 15000
      while (!(await b.capture(t)).content.includes('echo hi') && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
      await b.killSession(t)
    } finally {
      await b.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * Part 2 (0.4.0-beta.7): unknown keys throw TerminalInvalidOptionError BEFORE anything runs —
 * regardless of throwOnError — and requireFeatures lists every missing feature.
 */
function recordingExec() {
  const calls: string[][] = []
  const exec: CommandExecutor = { runArgv: async (f, a) => (calls.push([f, ...a]), { stdout: '', stderr: '' }) }
  return { exec, calls }
}
async function invalid(p: Promise<unknown> | (() => unknown), where: string, keys: string[]) {
  const err = await (typeof p === 'function' ? Promise.resolve().then(p) : p).then(() => null, (e) => e)
  expect(err, where).toBeInstanceOf(TerminalInvalidOptionError)
  expect(err.where).toBe(where)
  expect(err.unknownKeys).toEqual(keys)
}

describe('unknown option keys → TerminalInvalidOptionError (R-CAP c)', () => {
  it('constructors and pickBackend (both nested bags, even the one not constructed)', async () => {
    await invalid(() => new TmuxBackend({ prefix: '', bracketed: true } as never), 'TmuxBackend', ['bracketed'])
    await invalid(() => new ConPtyBackend({ mode: 'direct', socket: 'x' } as never), 'ConPtyBackend', ['socket'])
    await invalid(() => pickBackend({ platform: 'linux', tmx: {} } as never), 'pickBackend', ['tmx'])
    await invalid(() => pickBackend({ platform: 'linux', tmux: { prefx: '' } } as never), 'pickBackend.tmux', ['prefx'])
    // Linux never constructs ConPtyBackend — its typo must still not pass silently
    await invalid(() => pickBackend({ platform: 'linux', conpty: { autostart: false } } as never), 'pickBackend.conpty', ['autostart'])
    await invalid(() => pickBackend({ platform: 'win32', tmux: { quote: true } } as never), 'pickBackend.tmux', ['quote'])
  })

  it('TmuxBackend: every option-taking method rejects before running tmux', async () => {
    const { exec, calls } = recordingExec()
    const b = new TmuxBackend({ exec, prefix: '' })
    const t = { session: 's' }
    const x = { nope: 1 } as never
    await invalid(b.capture(t, x), 'capture', ['nope'])
    await invalid(b.listSessions(x), 'listSessions', ['nope'])
    await invalid(b.listPanes(t, x), 'listPanes', ['nope'])
    await invalid(b.getSessionOfPane('%1', x), 'getSessionOfPane', ['nope'])
    await invalid(b.startOutputLog(t, '/dev/null', x), 'startOutputLog', ['nope'])
    await invalid(b.stopOutputLog(t, x), 'stopOutputLog', ['nope'])
    await invalid(b.sendKeys(t, 'hi', x), 'sendKeys', ['nope'])
    await invalid(b.sendText(t, 'hi', { bracketd: true } as never), 'sendText', ['bracketd'])
    await invalid(b.createSession('s', { command: 'cat', logfile: '/x' } as never), 'createSession', ['logfile'])
    await invalid(() => b.watch(t, () => {}, x), 'watch', ['nope'])
    expect(calls).toEqual([]) // nothing reached tmux
  })

  it('capture/list: unknown key rejects even WITHOUT throwOnError (not swallowed to "" / [])', async () => {
    const b = new TmuxBackend({ exec: recordingExec().exec })
    await invalid(b.capture({ session: 's' }, { throwOnError: false, linez: 5 } as never), 'capture', ['linez'])
    await invalid(b.listSessions({ throwOnError: false, x: 1, y: 2 } as never), 'listSessions', ['x', 'y'])
  })

  it('ConPtyBackend: rejects before touching the daemon (no "no daemon" error)', async () => {
    const b = new ConPtyBackend({ mode: 'daemon', autoStartDaemon: false, pipePath: join(tmpdir(), `ist-none-${process.pid}.sock`) })
    const t = { session: 's' }
    const x = { nope: 1 } as never
    await invalid(b.capture(t, x), 'capture', ['nope'])
    await invalid(b.listSessions(x), 'listSessions', ['nope'])
    await invalid(b.listPanes(t, x), 'listPanes', ['nope'])
    await invalid(b.getSessionOfPane('conpty:x', x), 'getSessionOfPane', ['nope'])
    await invalid(b.startOutputLog(t, '/x', x), 'startOutputLog', ['nope'])
    await invalid(b.stopOutputLog(t, x), 'stopOutputLog', ['nope'])
    await invalid(b.sendKeys(t, 'hi', x), 'sendKeys', ['nope'])
    await invalid(b.sendText(t, 'hi', x), 'sendText', ['nope'])
    await invalid(b.createSession('s', { command: 'cmd', nope: 1 } as never), 'createSession', ['nope'])
    await invalid(() => b.watch(t, () => {}, x), 'watch', ['nope'])
  })

  it('undefined-valued unknown keys are ignored; non-object option bags are rejected', async () => {
    const b = new TmuxBackend({ exec: recordingExec().exec, futureFlag: undefined } as never)
    await b.capture({ session: 's' }, { futureFlag: undefined } as never)
    await invalid(b.capture({ session: 's' }, 'ansi' as never), 'capture', ['<string>'])
    await invalid(b.listSessions([] as never), 'listSessions', ['<array>'])
    await b.listSessions(null as never) // null = no options
  })

  it('cross-check: the option keys smon passes are all accepted (smon-mgr list)', async () => {
    const b = new TmuxBackend({ prefix: 'ist--', exactMatch: true, quoteTarget: true, maxBuffer: 1 << 20, timeoutMs: 5000, exec: recordingExec().exec })
    await b.capture({ session: 's' }, { lines: 50, joinWrapped: true, throwOnError: true, timeoutMs: 3000, ansi: true }).catch(() => {})
    await b.listSessions({ throwOnError: true, timeoutMs: 3000 })
    await b.getCurrentSession()
  })
})

describe('requireFeatures (R-CAP b)', () => {
  const tmux = new TmuxBackend()
  const conpty = new ConPtyBackend({ mode: 'daemon', autoStartDaemon: false })

  it('all supported → no throw (method and standalone)', () => {
    expect(() => tmux.requireFeatures(['paste-bracketed', 'output-log', 'global-option'])).not.toThrow()
    expect(() => requireFeatures(conpty, ['paste-bracketed', 'watch-raw'])).not.toThrow()
    expect(() => requireFeatures(tmux, [])).not.toThrow()
  })

  it('missing lists EVERY unsupported feature, unknown names included, deduped', () => {
    const err = (() => {
      try {
        tmux.requireFeatures(['watch-raw', 'paste-bracketed', 'create-log-file' as TerminalFeature, 'watch-raw'])
      } catch (e) {
        return e as TerminalFeatureUnsupportedError
      }
    })()
    expect(err).toBeInstanceOf(TerminalFeatureUnsupportedError)
    expect(err!.missing).toEqual(['watch-raw', 'create-log-file'])
    expect(err!.message).toMatch(/watch-raw, create-log-file/)
    expect(() => requireFeatures(conpty, ['global-option', 'set-option'])).toThrow(/global-option, set-option/)
  })

  it('standalone works on a backend WITHOUT requireFeatures (older/fake) via supportsFeature', () => {
    const fake = { type: 'tmux', supportsFeature: (f: TerminalFeature) => f === 'capture' } as unknown as ITerminalBackend
    expect(() => requireFeatures(fake, ['capture'])).not.toThrow()
    try {
      requireFeatures(fake, ['capture', 'paste-bracketed'])
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(TerminalFeatureUnsupportedError)
      expect((e as TerminalFeatureUnsupportedError).missing).toEqual(['paste-bracketed'])
    }
    // a truthy non-boolean answer is not "supported"
    const sloppy = { type: 'tmux', supportsFeature: () => 'yes' } as unknown as ITerminalBackend
    expect(() => requireFeatures(sloppy, ['capture'])).toThrow(TerminalFeatureUnsupportedError)
  })

  it('single-feature Unsupported errors keep their shape (missing = [feature])', async () => {
    const err = await conpty.setGlobalOption('a', 'b').catch((e) => e)
    expect(err).toBeInstanceOf(TerminalFeatureUnsupportedError)
    expect(err.missing).toEqual([err.feature])
  })
})
