/**
 * ConPtyCore (v1) against a fake transport — no supervisor/daemon/pty is started on Linux (D7).
 * Pins: hello → capabilities (protocol 0 = fail-closed), requests refused BEFORE sending on a daemon
 * that lacks the field, typed errors, onError opt-ins, namespace, R-LAUNCH env/marker, watch.
 */
import { describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'url'
import { ConPtyCore } from './ConPtyCore.js'
import { PACKAGE_VERSION } from '../version.js'
import { fakeWire, ALL_FEATURES, type FakeWire } from './fakeWire.testutil.js'
import {
  CapabilityUnsupportedError,
  CommandFailedError,
  InvalidNameError,
  InvalidOptionError,
  ServerUnavailableError,
  SessionNotFoundError,
  TimeoutError,
} from '../errors.js'

const FAKE_MOD = fileURLToPath(new URL('./fakeSupervisorModule.testutil.ts', import.meta.url))

function core(w: FakeWire, extra: Record<string, unknown> = {}): ConPtyCore {
  return new ConPtyCore({ transport: async () => w, ...extra })
}
const reject = (p: Promise<unknown>) => p.then(() => undefined, (e) => e)
const sends = (w: FakeWire) => w.calls.filter(([op]) => !['hello', 'has', 'list', 'capture'].includes(op))

describe('ConPtyCore — construction and options', () => {
  it('rejects unknown / ill-typed constructor options (R-CAP)', () => {
    expect(() => new ConPtyCore({ prefix: 'x' } as never)).toThrow(InvalidOptionError)
    expect(() => new ConPtyCore({ mode: 'pty' } as never)).toThrow(InvalidOptionError)
    expect(() => new ConPtyCore({ timeouts: { query: 0 } })).toThrow(InvalidOptionError)
    expect(() => new ConPtyCore({ transport: 'x' } as never)).toThrow(InvalidOptionError)
    expect(() => new ConPtyCore({ namespace: 'bad ns' })).toThrow(InvalidOptionError)
  })

  it('is v1 and reports the daemon protocol in its version', async () => {
    const b = core(fakeWire())
    expect(b.type).toBe('conpty')
    expect(b.interfaceVersion).toBe(1)
    expect(b.version).toMatch(/not connected/)
    expect(await b.connect()).toEqual({ protocol: 1, features: ALL_FEATURES })
    expect(b.version).toBe(`${PACKAGE_VERSION} (supervisor protocol 1)`)
  })
})

describe('ConPtyCore — hello → capabilities', () => {
  it('before connect everything daemon-dependent is false (fail-closed)', () => {
    const b = core(fakeWire())
    const c = b.capabilities()
    expect(c.input).toEqual({ bracketedPaste: false, keyNames: false })
    expect(c.transcript).toEqual({ raw: false, rendered: false, atCreate: { raw: false, rendered: false } })
    expect(c.watch.raw).toBe(false)
    expect(() => b.requireCapabilities(['input.bracketedPaste'])).toThrow(CapabilityUnsupportedError)
  })

  it('protocol 1 with all features', async () => {
    const b = core(fakeWire())
    await b.connect()
    expect(b.capabilities()).toEqual({
      interactiveAttach: true,
      input: { bracketedPaste: true, keyNames: true },
      capture: { ansi: true, joinWrapped: true, history: true },
      watch: { screen: true, raw: true },
      transcript: { raw: true, rendered: true, atCreate: { raw: false, rendered: true } },
      session: { rename: true },
      identity: { processTree: false },
    })
    expect(() => b.requireCapabilities(['input.bracketedPaste', 'input.keyNames', 'transcript.atCreate.rendered', 'watch.raw'])).not.toThrow()
  })

  it('protocol 0 ignores any features it claims; unknown capability names are missing', async () => {
    const b = core(fakeWire({ protocol: 0, features: ALL_FEATURES }))
    await b.connect()
    expect(b.capabilities().input.bracketedPaste).toBe(false)
    const e = (() => {
      try {
        b.requireCapabilities(['input.bracketedPaste', 'transcript.raw', 'nope' as never])
      } catch (x) {
        return x as CapabilityUnsupportedError
      }
    })()!
    expect(e).toBeInstanceOf(CapabilityUnsupportedError)
    expect(e.missing).toEqual(['input.bracketedPaste', 'transcript.raw', 'nope'])
    expect(e.version).toMatch(/protocol 0/)
  })

  it('a ≤0.3 supervisor CLIENT without hello() = protocol 0 (via supervisorModule)', async () => {
    const b = new ConPtyCore({ supervisorModule: FAKE_MOD, pipePath: 'old-client' })
    expect(await b.connect()).toEqual({ protocol: 0, features: [] })
    expect(await reject(b.pasteText('a', 'x'))).toBeInstanceOf(CapabilityUnsupportedError)
    await b.dispose()
    const b2 = new ConPtyCore({ supervisorModule: FAKE_MOD, pipePath: 'new-client' })
    expect((await b2.connect()).protocol).toBe(1)
    await b2.dispose()
  })

  it('no daemon + autoStartDaemon=false → ServerUnavailable; queries read it as "no sessions"', async () => {
    const b = new ConPtyCore({ supervisorModule: FAKE_MOD, pipePath: 'unreachable', autoStartDaemon: false })
    expect(await reject(b.connect())).toBeInstanceOf(ServerUnavailableError)
    expect(await b.hasSession('a')).toBe(false)
    expect(await b.listSessions()).toEqual([])
    expect(await reject(b.getSessionInfo('a'))).toBeInstanceOf(SessionNotFoundError)
    expect(await reject(b.createSession('a', { argv: ['sh'] }))).toBeInstanceOf(ServerUnavailableError)
    expect(await reject(b.capture('a'))).toBeInstanceOf(ServerUnavailableError)
  })

  it('an unloadable supervisor module is ServerUnavailable (not a raw import error)', async () => {
    const b = new ConPtyCore({ supervisorModule: '/nonexistent/supervisor.js' })
    expect(await reject(b.connect())).toBeInstanceOf(ServerUnavailableError)
  })

  it('a failed hello closes the wire and a later connect retries', async () => {
    const bad = fakeWire('throw')
    let n = 0
    const good = fakeWire()
    const b = new ConPtyCore({ transport: async () => (++n === 1 ? bad : good) })
    expect(await reject(b.connect())).toBeInstanceOf(Error)
    expect(bad.closed).toBe(true)
    expect((await b.connect()).protocol).toBe(1)
  })
})

describe('ConPtyCore — refused BEFORE sending when the daemon lacks the field (R-CAP)', () => {
  const missing = (f: string) => ALL_FEATURES.filter((x) => x !== f)

  it('pasteText without sendText.bracketed', async () => {
    const w = fakeWire({ protocol: 1, features: missing('sendText.bracketed') })
    const b = core(w)
    await b.connect()
    await w.create('ist--a', { command: 'sh' })
    w.calls.length = 0
    const e = await reject(b.pasteText('a', 'hi', { submit: true }))
    expect(e).toBeInstanceOf(CapabilityUnsupportedError)
    expect((e as CapabilityUnsupportedError).missing).toEqual(['input.bracketedPaste'])
    expect(w.calls).toEqual([])
  })

  it('pressKeys without send.keyName (an old daemon would TYPE "Down")', async () => {
    const w = fakeWire({ protocol: 1, features: missing('send.keyName') })
    const b = core(w)
    await w.create('ist--a', { command: 'sh' })
    w.calls.length = 0
    expect(await reject(b.pressKeys('a', ['Down', 'Enter']))).toBeInstanceOf(CapabilityUnsupportedError)
    expect(sends(w)).toEqual([])
  })

  it('createSession with a transcript the daemon cannot honour → nothing created', async () => {
    const w = fakeWire({ protocol: 1, features: missing('create.logFile') })
    const b = core(w)
    const e = await reject(b.createSession('a', { argv: ['sh'], transcript: { file: '/t/a.txt', format: 'rendered' } }))
    expect((e as CapabilityUnsupportedError).missing).toEqual(['transcript.atCreate.rendered'])
    // raw at create is never offered on ConPTY (would lose the first output)
    const e2 = await reject(core(fakeWire()).createSession('a', { argv: ['sh'], transcript: { file: '/t/a.raw', format: 'raw' } }))
    expect((e2 as CapabilityUnsupportedError).missing).toEqual(['transcript.atCreate.raw'])
    expect(w.sessions.size).toBe(0)
  })

  it('capture joinWrapped / ansi+history / transcripts / raw watch', async () => {
    const w = fakeWire({ protocol: 1, features: [] })
    const b = core(w)
    await w.create('ist--a', { command: 'sh' })
    expect(await reject(b.capture('a', { joinWrapped: true }))).toBeInstanceOf(CapabilityUnsupportedError)
    const e = await reject(b.capture('a', { ansi: true, history: 10 }))
    expect((e as CapabilityUnsupportedError).missing).toEqual(['daemon:capture.ansiLines'])
    // contract violations are never swallowed by onError
    expect(await reject(b.capture('a', { joinWrapped: true, onError: 'empty' }))).toBeInstanceOf(CapabilityUnsupportedError)
    expect(await reject(b.startTranscript('a', { file: '/t/x', format: 'raw' }))).toBeInstanceOf(CapabilityUnsupportedError)
    expect(await reject(b.stopTranscript('a'))).toBeInstanceOf(CapabilityUnsupportedError)
    expect(() => b.watch('a', () => {}, { mode: 'raw' })).toThrow(CapabilityUnsupportedError) // connected → sync
    expect(w.calls.filter(([op]) => ['capture', 'logStart', 'logStop', 'subscribe'].includes(op))).toEqual([])
  })
})

describe('ConPtyCore — lifecycle', () => {
  it('createSession: namespace, env = client env + spec.env + marker, size/cwd/logFile on the wire', async () => {
    const w = fakeWire()
    const b = core(w)
    process.env.TB_CONPTY_TEST = 'from-client'
    try {
      const d = await b.createSession('w1', {
        argv: ['node', '-e', 'x; y'],
        env: { A: '1', TB_CONPTY_TEST: 'override' },
        cwd: '/work',
        size: { cols: 120, rows: 40 },
        transcript: { file: '/logs/w1.txt', format: 'rendered' },
      })
      expect(d).toEqual({ name: 'w1', createdAt: '2026-10-31T00:00:00.000Z', pid: 4242, cwd: '/work', currentCommand: null, size: { cols: 120, rows: 40 }, paneCount: 1 })
    } finally {
      delete process.env.TB_CONPTY_TEST
    }
    const [, name, o] = w.calls.find(([op]) => op === 'create')! as [string, string, Record<string, unknown> & { env: Record<string, string> }]
    expect(name).toBe('ist--w1')
    expect(o.command).toBe('node') // linux: no where.exe resolution
    expect(o.args).toEqual(['-e', 'x; y'])
    expect({ cwd: o.cwd, cols: o.cols, rows: o.rows, logFile: o.logFile }).toEqual({ cwd: '/work', cols: 120, rows: 40, logFile: '/logs/w1.txt' })
    expect(o.env.A).toBe('1')
    expect(o.env.TB_CONPTY_TEST).toBe('override')
    expect(o.env.IST_SESSION_NAME).toBe('ist--w1')
    expect(o.env.PATH).toBe(process.env.PATH)
  })

  it('createSession without spec.cwd sends the CLIENT cwd (tmux semantics) — per session, at create time', async () => {
    const w = fakeWire()
    const b = core(w)
    const spy = vi.spyOn(process, 'cwd')
    try {
      spy.mockReturnValue('/ws/first')
      const d1 = await b.createSession('c1', { argv: ['bash'] })
      spy.mockReturnValue('/ws/second')
      const d2 = await b.createSession('c2', { argv: ['bash'] })
      expect([d1.cwd, d2.cwd]).toEqual(['/ws/first', '/ws/second'])
    } finally {
      spy.mockRestore()
    }
    const creates = w.calls.filter(([op]) => op === 'create') as Array<[string, string, { cwd?: string }]>
    expect(creates.map(([, n, o]) => [n, o.cwd])).toEqual([
      ['ist--c1', '/ws/first'],
      ['ist--c2', '/ws/second'],
    ])
  })

  it('validates the LaunchSpec before connecting', async () => {
    const w = fakeWire()
    const b = core(w)
    for (const bad of [{}, { argv: [] }, { argv: [''] }, { argv: ['sh'], shell: 'x' }, { argv: ['sh'], env: { 'A-B': '1' } }, { argv: ['sh'], size: { cols: 0, rows: 1 } }, { argv: ['sh'], transcript: { file: '/x' } }]) {
      expect(await reject(b.createSession('a', bad as never))).toBeInstanceOf(InvalidOptionError)
    }
    expect(await reject(b.createSession('a;b', { argv: ['sh'] }))).toBeInstanceOf(InvalidNameError)
    expect(w.calls).toEqual([])
  })

  it('title: create/rename forward the caller-formatted title verbatim; bad types rejected', async () => {
    const w = fakeWire()
    const b = core(w)
    await b.createSession('t', { argv: ['sh'], title: '✽ t' })
    expect((w.calls.find(([op]) => op === 'create')![2] as { title?: string }).title).toBe('✽ t')
    await b.createSession('u', { argv: ['sh'] })
    expect('title' in (w.calls.filter(([op]) => op === 'create')[1]![2] as object)).toBe(false)
    await b.renameSession('t', 't2', { title: '⬢ t2' })
    expect(w.calls.find(([op]) => op === 'rename')).toEqual(['rename', 'ist--t', 'ist--t2', undefined, '⬢ t2'])
    expect(await reject(b.createSession('v', { argv: ['sh'], title: 1 } as never))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.renameSession('t2', 't3', { title: 1 } as never))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.renameSession('t2', 't3', { bogus: 1 } as never))).toBeInstanceOf(InvalidOptionError)
  })

  it('attachInteractive passes title to the attach bridge (omitted → no title key)', async () => {
    const calls: Array<Record<string, unknown>> = []
    ;(globalThis as Record<string, unknown>).__v1AttachRec = (o: Record<string, unknown>) => calls.push(o)
    const fixture = 'data:text/javascript,export const attach = (o) => { globalThis.__v1AttachRec(o); return Promise.resolve("detach"); }'
    const w = fakeWire()
    const b = core(w, { attachModule: fixture })
    await b.createSession('at', { argv: ['sh'] })
    await b.attachInteractive('at', { title: '✽ at' })
    await b.attachInteractive('at')
    expect(calls[0]).toMatchObject({ name: 'ist--at', title: '✽ at' })
    expect('title' in calls[1]!).toBe(false)
    expect(await reject(b.attachInteractive('at', { bogus: 1 } as never))).toBeInstanceOf(InvalidOptionError)
    delete (globalThis as Record<string, unknown>).__v1AttachRec
  })

  it('has / list / info / rename / kill with typed errors and opt-ins', async () => {
    const w = fakeWire()
    const b = core(w)
    await b.createSession('a', { argv: ['sh'] })
    await w.create('other-x', { command: 'sh' }) // outside the namespace → invisible
    expect(await b.hasSession('a')).toBe(true)
    expect(await b.hasSession('zz')).toBe(false)
    expect((await b.listSessions()).map((s) => s.name)).toEqual(['a'])
    expect((await b.getSessionInfo('a'))?.paneCount).toBe(1)
    expect(await reject(b.getSessionInfo('zz'))).toBeInstanceOf(SessionNotFoundError)
    expect(await b.getSessionInfo('zz', { onError: 'null' })).toBeNull()
    await b.renameSession('a', 'b')
    expect(w.calls.find(([op]) => op === 'rename')).toEqual(['rename', 'ist--a', 'ist--b'])
    expect(await reject(b.killSession('a'))).toBeInstanceOf(SessionNotFoundError)
    await b.killSession('b')
    expect(await b.listSessions()).toEqual([])
  })

  it('daemon failures are CommandFailed; onError opt-ins swallow only execution results', async () => {
    const w = fakeWire()
    w.list = async () => {
      throw new Error('router crashed')
    }
    w.has = async () => {
      throw new Error('router crashed')
    }
    const b = core(w)
    expect(await reject(b.listSessions())).toBeInstanceOf(CommandFailedError)
    expect(await b.listSessions({ onError: 'empty' })).toEqual([])
    expect(await reject(b.hasSession('a'))).toBeInstanceOf(CommandFailedError) // G7: not folded into false
    expect(await b.hasSession('a', { onError: 'false' })).toBe(false)
    expect(await reject(b.listSessions({ onError: 'null' } as never))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.listSessions({ throwOnError: true } as never))).toBeInstanceOf(InvalidOptionError)
  })

  it('timeouts: a hung daemon op → TimeoutError; 0/negative timeouts rejected', async () => {
    const w = fakeWire()
    w.list = () => new Promise(() => {})
    const b = core(w)
    const e = await reject(b.listSessions({ timeoutMs: 50 }))
    expect(e).toBeInstanceOf(TimeoutError)
    expect(await reject(b.listSessions({ timeoutMs: 0 }))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.capture('a', { timeoutMs: -1 }))).toBeInstanceOf(InvalidOptionError)
  })
})

describe('ConPtyCore — identity', () => {
  it('currentSession trusts the marker (display); identifyProcess never does (decision 4: null)', async () => {
    const b = core(fakeWire())
    const prev = process.env.IST_SESSION_NAME
    process.env.IST_SESSION_NAME = 'ist--me'
    try {
      expect(await b.currentSession()).toBe('me')
      expect(await b.identifyProcess()).toBeNull()
      expect(await reject(b.identifyProcess(0))).toBeInstanceOf(InvalidOptionError)
    } finally {
      if (prev === undefined) delete process.env.IST_SESSION_NAME
      else process.env.IST_SESSION_NAME = prev
    }
  })
})

describe('ConPtyCore — input', () => {
  it('pasteText: newlines → CR, one bracketed write, submit = CR', async () => {
    const w = fakeWire()
    const b = core(w)
    await b.createSession('a', { argv: ['sh'] })
    w.calls.length = 0
    await b.pasteText('a', 'l1\nl2\r\nl3;', { submit: true })
    expect(sends(w)).toEqual([
      ['sendText', 'ist--a', 'l1\rl2\rl3;', { bracketed: true }],
      ['send', 'ist--a', '\r'],
    ])
  })

  it('typeText is a raw write (trailing ";" kept; key-like text not translated)', async () => {
    const w = fakeWire()
    const b = core(w)
    await b.createSession('a', { argv: ['sh'] })
    w.calls.length = 0
    await b.typeText('a', 'Enter;;')
    await b.typeText('a', '')
    expect(sends(w)).toEqual([['send', 'ist--a', 'Enter;;']])
  })

  it('pressKeys: validated first, then one asKeyName send per key', async () => {
    const w = fakeWire()
    const b = core(w)
    await b.createSession('a', { argv: ['sh'] })
    w.calls.length = 0
    expect(await reject(b.pressKeys('a', ['Down', 'NotAKey']))).toBeInstanceOf(InvalidOptionError)
    expect(sends(w)).toEqual([])
    await b.pressKeys('a', ['Down', 'C-c', ';'])
    expect(sends(w)).toEqual([
      ['send', 'ist--a', 'Down', { asKeyName: true }],
      ['send', 'ist--a', 'C-c', { asKeyName: true }],
      ['send', 'ist--a', ';', { asKeyName: true }],
    ])
    expect(await reject(b.pressKeys('zz', ['Enter']))).toBeInstanceOf(SessionNotFoundError)
  })
})

describe('ConPtyCore — observe', () => {
  it('capture maps history→lines, only sends set fields, default throws, onError empty opt-in', async () => {
    const w = fakeWire()
    const b = core(w)
    await b.createSession('a', { argv: ['sh'] })
    w.sessions.get('ist--a')!.screen = 'l1\nl2\n'
    const r = await b.capture('a', { history: 5, ansi: true, joinWrapped: true })
    expect(w.calls.filter(([op]) => op === 'capture').at(-1)).toEqual(['capture', 'ist--a', { lines: 5, ansi: true, joinWrapped: true }])
    expect(r.text).toBe('l1\nl2\n')
    expect(r.ansi).toContain('\x1b[1m')
    expect(r.lineCount).toBe(2)
    await b.capture('a')
    expect(w.calls.filter(([op]) => op === 'capture').at(-1)).toEqual(['capture', 'ist--a', {}])
    expect(await reject(b.capture('zz'))).toBeInstanceOf(SessionNotFoundError)
    expect((await b.capture('zz', { onError: 'empty' })).text).toBe('')
  })

  it('watch: mode required; screen polls and stops on error; raw subscribes and releases', async () => {
    const w = fakeWire()
    const b = core(w)
    await b.createSession('a', { argv: ['sh'] })
    expect(() => b.watch('a', () => {}, undefined as never)).toThrow(InvalidOptionError)
    expect(() => b.watch('a', () => {}, {} as never)).toThrow(InvalidOptionError)
    expect(() => b.watch('a;', () => {}, { mode: 'screen' })).toThrow(InvalidNameError)

    const seen: string[] = []
    w.sessions.get('ist--a')!.screen = 'one'
    const errs: Error[] = []
    const h = b.watch('a', (c) => seen.push(c), { mode: 'screen', intervalMs: 10, onError: (e) => errs.push(e) })
    await new Promise((r) => setTimeout(r, 40))
    w.sessions.get('ist--a')!.screen = 'two'
    await new Promise((r) => setTimeout(r, 40))
    w.sessions.delete('ist--a')
    await new Promise((r) => setTimeout(r, 40))
    h.stop()
    expect(seen).toEqual(['one', 'two'])
    expect(errs).toHaveLength(1)
    expect(errs[0]).toBeInstanceOf(SessionNotFoundError)

    await w.create('ist--r', { command: 'sh' })
    const chunks: string[] = []
    const ended: Error[] = []
    const hr = b.watch('r', (c) => chunks.push(c), { mode: 'raw', onError: (e) => ended.push(e) })
    await new Promise((r) => setTimeout(r, 10))
    w.emit('ist--r', 'abc')
    hr.stop()
    w.emit('ist--r', 'after-stop')
    await new Promise((r) => setTimeout(r, 10))
    expect(chunks).toEqual(['abc'])
    expect(w.calls.some(([op]) => op === 'unsubscribe')).toBe(true)
    expect(w.subs.size).toBe(0)

    const hr2 = b.watch('r', () => {}, { mode: 'raw', onError: (e) => ended.push(e) })
    await new Promise((r) => setTimeout(r, 10))
    w.exit('ist--r')
    expect(ended).toHaveLength(1)
    expect(ended[0]).toBeInstanceOf(SessionNotFoundError)
    hr2.stop()
  })

  it('raw watch before connect checks the capability after the handshake (onError)', async () => {
    const w = fakeWire({ protocol: 0, features: [] })
    const b = core(w)
    const errs: Error[] = []
    b.watch('a', () => {}, { mode: 'raw', onError: (e) => errs.push(e) })
    await new Promise((r) => setTimeout(r, 20))
    expect(errs[0]).toBeInstanceOf(CapabilityUnsupportedError)
    expect(w.calls.some(([op]) => op === 'subscribe')).toBe(false)
  })

  it('transcripts: format passed through; stop without format stops both', async () => {
    const w = fakeWire()
    const b = core(w)
    await b.createSession('a', { argv: ['sh'] })
    await b.startTranscript('a', { file: '/l/a.raw', format: 'raw' })
    await b.startTranscript('a', { file: '/l/a.txt', format: 'rendered' })
    await b.stopTranscript('a', { format: 'raw' })
    await b.stopTranscript('a')
    expect(w.calls.filter(([op]) => op.startsWith('log'))).toEqual([
      ['logStart', 'ist--a', '/l/a.raw', 'raw'],
      ['logStart', 'ist--a', '/l/a.txt', 'rendered'],
      ['logStop', 'ist--a', 'raw'],
      ['logStop', 'ist--a'],
    ])
    expect(await reject(b.startTranscript('a', { file: '/x' } as never))).toBeInstanceOf(InvalidOptionError)
    expect(await reject(b.startTranscript('zz', { file: '/x', format: 'raw' }))).toBeInstanceOf(SessionNotFoundError)
  })

  it('dispose closes the wire and resets to protocol 0', async () => {
    const w = fakeWire()
    const b = core(w)
    await b.connect()
    await b.dispose()
    expect(w.closed).toBe(true)
    expect(b.capabilities().input.bracketedPaste).toBe(false)
  })
})
