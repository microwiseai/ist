/** v1 stage 1: contract checks (keys, timeouts, names, capabilities, key names) + error taxonomy. */
import { describe, it, expect } from 'vitest'
import {
  CAPABILITY_PATHS,
  KEY_NAMES,
  assertCapabilities,
  checkKeyName,
  checkKeys,
  checkTimeout,
  createNamer,
  hasCapability,
  resolveTimeouts,
} from './validate.js'
import {
  CapabilityUnsupportedError,
  CommandFailedError,
  InvalidNameError,
  InvalidOptionError,
  ServerUnavailableError,
  SessionNotFoundError,
  TerminalError,
  TimeoutError,
  isSwallowable,
} from './errors.js'
import { DEFAULT_TIMEOUTS, type Capabilities } from './types.js'

const err = (f: () => unknown) => {
  try {
    f()
  } catch (e) {
    return e as any
  }
  throw new Error('expected a throw')
}

describe('errors', () => {
  it('all are TerminalError with a code; only execution results are swallowable', () => {
    const all = [
      new SessionNotFoundError('tmux', 's'),
      new ServerUnavailableError('tmux'),
      new TimeoutError('tmux', 'capture', 5000),
      new CommandFailedError('tmux', ['tmux', 'x'], 'boom'),
      new InvalidNameError('tmux', 'a b', 'chars'),
      new InvalidOptionError('tmux', 'capture', ['x']),
      new CapabilityUnsupportedError('tmux', ['watch.raw'], '0.5.0'),
    ]
    for (const e of all) expect(e).toBeInstanceOf(TerminalError)
    expect(all.map((e) => e.code)).toEqual(['SessionNotFound', 'ServerUnavailable', 'Timeout', 'CommandFailed', 'InvalidName', 'InvalidOption', 'CapabilityUnsupported'])
    expect(all.map(isSwallowable)).toEqual([true, true, true, true, false, false, false])
    expect(all[0].name).toBe('SessionNotFoundError')
  })
})

describe('checkKeys / timeouts', () => {
  const T = { a: true, b: true } as const
  it('unknown keys throw (all listed); undefined values ignored; non-objects rejected', () => {
    expect(() => checkKeys('tmux', 'w', { a: 1, b: undefined, z: undefined }, T)).not.toThrow()
    expect(() => checkKeys('tmux', 'w', undefined, T)).not.toThrow()
    const e = err(() => checkKeys('tmux', 'w', { a: 1, x: 1, y: 2 }, T))
    expect(e).toBeInstanceOf(InvalidOptionError)
    expect(e.keys).toEqual(['x', 'y'])
    expect(err(() => checkKeys('tmux', 'w', null, T))).toBeInstanceOf(InvalidOptionError)
    expect(err(() => checkKeys('tmux', 'w', 'x', T))).toBeInstanceOf(InvalidOptionError)
    expect(err(() => checkKeys('tmux', 'w', [], T))).toBeInstanceOf(InvalidOptionError)
  })

  it('timeouts: positive only — 0, negative, null, NaN, Infinity are InvalidOption (no unlimited mode)', () => {
    for (const ok of [1, 5000, 3_600_000, 0.5]) expect(() => checkTimeout('tmux', 'w', 'timeoutMs', ok)).not.toThrow()
    expect(() => checkTimeout('tmux', 'w', 'timeoutMs', undefined)).not.toThrow()
    for (const bad of [0, -1, null, NaN, Infinity, '5000']) {
      expect(err(() => checkTimeout('tmux', 'w', 'timeoutMs', bad)), String(bad)).toBeInstanceOf(InvalidOptionError)
    }
  })

  it('resolveTimeouts: defaults 5000/5000/15000, overrides validated, unknown keys rejected', () => {
    expect(resolveTimeouts('tmux', undefined)).toEqual({ query: 5000, input: 5000, lifecycle: 15000 })
    expect(DEFAULT_TIMEOUTS).toEqual({ query: 5000, input: 5000, lifecycle: 15000 })
    expect(resolveTimeouts('tmux', { query: 9000, lifecycle: undefined })).toEqual({ query: 9000, input: 5000, lifecycle: 15000 })
    expect(err(() => resolveTimeouts('tmux', { query: 0 }))).toBeInstanceOf(InvalidOptionError)
    expect(err(() => resolveTimeouts('tmux', { create: 1 } as never))).toBeInstanceOf(InvalidOptionError)
  })
})

describe('names (A8: current rules, one normalization point)', () => {
  it('namespace add/strip; already-namespaced input accepted; outside names → null', () => {
    const n = createNamer('tmux', 'ist--')
    expect(n.toBackend('foo')).toBe('ist--foo')
    expect(n.toBackend('ist--foo')).toBe('ist--foo') // 0.4 idempotent rule kept
    expect(n.fromBackend('ist--foo')).toBe('foo')
    expect(n.fromBackend('other')).toBeNull()
    expect(n.fromBackend('ist--')).toBeNull()
    const bare = createNamer('tmux', '')
    expect(bare.toBackend('ist-foo')).toBe('ist-foo') // loggable convention untouched
    expect(bare.fromBackend('anything')).toBe('anything')
  })

  it('grammar ^[A-Za-z0-9_-]{1,64}$ → InvalidName before execution (incl. "." which tmux rewrites)', () => {
    const n = createNamer('tmux', 'ist--')
    for (const ok of ['a', 'A-b_9', 'x'.repeat(64)]) expect(() => n.toBackend(ok)).not.toThrow()
    for (const bad of ['', 'a.b', 'a:b', 'a b', 'a;b', '$(id)', '=x', 'x'.repeat(65), 'é']) {
      expect(err(() => n.toBackend(bad)), JSON.stringify(bad)).toBeInstanceOf(InvalidNameError)
    }
    expect(err(() => n.toBackend(undefined as never))).toBeInstanceOf(InvalidNameError)
    expect(err(() => createNamer('tmux', 'bad ns'))).toBeInstanceOf(InvalidOptionError)
  })
})

describe('capabilities', () => {
  const caps: Capabilities = {
    interactiveAttach: true,
    input: { bracketedPaste: true, keyNames: true },
    capture: { ansi: true, joinWrapped: true, history: true },
    watch: { screen: true, raw: false },
    transcript: { raw: true, rendered: false, atCreate: { raw: true, rendered: false } },
    session: { rename: true },
    identity: { processTree: true },
  }
  it('every declared path resolves; unknown / non-leaf / prototype paths are unsupported', () => {
    for (const p of CAPABILITY_PATHS) expect(typeof hasCapability(caps, p)).toBe('boolean')
    expect(hasCapability(caps, 'input.bracketedPaste')).toBe(true)
    expect(hasCapability(caps, 'watch.raw')).toBe(false)
    for (const p of ['input', 'transcript.atCreate', 'nope', 'constructor', 'input.constructor', '']) expect(hasCapability(caps, p)).toBe(false)
  })
  it('assertCapabilities lists every missing path (deduped), unknown included', () => {
    expect(() => assertCapabilities('tmux', '0.5.0', caps, ['input.bracketedPaste', 'transcript.raw'])).not.toThrow()
    const e = err(() => assertCapabilities('tmux', '0.5.0', caps, ['watch.raw', 'future.thing', 'watch.raw', 'transcript.rendered']))
    expect(e).toBeInstanceOf(CapabilityUnsupportedError)
    expect(e.missing).toEqual(['watch.raw', 'future.thing', 'transcript.rendered'])
    expect(e.version).toBe('0.5.0')
  })
})

describe('key names', () => {
  it('named keys, modifiers, single printable characters accepted', () => {
    for (const k of ['Enter', 'escape', 'C-c', 'M-x', 'S-Up', 'C-M-Left', 'F12', 'KPEnter', 'a', 'Z', '1', ';', '/', 'é', '가', 'M-;']) {
      expect(() => checkKeyName('tmux', k), k).not.toThrow()
    }
  })
  it('text, empty, whitespace/control chars, unknown names → InvalidOption', () => {
    for (const k of ['', 'hello', 'Enterr', 'C-', ' ', '\n', '\x1b', 'C-ab', 'F13', 'a b']) {
      expect(err(() => checkKeyName('tmux', k)), JSON.stringify(k)).toBeInstanceOf(InvalidOptionError)
    }
  })
  it('parity: every named key is accepted by the ConPTY supervisor key table', async () => {
    const sup = (await import('@ist/conpty-supervisor')) as { keyNameToBytes: (k: string) => string }
    for (const k of KEY_NAMES) expect(() => sup.keyNameToBytes(k), k).not.toThrow()
  })
})
