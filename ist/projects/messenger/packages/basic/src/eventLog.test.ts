import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHash } from 'crypto'

// Mock child_process so tmux primitives never hit a real tmux.
vi.mock('child_process', () => ({
  execFileSync: vi.fn(() => 'tmux-sess\n'),
}))

import { scope, filePath, eventLog, _resetForTests, RETENTION_DAYS } from './eventLog.js'
import * as index from './index.js'
import { DEFAULT_PREFIXES, stripKnownPrefix } from './prefixes.js'
import * as tmux from './tmux.js'
import { BasicSender } from './sender.js'

// Executor seam (0.5.0): the backend's tmux calls (runArgv) never hit a real tmux.
tmux._setExecutorForTests({
  async runArgv(_file: string, args: string[]) {
    if (args.some((a) => a.includes('FAILME'))) {
      throw Object.assign(new Error('Command failed: tmux\nstderr junk'), { code: 1 })
    }
    return { stdout: '', stderr: '' }
  },
})

let dir: string
const ENV_KEYS = ['IST_MESSENGER_EVENTLOG', 'IST_MESSENGER_EVENTLOG_DIR', 'IST_MESSENGER_EVENTLOG_BODY', 'IST_MESSENGER_FROM', 'IST_MESSENGER_CALLER', 'TMUX']
let savedEnv: Record<string, string | undefined>

function lines(): any[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => readFileSync(join(dir, f), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
}
const sha12 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12)

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
  dir = join(mkdtempSync(join(tmpdir(), 'evlog-')), 'logs')
  process.env.IST_MESSENGER_EVENTLOG_DIR = dir
  _resetForTests()
})
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  rmSync(join(dir, '..'), { recursive: true, force: true })
})

describe('scope', () => {
  it('writes exactly one line with core fields', async () => {
    const r = await scope({ event: 'send', via: 'cli', caller: 'imessenger', from: 'mgr', fromSrc: 'flag', to: 'w1', extraField: 7 }, async (rec) => {
      await tmux.sendKeys('w1', 'hello', { postPasteDelay: 0 })
      rec.set({ delivered: true, v: 999 }) // reserved key ignored
      return 42
    })
    expect(r).toBe(42)
    const ls = lines()
    expect(ls).toHaveLength(1)
    const l = ls[0]
    expect(l).toMatchObject({
      v: 1, event: 'send', via: 'cli', caller: 'imessenger', from: 'mgr', fromSrc: 'flag', to: 'w1',
      ok: true, pid: process.pid, ppid: process.ppid, len: 5, sha12: sha12('hello'), keys: ['Enter'],
      extraField: 7, delivered: true,
    })
    expect(l.reason).toBeUndefined()
    expect(l.body).toBeUndefined()
    expect(typeof l.durMs).toBe('number')
    expect(l.ver).toMatch(/^\d+\.\d+\.\d+/)
    expect(new Date(l.ts).toISOString()).toBe(l.ts)
    expect(filePath(new Date(l.ts))).toContain(l.ts.slice(0, 10) + '.jsonl')
  })

  it('accumulates multiple primitives into one line', async () => {
    await scope({ event: 'approve', via: 'cli', to: 'w1' }, async () => {
      await tmux.sendText('w1', 'ab')
      await tmux.sendText('w1', 'cd')
      await tmux.sendKey('w1', 'y')
      await tmux.sendEnter('w1')
      await tmux.sendEscape('w1')
    })
    const ls = lines()
    expect(ls).toHaveLength(1)
    expect(ls[0]).toMatchObject({ event: 'approve', len: 4, sha12: sha12('abcd'), keys: ['y', 'Enter', 'Escape'] })
  })

  it('nested scopes: only the outer one is recorded, inner rec is the outer rec', async () => {
    await scope({ event: 'cancel', via: 'cli', to: 'w1' }, async (outer) => {
      await scope({ event: 'send', via: 'lib', to: 'zzz' }, async (inner) => {
        expect(inner).toBe(outer)
        inner.set({ innerMark: 1 })
        await tmux.sendEscape('w1')
      })
    })
    const ls = lines()
    expect(ls).toHaveLength(1)
    expect(ls[0]).toMatchObject({ event: 'cancel', via: 'cli', to: 'w1', keys: ['Escape'], innerMark: 1 })
  })

  it('primitive failure inside scope marks the scope failed', async () => {
    await expect(scope({ event: 'key', via: 'cli', to: 'FAILME' }, () => tmux.sendKey('FAILME', 'y'))).rejects.toThrow()
    expect(lines()[0]).toMatchObject({ ok: false, reason: 'error:1 Command failed: tmux', keys: ['y'] })
  })
})

describe('primitives outside a scope', () => {
  it('one via:lib line per call', async () => {
    await tmux.sendKey('w1', 'C-c')
    await tmux.sendKeys('w2', 'hi', { postPasteDelay: 0 })
    const ls = lines()
    expect(ls).toHaveLength(2)
    expect(ls[0]).toMatchObject({ event: 'key', via: 'lib', to: 'w1', keys: ['C-c'], caller: null, ok: true })
    expect(ls[0].len).toBeUndefined()
    expect(ls[1]).toMatchObject({ event: 'send', via: 'lib', to: 'w2', len: 2, keys: ['Enter'] })
  })

  it('failure is recorded and rethrown', async () => {
    await expect(tmux.sendEnter('FAILME')).rejects.toThrow()
    expect(lines()[0]).toMatchObject({ event: 'key', ok: false, to: 'FAILME' })
  })

  it('BasicSender.send = one line (no-session / error / success)', async () => {
    const s = new BasicSender()
    ;(s.resolver as any).resolve = async (t: string) => (t === 'w1' ? { name: 'w1', tmuxSession: 'ist--w1' } : null)
    expect((await s.send('nope', 'x')).success).toBe(false)
    expect((await s.send('w1', 'msg', { postPasteDelay: 0 })).success).toBe(true)
    ;(s.resolver as any).resolve = async () => { throw new Error('registry broken\nmore') }
    expect((await s.send('w1', 'x')).success).toBe(false)
    const ls = lines()
    expect(ls).toHaveLength(3)
    expect(ls[2]).toMatchObject({ ok: false, reason: 'error:registry broken' })
    expect(ls[0]).toMatchObject({ event: 'send', via: 'lib', to: 'nope', ok: false, reason: 'no-session' })
    expect(ls[1]).toMatchObject({ event: 'send', to: 'w1', toTmux: 'ist--w1', ok: true, len: 3, keys: ['Enter'] })
  })
})

describe('session-name normalization (known prefixes)', () => {
  it('to: stripped, original in toTmux (primitives, scopes, BasicSender consistent)', async () => {
    await tmux.sendKey('ist--w1', 'y')
    await tmux.sendKey('plain', 'y')
    await scope({ event: 'approve', via: 'cli', to: 'logsession-w2' }, () => {})
    const s = new BasicSender()
    ;(s.resolver as any).resolve = async (t: string) => ({ name: 'w1', tmuxSession: t.startsWith('ist--') ? t : 'ist--' + t })
    await s.send('w1', 'a', { postPasteDelay: 0 })
    await s.send('ist--w1', 'a', { postPasteDelay: 0 })
    const ls = lines()
    expect(ls.map((l) => [l.to, l.toTmux])).toEqual([
      ['w1', 'ist--w1'],
      ['plain', undefined],
      ['w2', 'logsession-w2'],
      ['w1', 'ist--w1'],
      ['w1', 'ist--w1'],
    ])
    expect('toTmux' in ls[1]).toBe(false)
  })
})

describe('kind / tag', () => {
  it('auto tag on text lines; explicit kind suppresses tag; body still not stored', async () => {
    await tmux.sendKeys('w', '[smon] ESCALATE secret text', { postPasteDelay: 0 })
    await tmux.sendText('w', 'plain')
    await scope({ event: 'send', via: 'cli', to: 'w', kind: 'instruction' }, () => tmux.sendText('w', '[IDLE] x'))
    const s = new BasicSender()
    ;(s.resolver as any).resolve = async () => ({ name: 'w', tmuxSession: 'w' })
    await s.send('w', '[IDLE] y', { postPasteDelay: 0, kind: 'nudge' })
    await tmux.sendKey('w', 'y')
    const ls = lines()
    expect(ls[0].tag).toBe('smon:escalate')
    expect(ls[1].tag).toBeNull()
    expect(ls[2].kind).toBe('instruction')
    expect('tag' in ls[2]).toBe(false)
    expect(ls[3].kind).toBe('nudge')
    expect('tag' in ls[4]).toBe(false) // key-only line
    expect(JSON.stringify(ls)).not.toContain('secret')
  })
})

describe('env switches', () => {
  it('IST_MESSENGER_EVENTLOG=0 writes nothing', async () => {
    process.env.IST_MESSENGER_EVENTLOG = '0'
    await scope({ event: 'send', to: 'w1' }, () => tmux.sendText('w1', 'x'))
    await tmux.sendKey('w1', 'y')
    expect(existsSync(dir)).toBe(false)
  })

  it('IST_MESSENGER_EVENTLOG_BODY=1 is ignored since 0.4.0: body never stored', async () => {
    process.env.IST_MESSENGER_EVENTLOG_BODY = '1'
    await tmux.sendKeys('w1', 'secret-a', { postPasteDelay: 0 })
    const s = new BasicSender()
    ;(s.resolver as any).resolve = async () => ({ name: 'w1', tmuxSession: 'w1' })
    await s.send('w1', 'secret-b', { postPasteDelay: 0 })
    const ls = lines()
    expect(ls).toHaveLength(2)
    for (const l of ls) expect('body' in l).toBe(false)
    expect(JSON.stringify(ls)).not.toContain('secret')
  })
})

describe('write failures', () => {
  it('unwritable log dir never affects the call', async () => {
    const base = join(dir, '..')
    const file = join(base, 'not-a-dir')
    writeFileSync(file, 'x')
    process.env.IST_MESSENGER_EVENTLOG_DIR = join(file, 'sub')
    await expect(scope({ event: 'send', to: 'a' }, () => 'ok')).resolves.toBe('ok')
    await expect(tmux.sendKey('w1', 'y')).resolves.toBeUndefined()
    const err = new Error('orig')
    await expect(scope({ event: 'send', to: 'a' }, () => { throw err })).rejects.toBe(err)
  })
})

describe('0.4.0 shim: re-exports @ist/messenger-events, backward compatible', () => {
  it('eventLog facade + named exports + prefixes are the messenger-events ones', async () => {
    const ev = await import('@ist/messenger-events')
    expect(index.eventLog).toBe(ev.eventLog)
    expect(eventLog).toBe(ev.eventLog)
    for (const k of ['configure', 'scope', 'current', 'filePath', 'logDir', 'reasonOf', 'extractTag', 'guessIstCaller', 'RETENTION_DAYS'] as const) {
      expect(eventLog[k]).toBeDefined()
    }
    expect(scope).toBe(ev.scope)
    expect(RETENTION_DAYS).toBe(120)
    expect(stripKnownPrefix).toBe(ev.stripKnownPrefix)
    expect(DEFAULT_PREFIXES).toEqual(['ist--', 'logsession-'])
    expect(stripKnownPrefix('ist--msg-mgr')).toBe('msg-mgr')
  })

  it('ver = @ist/basic-messenger version (registered host); evVer = messenger-events version', async () => {
    await tmux.sendKey('w1', 'y')
    const l = lines()[0]
    const own = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8')).version
    const evPkg = JSON.parse(readFileSync(join(__dirname, '..', 'node_modules', '@ist', 'messenger-events', 'package.json'), 'utf-8')).version
    expect(l.ver).toBe(own)
    expect(l.evVer).toBe(evPkg)
  })
})
