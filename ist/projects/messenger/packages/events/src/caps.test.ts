import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

vi.mock('child_process', () => ({ execFileSync: vi.fn(() => 'tmux-sess\n') }))

import {
  scope, _resetForTests, retentionDays, dailyMaxBytes, totalMaxBytes, RETENTION_DAYS, DAILY_MAX_MB, TOTAL_MAX_MB,
} from './index.js'

const ENV_KEYS = [
  'IST_MESSENGER_EVENTLOG', 'IST_MESSENGER_EVENTLOG_DIR', 'IST_MESSENGER_EVENTLOG_RETENTION_DAYS',
  'IST_MESSENGER_EVENTLOG_DAILY_MAX_MB', 'IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB', 'TMUX',
]
let dir: string
let savedEnv: Record<string, string | undefined>
const MB = 1024 * 1024
const day = (n: number) => new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10)
const today = () => day(0)
const todayLines = (): any[] =>
  existsSync(join(dir, `${today()}.jsonl`))
    ? readFileSync(join(dir, `${today()}.jsonl`), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []
const send = (n = 0) => scope({ event: 'send', to: 'w', from: 'm', caller: 'c', n }, () => {})

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
  dir = join(mkdtempSync(join(tmpdir(), 'evcap-')), 'logs')
  process.env.IST_MESSENGER_EVENTLOG_DIR = dir
  _resetForTests()
})
afterEach(() => {
  vi.useRealTimers()
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]
    else process.env[k] = savedEnv[k]
  }
  rmSync(join(dir, '..'), { recursive: true, force: true })
})

describe('env parsing', () => {
  it('defaults: 120 days / 64 MB daily / 1024 MB total', () => {
    expect([RETENTION_DAYS, DAILY_MAX_MB, TOTAL_MAX_MB]).toEqual([120, 64, 1024])
    expect(retentionDays()).toBe(120)
    expect(dailyMaxBytes()).toBe(64 * MB)
    expect(totalMaxBytes()).toBe(1024 * MB)
  })

  it('valid positive overrides; invalid / zero / negative fall back to defaults', () => {
    process.env.IST_MESSENGER_EVENTLOG_RETENTION_DAYS = '7'
    process.env.IST_MESSENGER_EVENTLOG_DAILY_MAX_MB = '0.5'
    process.env.IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB = '10'
    expect([retentionDays(), dailyMaxBytes(), totalMaxBytes()]).toEqual([7, MB / 2, 10 * MB])
    for (const bad of ['0', '-3', 'abc', '', ' ', 'Infinity']) {
      process.env.IST_MESSENGER_EVENTLOG_RETENTION_DAYS = bad
      process.env.IST_MESSENGER_EVENTLOG_DAILY_MAX_MB = bad
      process.env.IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB = bad
      expect([retentionDays(), dailyMaxBytes(), totalMaxBytes()]).toEqual([120, 64 * MB, 1024 * MB])
    }
  })
})

describe('retention env', () => {
  it('IST_MESSENGER_EVENTLOG_RETENTION_DAYS=10 deletes files older than 10 days', async () => {
    process.env.IST_MESSENGER_EVENTLOG_RETENTION_DAYS = '10'
    mkdirSync(dir, { recursive: true })
    for (const n of [3, 9, 11, 50]) writeFileSync(join(dir, `${day(n)}.jsonl`), '{}\n')
    await send()
    const names = readdirSync(dir)
    expect(names).toContain(`${day(3)}.jsonl`)
    expect(names).toContain(`${day(9)}.jsonl`)
    expect(names).not.toContain(`${day(11)}.jsonl`)
    expect(names).not.toContain(`${day(50)}.jsonl`)
  })
})

describe('daily cap', () => {
  it('over the cap: one {event:capped} line, rest of the day skipped, caller unaffected', async () => {
    process.env.IST_MESSENGER_EVENTLOG_DAILY_MAX_MB = String(2000 / MB) // ~2000 bytes
    let results = 0
    for (let i = 0; i < 40; i++) {
      await expect(scope({ event: 'send', to: 'w', n: i }, () => i)).resolves.toBe(i)
      results++
    }
    expect(results).toBe(40)
    const ls = todayLines()
    const capped = ls.filter((l) => l.event === 'capped')
    expect(capped).toHaveLength(1)
    expect(ls[ls.length - 1]).toBe(capped[0])
    expect(capped[0]).toMatchObject({ v: 1, event: 'capped', day: today(), capBytes: 2000, pid: process.pid })
    expect(capped[0].bytes).toBeLessThanOrEqual(2000)
    const ops = ls.filter((l) => l.event === 'send')
    expect(ops.length).toBeGreaterThan(0)
    expect(ops.length).toBeLessThan(40)
    // file stays near the cap (+ the one capped line)
    expect(statSync(join(dir, `${today()}.jsonl`)).size).toBeLessThan(2000 + 300)
    expect(existsSync(join(dir, `.capped-${today()}`))).toBe(true)
  })

  it('capped line written once per day across processes (marker); fresh process skips too', async () => {
    process.env.IST_MESSENGER_EVENTLOG_DAILY_MAX_MB = String(1000 / MB)
    for (let i = 0; i < 20; i++) await send(i)
    _resetForTests() // simulates another process: no in-memory state
    for (let i = 0; i < 20; i++) await send(i)
    const ls = todayLines()
    expect(ls.filter((l) => l.event === 'capped')).toHaveLength(1)
    expect(ls[ls.length - 1].event).toBe('capped')
  })

  it('size is re-checked via stat (other writers), at most every 2s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(`${today()}T12:00:00Z`))
    process.env.IST_MESSENGER_EVENTLOG_DAILY_MAX_MB = String(5000 / MB)
    await send()
    expect(todayLines()).toHaveLength(1)
    // another process fills the file past the cap
    writeFileSync(join(dir, `${today()}.jsonl`), 'x'.repeat(6000) + '\n', { flag: 'a' })
    await send() // within TTL: cached size, still written
    vi.setSystemTime(new Date(`${today()}T12:00:03Z`))
    await send() // after TTL: re-stat → capped
    await send()
    const raw = readFileSync(join(dir, `${today()}.jsonl`), 'utf-8').split('\n').filter(Boolean)
    const parsed = raw.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))
    expect(parsed.map((l) => l.event)).toEqual(['send', 'send', 'capped'])
  })

  it('a new day starts uncapped', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2030-01-01T23:59:00Z'))
    process.env.IST_MESSENGER_EVENTLOG_DAILY_MAX_MB = String(600 / MB)
    for (let i = 0; i < 10; i++) await send(i)
    vi.setSystemTime(new Date('2030-01-02T00:01:00Z'))
    await send(99)
    const d2 = readFileSync(join(dir, '2030-01-02.jsonl'), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    expect(d2).toHaveLength(1)
    expect(d2[0]).toMatchObject({ event: 'send', n: 99 })
    expect(readFileSync(join(dir, '2030-01-01.jsonl'), 'utf-8')).toContain('"event":"capped"')
    // stale capped marker of the previous day is removed by the daily cleanup
    expect(existsSync(join(dir, '.capped-2030-01-01'))).toBe(false)
  })
})

describe('total cap', () => {
  it('cleanup deletes oldest days first until under the total cap, never today', async () => {
    process.env.IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB = String(3000 / MB) // 3000 bytes
    mkdirSync(dir, { recursive: true })
    const big = 'x'.repeat(999) + '\n' // 1000 bytes
    for (const n of [5, 4, 3, 2, 1]) writeFileSync(join(dir, `${day(n)}.jsonl`), big)
    writeFileSync(join(dir, `${today()}.jsonl`), big + big) // today: 2000 bytes
    writeFileSync(join(dir, 'notes.txt'), 'keep me')
    await send()
    const names = readdirSync(dir).sort()
    // 5 old * 1000 + today ~2000+ → drop oldest until ≤ 3000: only day(1) can stay (today ~2.2k)
    expect(names).not.toContain(`${day(5)}.jsonl`)
    expect(names).not.toContain(`${day(4)}.jsonl`)
    expect(names).not.toContain(`${day(3)}.jsonl`)
    expect(names).not.toContain(`${day(2)}.jsonl`)
    expect(names).toContain(`${today()}.jsonl`)
    expect(names).toContain('notes.txt')
    const total = names.filter((n) => n.endsWith('.jsonl')).reduce((s, n) => s + statSync(join(dir, n)).size, 0)
    expect(total).toBeLessThanOrEqual(3000 + 1000) // today's line was appended before cleanup
  })

  it('today alone over the total cap is kept', async () => {
    process.env.IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB = String(100 / MB)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${day(1)}.jsonl`), 'y'.repeat(500) + '\n')
    writeFileSync(join(dir, `${today()}.jsonl`), 'x'.repeat(500) + '\n')
    await send()
    expect(readdirSync(dir)).toEqual(expect.arrayContaining([`${today()}.jsonl`]))
    expect(readdirSync(dir)).not.toContain(`${day(1)}.jsonl`)
  })

  it('under the cap nothing is deleted; runs once per day', async () => {
    mkdirSync(dir, { recursive: true })
    for (const n of [1, 2]) writeFileSync(join(dir, `${day(n)}.jsonl`), '{}\n')
    await send()
    expect(readdirSync(dir).filter((n) => n.endsWith('.jsonl'))).toHaveLength(3)
    // marker present → shrinking the cap later the same day does not rescan
    process.env.IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB = String(1 / MB)
    _resetForTests()
    await send()
    expect(readdirSync(dir).filter((n) => n.endsWith('.jsonl'))).toHaveLength(3)
  })
})

describe('shared state across duplicate package copies', () => {
  it('a nested scope from a second module instance folds into the outer one', async () => {
    vi.resetModules()
    const copy = await import('./writer.js')
    await scope({ event: 'cancel', via: 'cli', to: 'w' }, async (outer) => {
      await copy.scope({ event: 'send', via: 'lib', to: 'zzz' }, async (inner) => {
        expect(inner).toBe(outer)
        inner.addKeys('Escape')
      })
    })
    const ls = todayLines()
    expect(ls).toHaveLength(1)
    expect(ls[0]).toMatchObject({ event: 'cancel', keys: ['Escape'] })
  })
})
