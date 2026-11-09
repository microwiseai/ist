import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHash } from 'crypto'

// Mock child_process so `from` detection never hits a real tmux.
vi.mock('child_process', () => ({
  execFileSync: vi.fn(() => 'tmux-sess\n'),
}))

// Let tests fake the parent's /proc/<ppid>/cmdline; everything else is the real fs.
const fakeCmdline: { value: string | null } = { value: null }
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>()
  return {
    ...real,
    readFileSync: ((p: any, ...rest: any[]) =>
      fakeCmdline.value !== null && p === `/proc/${process.ppid}/cmdline`
        ? fakeCmdline.value
        : (real.readFileSync as any)(p, ...rest)) as typeof real.readFileSync,
  }
})

import { scope, configure, filePath, extractTag, eventLog, _resetForTests, _primitive, _registerHostVersion, RETENTION_DAYS } from './index.js'

// Stand-ins for basic-messenger's tmux input primitives (same accounting, no tmux).
// The tmux/BasicSender integration tests stay in basic-messenger.
const run = async (to: string) => {
  if (to.includes('FAILME')) throw Object.assign(new Error('Command failed: tmux\nstderr junk'), { code: 1 })
}
const tmux = {
  sendKeys: (to: string, text: string, _o?: unknown) =>
    _primitive('send', to, (r) => { r.addText(text); r.addKeys('Enter') }, () => run(to)),
  sendText: (to: string, text: string) => _primitive('send', to, (r) => r.addText(text), () => run(to)),
  sendKey: (to: string, key: string) => _primitive('key', to, (r) => r.addKeys(key), () => run(to)),
  sendEnter: (to: string) => _primitive('key', to, (r) => r.addKeys('Enter'), () => run(to)),
  sendEscape: (to: string) => _primitive('key', to, (r) => r.addKeys('Escape'), () => run(to)),
}

// Stand-in mirroring basic-messenger BasicSender.send's scope usage (src/sender.ts).
class BasicSender {
  resolver = { resolve: async (_t: string): Promise<{ name: string; tmuxSession: string } | null> => null }
  async send(target: string, message: string, options?: { postPasteDelay?: number; kind?: string }) {
    return scope({ event: 'send', via: 'lib', to: target }, async (rec) => {
      if (options?.kind != null) rec.set({ kind: options.kind })
      try {
        const session = await this.resolver.resolve(target)
        if (!session) { rec.fail('no-session'); return { success: false } }
        if (session.tmuxSession !== target) rec.set({ toTmux: session.tmuxSession })
        await tmux.sendKeys(session.tmuxSession, message)
        return { success: true }
      } catch (error) {
        rec.fail(eventLog.reasonOf(error))
        return { success: false }
      }
    })
  }
}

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
  fakeCmdline.value = null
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
    expect(l.ver).toBeNull() // no host registered
    expect(l.evVer).toMatch(/^\d+\.\d+\.\d+/)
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

  it('throw: ok:false + reason, error rethrown', async () => {
    const err = Object.assign(new Error('boom\nsecond line'), { code: 'EBOOM' })
    await expect(scope({ event: 'send', to: 'w1' }, () => { throw err })).rejects.toBe(err)
    const ls = lines()
    expect(ls).toHaveLength(1)
    expect(ls[0]).toMatchObject({ ok: false, reason: 'error:EBOOM boom', via: 'lib' })
  })

  it('rec.fail / rec.succeed', async () => {
    await scope({ event: 'send', to: 'w1' }, (rec) => rec.fail('delivery_unconfirmed'))
    await scope({ event: 'send', to: 'w1' }, (rec) => { rec.fail('x'); rec.succeed() })
    const ls = lines()
    expect(ls[0]).toMatchObject({ ok: false, reason: 'delivery_unconfirmed' })
    expect(ls[1].ok).toBe(true)
    expect(ls[1].reason).toBeUndefined()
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

describe('from / caller resolution', () => {
  it('configure() → env → tmux (cached) → null', async () => {
    const cp = await import('child_process')
    await scope({ event: 'send', to: 'a' }, () => {})
    process.env.TMUX = '/tmp/tmux-1/default,1,0'
    _resetForTests()
    await scope({ event: 'send', to: 'a' }, () => {})
    await scope({ event: 'send', to: 'a' }, () => {})
    expect((cp.execFileSync as any).mock.calls.length).toBe(1) // cached per process
    process.env.IST_MESSENGER_FROM = 'envsess'
    await scope({ event: 'send', to: 'a' }, () => {})
    configure({ caller: 'smon', from: 'cfgsess' })
    await scope({ event: 'send', to: 'a' }, () => {})
    await scope({ event: 'send', to: 'a', from: 'ctxsess', caller: 'ctxcaller' }, () => {})
    const ls = lines()
    expect(ls.map((l) => [l.from, l.fromSrc, l.caller, l.callerSrc])).toEqual([
      [null, null, null, null],
      ['tmux-sess', 'tmux', null, null],
      ['tmux-sess', 'tmux', null, null],
      ['envsess', 'env', null, null],
      ['cfgsess', 'option', 'smon', 'config'],
      ['ctxsess', 'option', 'ctxcaller', 'option'],
    ])
  })

  it('caller: env IST_MESSENGER_CALLER, then parent cmdline @ist/<pkg>@<ver>', async () => {
    const { mkdirSync } = await import('fs')
    const pkgDir = join(dir, '..', 'g', 'lib', 'node_modules', '@ist', 'session-monitor')
    mkdirSync(join(pkgDir, 'dist'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@ist/session-monitor', version: '1.4.2' }))
    fakeCmdline.value = ['node', join(pkgDir, 'dist', 'daemon.js'), '--watch', ''].join('\0')
    await scope({ event: 'key', to: 'w' }, () => {})
    process.env.IST_MESSENGER_CALLER = 'envcaller'
    await scope({ event: 'key', to: 'w' }, () => {})
    // unknown parent → null (fresh cache)
    delete process.env.IST_MESSENGER_CALLER
    fakeCmdline.value = 'bash\0-l\0'
    _resetForTests()
    await scope({ event: 'key', to: 'w' }, () => {})
    expect(lines().map((l) => [l.caller, l.callerSrc])).toEqual([
      ['session-monitor@1.4.2', 'parent'],
      ['envcaller', 'env'],
      [null, null],
    ])
  })

  it('caller: explicit ctx.callerSrc key (incl. null) is used as-is, no fallback', async () => {
    process.env.IST_MESSENGER_CALLER = 'envcaller'
    configure({ caller: 'cfg' })
    await scope({ event: 'send', to: 'w', caller: 'imessenger', callerSrc: 'flag' }, () => {})
    await scope({ event: 'send', to: 'w', callerSrc: null }, () => {})
    await scope({ event: 'send', to: 'w', caller: 'x', callerSrc: null }, () => {})
    await scope({ event: 'send', to: 'w', caller: undefined, callerSrc: 'env' }, () => {})
    await scope({ event: 'send', to: 'w', caller: 'opt' }, () => {}) // key absent → order
    await scope({ event: 'send', to: 'w' }, () => {})
    // nested inner ctx is ignored; outer one decides
    await scope({ event: 'send', to: 'w', caller: 'outer', callerSrc: 'flag' }, () =>
      scope({ event: 'send', to: 'w', caller: 'inner', callerSrc: 'option' }, () => {}))
    const ls = lines()
    expect(ls.map((l) => [l.caller, l.callerSrc])).toEqual([
      ['imessenger', 'flag'],
      [null, null],
      ['x', null],
      [null, 'env'],
      ['opt', 'option'],
      ['cfg', 'config'],
      ['outer', 'flag'],
    ])
    expect(Object.keys(ls[0]).filter((k) => k === 'callerSrc')).toHaveLength(1)
  })

  it('caller: self argv beats parent; basic-messenger / messenger-events and test runners excluded', async () => {
    const { mkdirSync } = await import('fs')
    const nm = join(dir, '..', 'g', 'node_modules', '@ist')
    for (const [p, v] of [['messenger-cli', '0.9.0'], ['session-monitor', '1.4.2'], ['basic-messenger', '0.3.0'], ['messenger-events', '0.1.0']]) {
      mkdirSync(join(nm, p, 'dist'), { recursive: true })
      writeFileSync(join(nm, p, 'package.json'), JSON.stringify({ version: v }))
    }
    // pure matcher
    expect(eventLog.guessIstCaller(['node', join(nm, 'messenger-cli', 'dist', 'cli.js')])).toBe('messenger-cli@0.9.0')
    expect(eventLog.guessIstCaller([join(nm, 'basic-messenger', 'dist', 'index.js')])).toBeNull()
    expect(eventLog.guessIstCaller([join(nm, 'messenger-events', 'dist', 'index.js')])).toBeNull()
    expect(
      eventLog.guessIstCaller([join(nm, 'messenger-cli', 'node_modules', '@ist', 'basic-messenger', 'node_modules', '@ist', 'messenger-events', 'dist', 'x.js')])
    ).toBe('messenger-cli@0.9.0')
    // nested: lib inside a CLI → the CLI
    expect(
      eventLog.guessIstCaller([join(nm, 'messenger-cli', 'node_modules', '@ist', 'basic-messenger', 'dist', 'x.js')])
    ).toBe('messenger-cli@0.9.0')
    expect(eventLog.guessIstCaller([join(nm, 'session-monitor', 'node_modules', 'vitest', 'vitest.mjs')])).toBeNull()
    expect(eventLog.guessIstCaller([join(nm, 'session-monitor', 'node_modules', '.bin', 'vitest')])).toBeNull()

    // self argv wins over parent cmdline
    fakeCmdline.value = ['node', join(nm, 'session-monitor', 'dist', 'd.js')].join('\0')
    const savedArgv = process.argv
    process.argv = ['node', join(nm, 'messenger-cli', 'dist', 'cli.js'), 'send']
    try {
      _resetForTests()
      await scope({ event: 'send', to: 'w' }, () => {})
      process.argv = ['node', join(nm, 'basic-messenger', 'dist', 'index.js')]
      _resetForTests()
      await scope({ event: 'send', to: 'w' }, () => {})
    } finally {
      process.argv = savedArgv
    }
    expect(lines().map((l) => [l.caller, l.callerSrc])).toEqual([
      ['messenger-cli@0.9.0', 'self'],
      ['session-monitor@1.4.2', 'parent'],
    ])
  })
})

describe('session-name normalization (known prefixes)', () => {
  it('from: tmux/env/flag stripped of ist--/logsession-, original kept in fromTmux', async () => {
    const cp = await import('child_process')
    ;(cp.execFileSync as any).mockReturnValueOnce('ist--msg-mgr\n')
    process.env.TMUX = '/tmp/tmux-1/default,1,0'
    await scope({ event: 'send', to: 'w' }, () => {})
    process.env.IST_MESSENGER_FROM = 'logsession-stats'
    await scope({ event: 'send', to: 'w' }, () => {})
    await scope({ event: 'send', to: 'w', from: 'mgr', fromSrc: 'flag' }, () => {})
    await scope({ event: 'send', to: 'w', from: 'ist--mgr', fromSrc: 'flag' }, () => {})
    await scope({ event: 'send', to: 'w', from: 'ist--', fromSrc: 'flag' }, () => {}) // bare prefix kept
    const ls = lines()
    expect(ls.map((l) => [l.from, l.fromSrc, l.fromTmux])).toEqual([
      ['msg-mgr', 'tmux', 'ist--msg-mgr'],
      ['stats', 'env', 'logsession-stats'],
      ['mgr', 'flag', undefined],
      ['mgr', 'flag', 'ist--mgr'],
      ['ist--', 'flag', undefined],
    ])
    expect('fromTmux' in ls[2]).toBe(false)
  })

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
  it('extractTag rules', () => {
    expect(extractTag('[smon] ESCALATE worker stuck')).toBe('smon:escalate')
    expect(extractTag('[IDLE] x')).toBe('idle')
    expect(extractTag('[from stats-mgr] 요청')).toBe('from')
    expect(extractTag('[COMPLETE] Task done')).toBe('complete')
    expect(extractTag('[smon] APPROVE: y')).toBe('smon:approve')
    expect(extractTag('  [msg-mgr] 작업')).toBe('msg-mgr')
    expect(extractTag('[Smon_X] A thing')).toBe('smonx')
    expect(extractTag('[' + 'a'.repeat(60) + ']')).toHaveLength(40)
    expect(extractTag('no tag [x]')).toBeNull()
    expect(extractTag('[] x')).toBeNull()
  })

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

  it('placeholder result fields via rec.set', async () => {
    await scope({ event: 'send', via: 'cli', to: 'w' }, (rec) =>
      rec.set({ stage: 'sent', attempts: 2, holds: 1, dialog: false, expect: '❯', expectMatched: true })
    )
    expect(lines()[0]).toMatchObject({ stage: 'sent', attempts: 2, holds: 1, dialog: false, expect: '❯', expectMatched: true })
  })
})

describe('env switches', () => {
  it('IST_MESSENGER_EVENTLOG=0 writes nothing', async () => {
    process.env.IST_MESSENGER_EVENTLOG = '0'
    await scope({ event: 'send', to: 'w1' }, () => tmux.sendText('w1', 'x'))
    await tmux.sendKey('w1', 'y')
    expect(existsSync(dir)).toBe(false)
  })

  it('IST_MESSENGER_EVENTLOG_BODY=1 is ignored: body is never stored (removed in 0.1.0)', async () => {
    process.env.IST_MESSENGER_EVENTLOG_BODY = '1'
    await tmux.sendText('w1', 'secret-one')
    await scope({ event: 'send', to: 'w1', body: 'secret-two' }, (rec) => {
      rec.set({ body: 'secret-three' })
      rec.addText('secret-four')
    })
    const ls = lines()
    expect(ls).toHaveLength(2)
    for (const l of ls) expect('body' in l).toBe(false)
    expect(JSON.stringify(ls)).not.toContain('secret')
    expect(ls[0]).toMatchObject({ len: 10, sha12: sha12('secret-one') })
  })

  it('ver = registered host version (lazy, once); evVer = this package', async () => {
    let calls = 0
    _registerHostVersion(() => { calls++; return '9.9.9' })
    await scope({ event: 'send', to: 'w1' }, () => {})
    await scope({ event: 'send', to: 'w1' }, () => {})
    _registerHostVersion(() => { throw new Error('x') })
    await scope({ event: 'send', to: 'w1' }, () => {})
    _registerHostVersion(null)
    const ls = lines()
    expect(ls.map((l) => l.ver)).toEqual(['9.9.9', '9.9.9', null])
    expect(calls).toBe(1)
    expect(ls[0].evVer).toBe(JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8')).version)
  })
})

describe('retention + write failures', () => {
  it('deletes *.jsonl older than 120 days once per day', async () => {
    const { mkdirSync } = await import('fs')
    mkdirSync(dir, { recursive: true })
    const day = (n: number) => new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10)
    const old = `${day(RETENTION_DAYS + 5)}.jsonl`
    const keep = `${day(RETENTION_DAYS - 5)}.jsonl`
    writeFileSync(join(dir, old), '{}\n')
    writeFileSync(join(dir, keep), '{}\n')
    writeFileSync(join(dir, 'notes.txt'), 'x')
    await scope({ event: 'send', to: 'a' }, () => {})
    let names = readdirSync(dir)
    expect(names).not.toContain(old)
    expect(names).toContain(keep)
    expect(names).toContain('notes.txt')
    expect(readFileSync(join(dir, '.last-cleanup'), 'utf-8').trim()).toBe(day(0))
    // marker present → a fresh process does not rescan today
    writeFileSync(join(dir, old), '{}\n')
    _resetForTests()
    await scope({ event: 'send', to: 'a' }, () => {})
    names = readdirSync(dir)
    expect(names).toContain(old)
  })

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
