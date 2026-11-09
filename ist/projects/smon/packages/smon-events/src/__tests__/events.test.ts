import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, promises as fsp, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KNOWN_EVENT_TYPES,
  createEventWriter,
  defaultDailyMaxBytes,
  fingerprintText,
  isEventType,
  resolveRetentionDays,
  listEscalations,
  parseEscalationFileName,
  pruneEvents,
  readEvents,
  readInstances,
  readLiveStates,
  LIVE_STALE_AFTER_MS,
  type SmonEvent,
} from '../index.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'smon-events-')) })
afterEach(() => {
  try { chmodSync(root, 0o700) } catch { /* */ }
  rmSync(root, { recursive: true, force: true })
})

const collect = async (it: AsyncIterable<SmonEvent>): Promise<SmonEvent[]> => {
  const out: SmonEvent[] = []
  for await (const e of it) out.push(e)
  return out
}
const lines = (p: string): any[] => readFileSync(p, 'utf-8').trim().split('\n').map((l) => JSON.parse(l))
const ID_RE = /^[0-9a-f]{16}-[0-9a-z]+$/

describe('writer', () => {
  it('writes envelope v/ts/type/pid into the UTC day file', async () => {
    const w = createEventWriter({ dir: root, pid: 42 })
    w.emit({ type: 'watch.stop', daemon: 42, ts: '2026-10-25T23:59:59.999Z' })
    w.emit({ type: 'prompt.closed', session: 'a', resolvedBy: 'smon', durationMs: 10, ts: '2026-10-26T00:00:00.000Z' })
    await w.flush()
    const d1 = lines(join(root, '2026-10-25.jsonl'))
    expect(d1).toEqual([{ v: 1, id: expect.stringMatching(ID_RE), ts: '2026-10-25T23:59:59.999Z', type: 'watch.stop', pid: 42, daemon: 42 }])
    expect(Object.keys(d1[0]).slice(0, 5)).toEqual(['v', 'id', 'ts', 'type', 'pid'])
    expect(lines(join(root, '2026-10-26.jsonl'))[0].type).toBe('prompt.closed')
    expect(w.stats()).toMatchObject({ written: 2, droppedQueue: 0, droppedError: 0, queued: 0 })
  })

  it('emit is synchronous and does no I/O before the next tick', () => {
    const w = createEventWriter({ dir: join(root, 'late') })
    w.emit({ type: 'watch.stop', daemon: 1 })
    expect(existsSync(join(root, 'late'))).toBe(false)
    expect(w.stats().queued).toBe(1)
  })

  it('never throws on an unwritable dir, bad input or cyclic payload', async () => {
    const ro = join(root, 'ro')
    mkdirSync(ro)
    chmodSync(ro, 0o500)
    const w = createEventWriter({ dir: join(ro, 'sub', 'events') })
    const cyc: any = { type: 'watch.stop', daemon: 1 }
    cyc.self = cyc // extra cyclic field is not in the allowlist → dropped, event kept
    expect(() => {
      w.emit({ type: 'watch.stop', daemon: 1 })
      w.emit(cyc)
      w.emit(null as any)
      w.emit({ type: 'watch.stop', daemon: 1, ts: 'not-a-date' } as any)
      w.closeSync()
    }).not.toThrow()
    await expect(w.flush()).resolves.toBeUndefined()
    await expect(w.close()).resolves.toBeUndefined()
    const s = w.stats()
    if (process.getuid?.() !== 0) {
      expect(s.written).toBe(0)
      expect(s.droppedError).toBe(2)
    }
    expect(s.droppedInvalid).toBe(2)
    // after close: counted, not queued
    w.emit({ type: 'watch.stop', daemon: 1 })
    expect(w.stats()).toMatchObject({ queued: 0, droppedClosed: 1 })
  })

  it('allowlist: unknown/missing type and bad required fields rejected; extra fields stripped', async () => {
    const w = createEventWriter({ dir: root, pid: 5 })
    w.emit({ type: 'future.thing', x: 1 })
    w.emit({ daemon: 1 })
    w.emit({ type: 'writer.dropped', reason: 'daily-cap', count: 1 }) // reserved
    w.emit({ type: 'prompt.closed', session: 'a', resolvedBy: 'smon' }) // missing durationMs
    w.emit({ type: 'watch.stop', daemon: '1' }) // mistyped required
    w.emit({ type: 'watch.stop', daemon: 1, pid: -3 }) // bad pid
    w.emit({
      type: 'watch.start', daemon: 9, sessions: ['w'], patterns: [], notify: null,
      selfWatch: { session: 'm', status: 'active', screen: 'SECRET' }, escalateTo: null,
      strategy: 7, command: 'rm -rf / SECRET', screen: 'SECRET', ts: '2026-10-25T01:00:00.000Z',
    } as any)
    w.emit({ type: 'prompt.closed', session: 'a', resolvedBy: 'smon', durationMs: 3, option: '2', body: 'SECRET', ts: '2026-10-25T02:00:00.000Z' } as any)
    await w.close()
    expect(w.stats()).toMatchObject({ droppedInvalid: 6, written: 2 })
    const raw = readFileSync(join(root, '2026-10-25.jsonl'), 'utf-8')
    expect(raw).not.toContain('SECRET')
    const id = expect.stringMatching(ID_RE)
    expect(lines(join(root, '2026-10-25.jsonl'))).toEqual([
      { v: 1, id, ts: '2026-10-25T01:00:00.000Z', type: 'watch.start', pid: 5, daemon: 9, sessions: ['w'], patterns: [], notify: null, selfWatch: { session: 'm', status: 'active' }, escalateTo: null },
      { v: 1, id, ts: '2026-10-25T02:00:00.000Z', type: 'prompt.closed', pid: 5, session: 'a', resolvedBy: 'smon', option: '2', durationMs: 3 },
    ])
  })

  it('escalation.delivery: allowlisted fields, delivery values validated', async () => {
    const w = createEventWriter({ dir: root, pid: 7 })
    const ts = '2026-10-25T03:00:00.000Z'
    w.emit({ type: 'escalation.delivery', session: 'w', role: 'primary', at: 1791624250000, from: null, to: 'queued', reason: 'SECRET', ts } as any)
    w.emit({ type: 'escalation.delivery', session: 'w', role: 'primary', at: 1791624250000, from: 'queued', to: 'delivered', ts })
    w.emit({ type: 'escalation.delivery', session: 'w', role: 'primary', at: 1791624250000, from: 'delivered', to: null, ts })
    w.emit({ type: 'escalation.delivery', session: 'w', role: 'primary', at: 1791624250000, from: 'queued', to: 'lost', ts } as any) // unknown value
    w.emit({ type: 'escalation.delivery', session: 'w', role: 'primary', at: 1.5, from: null, to: 'queued', ts } as any) // non-int at
    w.emit({ type: 'escalation.delivery', session: 'w', role: 'primary', from: null, to: 'queued', ts } as any) // missing at
    await w.close()
    expect(w.stats()).toMatchObject({ droppedInvalid: 3, written: 3 })
    const raw = readFileSync(join(root, '2026-10-25.jsonl'), 'utf-8')
    expect(raw).not.toContain('SECRET')
    const id = expect.stringMatching(ID_RE)
    const base = { v: 1, id, ts, type: 'escalation.delivery', pid: 7, session: 'w', role: 'primary', at: 1791624250000 }
    expect(lines(join(root, '2026-10-25.jsonl'))).toEqual([
      { ...base, from: null, to: 'queued' },
      { ...base, from: 'queued', to: 'delivered' },
      { ...base, from: 'delivered', to: null },
    ])
    expect(KNOWN_EVENT_TYPES).toContain('escalation.delivery')
  })

  it('ids are writer-owned, unique, and replace a caller id', async () => {
    const w = createEventWriter({ dir: root })
    for (let i = 0; i < 50; i++) w.emit({ type: 'watch.stop', daemon: i, id: 'mine', ts: '2026-10-25T01:00:00.000Z' } as any)
    await w.close()
    const ids = lines(join(root, '2026-10-25.jsonl')).map((l) => l.id)
    expect(new Set(ids).size).toBe(50)
    for (const id of ids) expect(id).toMatch(ID_RE)
    expect(ids).not.toContain('mine')
    const w2 = createEventWriter({ dir: join(root, 'b') })
    w2.emit({ type: 'watch.stop', daemon: 1, ts: '2026-10-25T01:00:00.000Z' })
    await w2.close()
    expect(lines(join(root, 'b', '2026-10-25.jsonl'))[0].id.slice(0, 16)).not.toBe(ids[0].slice(0, 16))
  })

  it('a throwing getter / proxy is counted as droppedInvalid', () => {
    const w = createEventWriter({ dir: root })
    const bad = { type: 'watch.stop', get daemon(): number { throw new Error('boom') } }
    const prox = new Proxy({}, { get() { throw new Error('boom') }, has() { throw new Error('boom') }, getOwnPropertyDescriptor() { throw new Error('boom') } })
    expect(() => { w.emit(bad as any); w.emit(prox as any) }).not.toThrow()
    expect(w.stats()).toMatchObject({ droppedInvalid: 2, droppedError: 0, queued: 0 })
  })

  it('closeSync takes over an in-flight batch whose append was not issued yet (written once)', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const orig = fsp.stat.bind(fsp)
    const spy = vi.spyOn(fsp, 'stat').mockImplementation((async (...a: Parameters<typeof fsp.stat>) => { await gate; return orig(...a) }) as typeof fsp.stat)
    try {
      const w = createEventWriter({ dir: root })
      for (let i = 0; i < 5; i++) w.emit({ type: 'watch.stop', daemon: i, ts: '2026-10-25T01:00:00.000Z' })
      while (spy.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 1))
      expect(w.stats().queued).toBe(0) // batch is in flight
      w.closeSync()
      release()
      await w.flush()
      const ls = lines(join(root, '2026-10-25.jsonl'))
      expect(ls.map((l) => l.daemon)).toEqual([0, 1, 2, 3, 4])
      expect(w.stats()).toMatchObject({ written: 5, droppedError: 0, droppedDailyCap: 0 })
    } finally {
      release()
      spy.mockRestore()
    }
  })

  it('closeSync re-writes a batch whose append was already issued (duplicate, never loss)', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    const orig = fsp.appendFile.bind(fsp)
    const spy = vi.spyOn(fsp, 'appendFile').mockImplementation((async (...a: Parameters<typeof fsp.appendFile>) => { await gate; return orig(...a) }) as typeof fsp.appendFile)
    try {
      // cap fits the batch exactly once: the re-write must not be cut by drain's reservation
      const w = createEventWriter({ dir: root, dailyMaxBytes: 400 }) // ~3 lines; 6 would not fit
      for (let i = 0; i < 3; i++) w.emit({ type: 'watch.stop', daemon: i, ts: '2026-10-25T01:00:00.000Z' })
      while (spy.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 1))
      w.closeSync()
      release()
      await w.flush()
      const raw = lines(join(root, '2026-10-25.jsonl'))
      expect(raw.filter((l) => l.type === 'watch.stop')).toHaveLength(6)
      expect(raw.filter((l) => l.type === 'writer.dropped')).toHaveLength(0)
      const evs = await collect(readEvents({ dir: root }))
      expect(evs.map((e: any) => e.daemon)).toEqual([0, 1, 2])
      expect(await collect(readEvents({ dir: root, dedupe: false }))).toHaveLength(6)
      expect(w.stats()).toMatchObject({ written: 6, droppedDailyCap: 0, droppedError: 0 })
    } finally {
      release()
      spy.mockRestore()
    }
  })

  describe('child process: exit → closeSync keeps every event', () => {
    const variants: [string, string][] = [
      ['sync exit', 'process.exit(0)'],
      ['1 setImmediate', 'setImmediate(() => process.exit(0))'],
      ['2 setImmediate', 'setImmediate(() => setImmediate(() => process.exit(0)))'],
      ['3 setImmediate', 'setImmediate(() => setImmediate(() => setImmediate(() => process.exit(0))))'],
      ['5ms', 'setTimeout(() => process.exit(0), 5)'],
    ]
    it.each(variants)('%s', async (_name, exitCode) => {
      const out = join(root, 'out')
      const script = join(root, 'probe.mjs')
      const src = new URL('../index.ts', import.meta.url).href
      // the package's sources import './x.js' — map them to .ts for --experimental-strip-types
      const hook = `export async function resolve(s, c, n) { try { return await n(s, c) } catch (e) { if (s.endsWith('.js')) return n(s.slice(0, -3) + '.ts', c); throw e } }`
      writeFileSync(script, [
        `import { register } from 'node:module'`,
        `register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(hook)}))`,
        `const { createEventWriter } = await import(${JSON.stringify(src)})`,
        `const w = createEventWriter({ dir: process.argv[2] })`,
        `process.on('exit', () => w.closeSync())`,
        `for (let i = 0; i < 200; i++) w.emit({ type: 'prompt.closed', session: 'w-' + i, resolvedBy: 'smon', durationMs: i, ts: '2026-10-25T10:00:00.000Z' })`,
        exitCode,
      ].join('\n'))
      const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', script, out], { encoding: 'utf8' })
      expect(r.stderr).toBe('')
      expect(r.status).toBe(0)
      const evs = await collect(readEvents({ dir: out }))
      expect(evs).toHaveLength(200)
      expect(new Set(evs.map((e: any) => e.session)).size).toBe(200)
      expect(new Set(evs.map((e) => e.id)).size).toBe(200)
    })
  })

  it('ts is normalized to ISO UTC ms', async () => {
    const w = createEventWriter({ dir: root })
    w.emit({ type: 'watch.stop', daemon: 1, ts: '2026-10-25T09:00:00+09:00' })
    await w.close()
    expect(lines(join(root, '2026-10-25.jsonl'))[0].ts).toBe('2026-10-25T00:00:00.000Z')
  })

  it('invalid maxQueue / dailyMaxBytes fall back to defaults', async () => {
    for (const bad of [NaN, Infinity, -Infinity, 0, -1, 1.5]) {
      const w = createEventWriter({ dir: root, maxQueue: bad, dailyMaxBytes: bad })
      for (let i = 0; i < 3; i++) w.emit({ type: 'watch.stop', daemon: 1, ts: '2026-10-25T01:00:00.000Z' })
      await w.close()
      expect(w.stats()).toMatchObject({ droppedQueue: 0, droppedDailyCap: 0, written: 3 })
    }
  })

  it('closeSync writes the queue synchronously, respects caps, no double write', async () => {
    const w = createEventWriter({ dir: root })
    w.emit({ type: 'watch.stop', daemon: 1, ts: '2026-10-25T01:00:00.000Z' })
    const p = w.flush() // drain scheduled / in flight
    w.emit({ type: 'watch.stop', daemon: 2, ts: '2026-10-25T01:00:00.000Z' })
    w.closeSync()
    await p
    await w.flush()
    const ds = lines(join(root, '2026-10-25.jsonl')).map((l) => l.daemon).sort()
    expect(ds).toEqual([1, 2])
    expect(w.stats()).toMatchObject({ written: 2, queued: 0 })
    w.emit({ type: 'watch.stop', daemon: 3 })
    expect(w.stats().droppedClosed).toBe(1)

    const dir2 = join(root, 'cap')
    const w2 = createEventWriter({ dir: dir2, dailyMaxBytes: 200, now: () => Date.parse('2026-10-25T12:00:00.000Z') })
    for (let i = 0; i < 10; i++) w2.emit({ type: 'watch.stop', daemon: i })
    w2.closeSync()
    const ls = lines(join(dir2, '2026-10-25.jsonl'))
    expect(ls.filter((l) => l.type === 'writer.dropped')).toHaveLength(1)
    expect(w2.stats().written + w2.stats().droppedDailyCap).toBe(10)
  })

  it('mkdir failure: overflow count is not an error and is kept until written', async () => {
    const file = join(root, 'blocker')
    writeFileSync(file, 'x') // dir path is a file → mkdir fails
    const dir = join(file, 'events')
    const w = createEventWriter({ dir, maxQueue: 2 })
    for (let i = 0; i < 4; i++) w.emit({ type: 'watch.stop', daemon: i })
    await w.flush()
    expect(w.stats()).toMatchObject({ droppedQueue: 2, droppedError: 2, written: 0 })
    rmSync(file)
    mkdirSync(file)
    w.emit({ type: 'watch.stop', daemon: 9 })
    await w.flush()
    const evs = await collect(readEvents({ dir }))
    expect(evs.find((e) => e.type === 'writer.dropped')).toMatchObject({ reason: 'queue-overflow', count: 2 })
    expect(w.stats()).toMatchObject({ droppedError: 2, written: 1 })
  })

  it('bounded queue drops oldest and records the count', async () => {
    const w = createEventWriter({ dir: root, maxQueue: 3 })
    for (let i = 0; i < 5; i++) w.emit({ type: 'prompt.closed', session: `s${i}`, resolvedBy: 'smon', durationMs: i })
    expect(w.stats()).toMatchObject({ droppedQueue: 2, queued: 3 })
    await w.flush()
    const evs = await collect(readEvents({ dir: root }))
    const dropped = evs.find((e) => isEventType(e, 'writer.dropped'))
    expect(dropped).toMatchObject({ reason: 'queue-overflow', count: 2 })
    expect(evs.filter((e) => e.type === 'prompt.closed').map((e: any) => e.session)).toEqual(['s2', 's3', 's4'])
  })

  it('daily cap: drops further writes for that day and records once', async () => {
    const day = '2026-10-25'
    const w = createEventWriter({ dir: root, dailyMaxBytes: 300, now: () => Date.parse(`${day}T12:00:00.000Z`) })
    for (let i = 0; i < 10; i++) w.emit({ type: 'prompt.closed', session: `s${i}`, resolvedBy: 'smon', durationMs: i })
    await w.flush()
    for (let i = 0; i < 5; i++) w.emit({ type: 'prompt.closed', session: `t${i}`, resolvedBy: 'smon', durationMs: i })
    await w.flush()
    const ls = lines(join(root, `${day}.jsonl`))
    const markers = ls.filter((l) => l.type === 'writer.dropped')
    expect(markers).toHaveLength(1)
    expect(markers[0].reason).toBe('daily-cap')
    const kept = ls.filter((l) => l.type === 'prompt.closed').length
    expect(kept).toBeGreaterThan(0)
    expect(kept).toBeLessThan(10)
    expect(markers[0].count).toBe(10 - kept)
    expect(w.stats().droppedDailyCap).toBe(15 - kept)
    // other days unaffected
    w.emit({ type: 'watch.stop', daemon: 1, ts: '2026-10-26T00:00:00.000Z' })
    await w.flush()
    expect(lines(join(root, '2026-10-26.jsonl'))).toHaveLength(1)
  })

  it('daily cap honors an existing file size', async () => {
    writeFileSync(join(root, '2026-10-25.jsonl'), 'x'.repeat(1000) + '\n')
    const w = createEventWriter({ dir: root, dailyMaxBytes: 500 })
    w.emit({ type: 'watch.stop', daemon: 1, ts: '2026-10-25T01:00:00.000Z' })
    await w.flush()
    expect(w.stats()).toMatchObject({ written: 0, droppedDailyCap: 1 })
  })

  it('env SMON_EVENTS_DAILY_MAX_MB / SMON_EVENTS_DIR are honored', async () => {
    const prev = { d: process.env.SMON_EVENTS_DIR, m: process.env.SMON_EVENTS_DAILY_MAX_MB }
    process.env.SMON_EVENTS_DIR = join(root, 'envdir')
    try {
      process.env.SMON_EVENTS_DAILY_MAX_MB = '0.00015' // ~157 bytes: one line fits, two don't
      const w = createEventWriter()
      w.emit({ type: 'watch.stop', daemon: 1 })
      w.emit({ type: 'watch.stop', daemon: 2 })
      await w.flush()
      expect(w.stats()).toMatchObject({ written: 1, droppedDailyCap: 1 })
      expect(existsSync(join(root, 'envdir'))).toBe(true)
      for (const bad of ['0', '-5', 'abc', 'Infinity']) {
        process.env.SMON_EVENTS_DAILY_MAX_MB = bad
        expect(defaultDailyMaxBytes()).toBe(50 * 1024 * 1024)
      }
    } finally {
      if (prev.d === undefined) delete process.env.SMON_EVENTS_DIR; else process.env.SMON_EVENTS_DIR = prev.d
      if (prev.m === undefined) delete process.env.SMON_EVENTS_DAILY_MAX_MB; else process.env.SMON_EVENTS_DAILY_MAX_MB = prev.m
    }
  })

  it('creates dir 0700 and files 0600', async () => {
    const dir = join(root, 'ev')
    const w = createEventWriter({ dir })
    w.emit({ type: 'watch.stop', daemon: 1, ts: '2026-10-25T01:00:00.000Z' })
    await w.flush()
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(statSync(join(dir, '2026-10-25.jsonl')).mode & 0o777).toBe(0o600)
  })
})

describe('pruneEvents', () => {
  const mk = (day: string, size: number) => writeFileSync(join(root, `${day}.jsonl`), 'x'.repeat(size))
  const now = '2026-10-25T10:00:00.000Z'

  it('resolveRetentionDays parses like smon-cli', () => {
    expect(resolveRetentionDays('7')).toBe(7)
    expect(resolveRetentionDays(' +3 ')).toBe(3)
    expect(resolveRetentionDays('0')).toBe(0)
    expect(resolveRetentionDays('-2')).toBe(0)
    for (const bad of [undefined, '', 'abc', '1.5', '7d', '99999999999999999999']) expect(resolveRetentionDays(bad)).toBe(30)
  })

  it('SMON_LOG_RETENTION_DAYS=0 turns age-based deletion off; total cap still applies', async () => {
    mk('2020-01-01', 10); mk('2026-01-01', 10); mk('2026-10-25', 10)
    const prev = process.env.SMON_LOG_RETENTION_DAYS
    process.env.SMON_LOG_RETENTION_DAYS = '0'
    try {
      expect((await pruneEvents({ dir: root, totalMaxBytes: 1e9, now })).deleted).toEqual([])
      expect(readdirSync(root)).toHaveLength(3)
      const r = await pruneEvents({ dir: root, totalMaxBytes: 20, now })
      expect(r.deleted.map((p) => p.slice(-16))).toEqual(['2020-01-01.jsonl'])
      expect((await pruneEvents({ dir: root, days: -1, totalMaxBytes: 1e9, now })).deleted).toEqual([])
    } finally {
      if (prev === undefined) delete process.env.SMON_LOG_RETENTION_DAYS; else process.env.SMON_LOG_RETENTION_DAYS = prev
    }
  })

  it('invalid now → Date.now(); invalid totalMaxBytes → default', async () => {
    const today = new Date().toISOString().slice(0, 10)
    mk('2000-01-01', 10); mk(today, 10)
    for (const bad of ['garbage', NaN, new Date('x')]) {
      await expect(pruneEvents({ dir: root, days: 30, totalMaxBytes: NaN, now: bad as any })).resolves.toBeDefined()
    }
    expect(readdirSync(root)).toEqual([`${today}.jsonl`])
  })

  it('deletes files older than retention days', async () => {
    mk('2026-10-20', 10); mk('2026-10-23', 10); mk('2026-10-24', 10); mk('2026-10-25', 10)
    writeFileSync(join(root, 'notes.txt'), 'keep')
    const r = await pruneEvents({ dir: root, days: 3, totalMaxBytes: 1e9, now })
    expect(r.deleted.map((p) => p.slice(-16))).toEqual(['2026-10-20.jsonl'])
    expect(readdirSync(root).sort()).toEqual(['2026-10-23.jsonl', '2026-10-24.jsonl', '2026-10-25.jsonl', 'notes.txt'])
    expect(r.remainingBytes).toBe(30)
  })

  it('enforces total cap oldest first, never today', async () => {
    mk('2026-10-22', 100); mk('2026-10-23', 100); mk('2026-10-24', 100); mk('2026-10-25', 500)
    const r = await pruneEvents({ dir: root, days: 30, totalMaxBytes: 650, now })
    expect(r.deleted.map((p) => p.slice(-16))).toEqual(['2026-10-22.jsonl', '2026-10-23.jsonl'])
    const r2 = await pruneEvents({ dir: root, days: 30, totalMaxBytes: 10, now })
    expect(r2.deleted.map((p) => p.slice(-16))).toEqual(['2026-10-24.jsonl'])
    expect(readdirSync(root)).toEqual(['2026-10-25.jsonl'])
  })

  it('missing dir is fine', async () => {
    await expect(pruneEvents({ dir: join(root, 'nope'), days: 1, totalMaxBytes: 1, now })).resolves.toEqual({ deleted: [], remainingBytes: 0 })
  })
})

describe('readEvents', () => {
  beforeEach(() => {
    writeFileSync(join(root, '2026-10-24.jsonl'), [
      JSON.stringify({ v: 1, ts: '2026-10-24T23:00:00.000Z', type: 'watch.start', pid: 1, daemon: 1, sessions: ['a'], patterns: [], notify: null, selfWatch: null, escalateTo: null }),
    ].join('\n') + '\n')
    writeFileSync(join(root, '2026-10-25.jsonl'), [
      JSON.stringify({ v: 1, ts: '2026-10-25T01:00:00.000Z', type: 'waiting.transition', pid: 1, session: 'a', role: 'primary', from: null, to: 'delegated', extra: { x: 1 } }),
      '{"broken json',
      '',
      '[1,2]',
      JSON.stringify({ v: 1, type: 'no.ts' }),
      JSON.stringify({ v: 2, ts: '2026-10-25T02:00:00.000Z', type: 'future.thing', pid: 9, payload: 'p' }),
      JSON.stringify({ ts: '2026-10-25T03:00:00.000Z', type: 'prompt.closed', pid: 1, session: 'a', resolvedBy: 'external', durationMs: 5 }),
    ].join('\n') + '\n')
    writeFileSync(join(root, '2026-10-26.jsonl'), JSON.stringify({ v: 1, ts: '2026-10-26T00:00:00.000Z', type: 'watch.stop', pid: 1, daemon: 1 }) + '\n')
    writeFileSync(join(root, 'junk.jsonl'), 'nope\n')
  })

  it('range [from, to] inclusive across day files; broken lines skipped', async () => {
    const evs = await collect(readEvents({ from: '2026-10-24T23:00:00.000Z', to: '2026-10-26T00:00:00.000Z', dir: root }))
    expect(evs.map((e) => e.type)).toEqual(['watch.start', 'waiting.transition', 'future.thing', 'prompt.closed', 'watch.stop'])
    const one = await collect(readEvents({ from: '2026-10-25T01:00:00.001Z', to: '2026-10-25T02:00:00.000Z', dir: root }))
    expect(one.map((e) => e.type)).toEqual(['future.thing'])
    const exact = await collect(readEvents({ from: new Date('2026-10-25T02:00:00.000Z'), to: new Date('2026-10-25T02:00:00.000Z'), dir: root }))
    expect(exact.map((e) => e.type)).toEqual(['future.thing'])
  })

  it('bare YYYY-MM-DD = whole UTC day; omitted bounds = unbounded', async () => {
    const day = await collect(readEvents({ from: '2026-10-25', to: '2026-10-25', dir: root }))
    expect(day.map((e) => e.type)).toEqual(['waiting.transition', 'future.thing', 'prompt.closed'])
    expect(await collect(readEvents({ dir: root }))).toHaveLength(5)
    expect((await collect(readEvents({ from: '2026-10-25', dir: root }))).map((e) => e.type)).toEqual(['waiting.transition', 'future.thing', 'prompt.closed', 'watch.stop'])
    expect((await collect(readEvents({ to: '2026-10-24', dir: root }))).map((e) => e.type)).toEqual(['watch.start'])
    expect(await collect(readEvents({ from: '2026-10-26', to: '2026-10-25', dir: root }))).toEqual([])
  })

  it('invalid bound yields nothing and never throws', async () => {
    for (const bad of ['garbage', '2026-13-40', '2026-02-30', new Date('nope'), 0 as any, null as any]) {
      await expect(collect(readEvents({ from: bad, dir: root }))).resolves.toEqual([])
      await expect(collect(readEvents({ to: bad, dir: root }))).resolves.toEqual([])
    }
  })

  it('passes unknown types, fields, open-set statuses and v through', async () => {
    const evs = await collect(readEvents({ from: '2026-10-25T00:00:00Z', to: '2026-10-26T00:00:00Z', dir: root }))
    const wt = evs.find((e) => isEventType(e, 'waiting.transition'))!
    expect(wt).toMatchObject({ to: 'delegated', extra: { x: 1 }, v: 1 })
    expect(evs.find((e) => e.type === 'future.thing')).toEqual({ v: 2, ts: '2026-10-25T02:00:00.000Z', type: 'future.thing', pid: 9, payload: 'p' })
    expect(evs.find((e) => e.type === 'prompt.closed')!.v).toBeUndefined()
  })

  it('types filter and missing dir', async () => {
    const evs = await collect(readEvents({ dir: root, types: ['watch.stop', 'future.thing'] }))
    expect(evs.map((e) => e.type)).toEqual(['future.thing', 'watch.stop'])
    expect(await collect(readEvents({ dir: join(root, 'nope') }))).toEqual([])
  })

  it('dedupe by id per day file; id-less never deduped; dedupe:false keeps all', async () => {
    const dir = join(root, 'dd')
    mkdirSync(dir)
    const e = (ts: string, id?: string) => JSON.stringify({ v: 1, ...(id ? { id } : {}), ts, type: 'watch.stop', pid: 1, daemon: 1 })
    const d1 = '2026-10-25T01:00:00.000Z'
    const d2 = '2026-10-26T01:00:00.000Z'
    writeFileSync(join(dir, '2026-10-25.jsonl'), [e(d1, 'x-1'), e(d1, 'x-1'), e(d1), e(d1), e(d1, 'x-2')].join('\n') + '\n')
    writeFileSync(join(dir, '2026-10-26.jsonl'), e(d2, 'x-2') + '\n')
    expect(await collect(readEvents({ dir }))).toHaveLength(5)
    expect(await collect(readEvents({ dir, dedupe: false }))).toHaveLength(6)
  })

  it('an unreadable day file is skipped without throwing', async () => {
    if (process.getuid?.() === 0) return
    chmodSync(join(root, '2026-10-25.jsonl'), 0o000)
    const evs = await collect(readEvents({ dir: root }))
    expect(evs.map((e) => e.type)).toEqual(['watch.start', 'watch.stop'])
  })

  it('round-trips with the writer', async () => {
    const dir = join(root, 'rt')
    const w = createEventWriter({ dir })
    w.emit({ type: 'watch.start', daemon: 7, sessions: ['w-1'], patterns: ['w-*'], notify: 'mgr', selfWatch: { session: 'mgr', status: 'active' }, escalateTo: null, strategy: 'gate-then-bot', version: '0.10.4' })
    w.emit({ type: 'waiting.transition', session: 'w-1', role: 'primary', from: null, to: 'pending' })
    await w.close()
    const evs = await collect(readEvents({ from: new Date(Date.now() - 60_000), to: new Date(Date.now() + 60_000), dir }))
    expect(evs.map((e) => e.type)).toEqual(['watch.start', 'waiting.transition'])
    expect(evs[0]).toMatchObject({ v: 1, pid: process.pid, daemon: 7, notify: 'mgr' })
  })
})

describe('readLiveStates', () => {
  it('reads files with per-file freshness', async () => {
    const now = 1_800_000_000_000
    const file = (pid: number, lastUpdated: number) => ({ schemaVersion: 1, pid, startedAt: now - 1e5, lastUpdated, sessions: [], future: true })
    writeFileSync(join(root, '100.json'), JSON.stringify(file(100, now - 1000)))
    writeFileSync(join(root, '200.json'), JSON.stringify(file(200, now - LIVE_STALE_AFTER_MS - 1)))
    writeFileSync(join(root, '300.json'), JSON.stringify(file(300, now)))
    writeFileSync(join(root, '400.json'), '{broken')
    writeFileSync(join(root, '100.json.tmp.5'), '{}')
    const r = await readLiveStates({ dir: root, now, isAlive: (p) => p !== 300 })
    expect(r.map((e) => [e.pid, e.alive, e.fresh])).toEqual([[100, true, true], [200, true, false], [300, false, false]])
    expect((r[0].state as any).future).toBe(true)
    expect(await readLiveStates({ dir: join(root, 'nope') })).toEqual([])
  })

  it('skips files whose pid is invalid or does not match the file name', async () => {
    const f = (pid: unknown) => JSON.stringify({ schemaVersion: 1, pid, startedAt: 1, lastUpdated: 1, sessions: [] })
    writeFileSync(join(root, '10.json'), f(11))
    writeFileSync(join(root, '20.json'), f('20'))
    writeFileSync(join(root, '0.json'), f(0))
    writeFileSync(join(root, '30.json'), f(30))
    const r = await readLiveStates({ dir: root, isAlive: () => true })
    expect(r.map((e) => e.pid)).toEqual([30])
  })

  it('invalid now falls back to Date.now()', async () => {
    writeFileSync(join(root, '5.json'), JSON.stringify({ schemaVersion: 1, pid: 5, startedAt: 1, lastUpdated: Date.now(), sessions: [] }))
    for (const now of [NaN, Infinity, 'x' as any]) {
      const r = await readLiveStates({ dir: root, now, isAlive: () => true })
      expect(r[0].fresh).toBe(true)
    }
  })

  it('default is verbatim; redact:true replaces the two text fields by fingerprints', async () => {
    const session = {
      session: 'w', role: 'primary', state: 'waiting', waitingSince: 1, waitingStatus: 'escalated',
      escalation: { at: 2, reason: 'rm -rf / SECRET', file: null, delivery: 'delivered', extra: 1 },
      botJudging: true, approvalInFlightSince: 1, approvalElapsedMs: 1, judgmentTarget: 'curl SECRET', longJudgmentNotified: false, lastUpdated: 3, future: 'kept',
    }
    const idle = { ...session, session: 'v', escalation: null, judgmentTarget: null }
    writeFileSync(join(root, '7.json'), JSON.stringify({ schemaVersion: 1, pid: 7, startedAt: 1, lastUpdated: 1, sessions: [session, idle, 'junk'] }))
    const raw = await readLiveStates({ dir: root, isAlive: () => true })
    expect(raw[0].state.sessions[0].judgmentTarget).toBe('curl SECRET')
    expect(raw[0].state.sessions[0].escalation?.reason).toBe('rm -rf / SECRET')

    const red = await readLiveStates({ dir: root, isAlive: () => true, redact: true })
    expect(JSON.stringify(red)).not.toContain('SECRET')
    const s0 = red[0].state.sessions[0]
    expect(s0).not.toHaveProperty('judgmentTarget')
    expect(s0.judgmentTargetInfo).toEqual(fingerprintText('curl SECRET'))
    expect(s0.judgmentTargetInfo).toMatchObject({ length: 11, sha256: expect.stringMatching(/^[0-9a-f]{12}$/) })
    expect(s0.escalation).toEqual({ at: 2, file: null, delivery: 'delivered', extra: 1, reasonInfo: fingerprintText('rm -rf / SECRET') })
    expect((s0 as any).future).toBe('kept')
    expect(red[0].state.sessions[1]).toMatchObject({ judgmentTargetInfo: null, escalation: null })
    expect(red[0].state.sessions).toHaveLength(2)
  })
})

describe('readInstances', () => {
  it('reads <pid>.json, skips dead unless asked, passes escalateTo/unknown fields', async () => {
    const inst = (pid: number, extra = {}) => JSON.stringify({ pid, sessions: ['a'], patterns: ['a*'], notifySession: 'm', startedAt: 1, interval: 1500, roles: { primary: 'both', approve: [], selfWatch: { session: 'm', status: 'active' } }, ...extra })
    writeFileSync(join(root, '10.json'), inst(10, { escalateTo: 'boss', newField: 1 }))
    writeFileSync(join(root, '20.json'), inst(20))
    writeFileSync(join(root, 'config.json'), '{}')
    writeFileSync(join(root, 'allow-patterns.json'), '[]')
    writeFileSync(join(root, '30.json'), inst(31)) // pid mismatch → skipped
    writeFileSync(join(root, '40.json'), inst(-40))
    const alive = (p: number) => p === 10
    const r = await readInstances({ dir: root, isAlive: alive })
    expect(r.map((e) => e.pid)).toEqual([10])
    expect(r[0].instance.escalateTo).toBe('boss')
    expect(r[0].instance.newField).toBe(1)
    const all = await readInstances({ dir: root, isAlive: alive, includeDead: true })
    expect(all.map((e) => [e.pid, e.alive])).toEqual([[10, true], [20, false]])
    expect(existsSync(join(root, '20.json'))).toBe(true)
  })
})

describe('escalations', () => {
  it('parses file names incl. hyphenated session names', () => {
    expect(parseEscalationFileName('bsess-mgr-impl-20261024-075632-272.txt')).toEqual({ session: 'bsess-mgr-impl', ts: '2026-10-24T07:56:32.272Z' })
    expect(parseEscalationFileName('w-20261024-075632-272-20261024-075632-273.txt')).toEqual({ session: 'w-20261024-075632-272', ts: '2026-10-24T07:56:32.273Z' })
    expect(parseEscalationFileName('a.b_c-20260101-000000-000.txt')?.session).toBe('a.b_c')
    expect(parseEscalationFileName('x-20261399-000000-000.txt')).toBeNull()
    expect(parseEscalationFileName('-20261024-075632-272.txt')).toBeNull()
    expect(parseEscalationFileName('x-20261024-075632.txt')).toBeNull()
    expect(parseEscalationFileName('x-20261024-075632-272.log')).toBeNull()
  })

  it('lists metadata in range without reading bodies', async () => {
    writeFileSync(join(root, 'smon-mgr-a-20261024-010000-000.txt'), 'SECRET BODY 1')
    writeFileSync(join(root, 'smon-mgr-b-20261025-010000-000.txt'), 'SECRET BODY 22')
    writeFileSync(join(root, 'other.txt'), 'x')
    // unreadable body must not matter (size comes from stat)
    chmodSync(join(root, 'smon-mgr-b-20261025-010000-000.txt'), 0o000)
    const r = await listEscalations({ dir: root, from: '2026-10-24T00:00:00Z', to: '2026-10-26T00:00:00Z' })
    expect(r).toEqual([
      { session: 'smon-mgr-a', ts: '2026-10-24T01:00:00.000Z', size: 13, path: join(root, 'smon-mgr-a-20261024-010000-000.txt') },
      { session: 'smon-mgr-b', ts: '2026-10-25T01:00:00.000Z', size: 14, path: join(root, 'smon-mgr-b-20261025-010000-000.txt') },
    ])
    expect((await listEscalations({ dir: root, from: '2026-10-25T00:00:00Z' })).map((e) => e.session)).toEqual(['smon-mgr-b'])
    expect((await listEscalations({ dir: root, from: '2026-10-24', to: '2026-10-24' })).map((e) => e.session)).toEqual(['smon-mgr-a'])
    expect((await listEscalations({ dir: root, to: '2026-10-25T01:00:00.000Z' })).map((e) => e.session)).toEqual(['smon-mgr-a', 'smon-mgr-b'])
    expect(await listEscalations({ dir: root, from: 'garbage' })).toEqual([])
    expect(await listEscalations({ dir: join(root, 'nope') })).toEqual([])
  })
})
