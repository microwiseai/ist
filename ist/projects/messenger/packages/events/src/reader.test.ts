import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  readEvents, daysBetween, isSendEvent, isKeyEvent, isCappedEvent, isOperationEvent, scope, _resetForTests,
  type MessengerEvent, type ReadEventsError,
} from './index.js'

let base: string
let dir: string
let saved: Record<string, string | undefined>

const ln = (o: object) => JSON.stringify(o) + '\n'
const ev = (ts: string, extra: object = {}) => ({ v: 1, ts, event: 'send', via: 'lib', to: 'w', ok: true, ...extra })
async function collect(it: AsyncIterable<MessengerEvent>): Promise<MessengerEvent[]> {
  const out: MessengerEvent[] = []
  for await (const e of it) out.push(e)
  return out
}

beforeEach(() => {
  saved = { d: process.env.IST_MESSENGER_EVENTLOG_DIR, e: process.env.IST_MESSENGER_EVENTLOG }
  base = mkdtempSync(join(tmpdir(), 'evread-'))
  dir = join(base, 'logs')
  mkdirSync(dir)
  writeFileSync(join(dir, '2026-01-30.jsonl'), ln(ev('2026-01-30T23:00:00.000Z', { n: 0 })))
  writeFileSync(
    join(dir, '2026-01-31.jsonl'),
    ln(ev('2026-01-31T00:00:00.000Z', { n: 1 })) + ln(ev('2026-01-31T12:00:00.000Z', { n: 2, event: 'key', keys: ['y'] }))
  )
  // 2026-02-01 missing on purpose
  writeFileSync(
    join(dir, '2026-02-02.jsonl'),
    ln(ev('2026-02-02T01:00:00.000Z', { n: 3, futureField: { a: [1] }, v: 2 })) +
      '{not json\n' +
      '\n' +
      '42\n' +
      '[1,2]\n' +
      ln({ v: 1, ts: '2026-02-02T02:00:00.000Z', event: 'capped', day: '2026-02-02', capBytes: 1, bytes: 1, pid: 1, evVer: '0.1.0' }) +
      '{"v":1,"ts":"2026-02-02T03:00:00.000Z","event":"se' // torn trailing line (concurrent write)
  )
  writeFileSync(join(dir, '2026-02-03.jsonl'), ln(ev('2026-02-03T00:00:00.000Z', { n: 9 })))
  writeFileSync(join(dir, 'notes.txt'), 'ignored')
})
afterEach(() => {
  if (saved.d === undefined) delete process.env.IST_MESSENGER_EVENTLOG_DIR
  else process.env.IST_MESSENGER_EVENTLOG_DIR = saved.d
  if (saved.e === undefined) delete process.env.IST_MESSENGER_EVENTLOG
  else process.env.IST_MESSENGER_EVENTLOG = saved.e
  rmSync(base, { recursive: true, force: true })
})

describe('daysBetween', () => {
  it('inclusive UTC days, across month end; empty when reversed', () => {
    expect(daysBetween('2026-01-30', '2026-02-02')).toEqual(['2026-01-30', '2026-01-31', '2026-02-01', '2026-02-02'])
    expect(daysBetween('2026-02-02', '2026-02-02')).toEqual(['2026-02-02'])
    expect(daysBetween('2026-02-03', '2026-02-02')).toEqual([])
  })
})

describe('readEvents', () => {
  it('date-only range: whole UTC days in order, missing day skipped', async () => {
    const es = await collect(readEvents({ from: '2026-01-31', to: '2026-02-02', dir }))
    expect(es.map((e) => (e as any).n ?? e.event)).toEqual([1, 2, 3, 'capped'])
  })

  it('Date / ISO timestamps filter by ts (inclusive), files chosen by UTC day', async () => {
    const es = await collect(
      readEvents({ from: new Date('2026-01-31T06:00:00Z'), to: '2026-02-02T01:00:00.000Z', dir })
    )
    expect(es.map((e) => (e as any).n)).toEqual([2, 3])
    // an offset timestamp is converted to UTC: 2026-01-31T08:00+09:00 = 2026-01-30T23:00Z (file 2026-01-30)
    const es2 = await collect(readEvents({ from: '2026-01-31T08:00:00+09:00', to: '2026-01-31T08:00:00+09:00', dir }))
    expect(es2.map((e) => (e as any).n)).toEqual([0])
  })

  it('broken lines skipped and reported via onError (no raw text); unknown fields and v pass through', async () => {
    const errs: ReadEventsError[] = []
    const es = await collect(readEvents({ from: '2026-02-02', to: '2026-02-02', dir, onError: (e) => errs.push(e) }))
    expect(es).toHaveLength(2)
    expect(es[0]).toMatchObject({ n: 3, v: 2, futureField: { a: [1] } })
    expect(isCappedEvent(es[1])).toBe(true)
    expect(errs.map((e) => e.line)).toEqual([2, 4, 5, 7])
    for (const e of errs) {
      expect(e.file).toBe(join(dir, '2026-02-02.jsonl'))
      expect(e.error).toBeInstanceOf(Error)
      expect(typeof e.length).toBe('number')
      expect(Object.keys(e).sort()).toEqual(['error', 'file', 'length', 'line'])
    }
  })

  it('a throwing onError does not stop the read; default is silent skip', async () => {
    const es = await collect(readEvents({ from: '2026-02-02', to: '2026-02-02', dir, onError: () => { throw new Error('x') } }))
    expect(es).toHaveLength(2)
    expect(await collect(readEvents({ from: '2026-02-02', to: '2026-02-02', dir }))).toHaveLength(2)
  })

  it('invalid bounds throw TypeError; reversed range yields nothing; missing dir yields nothing', async () => {
    await expect(collect(readEvents({ from: 'nope', to: '2026-02-02', dir }))).rejects.toBeInstanceOf(TypeError)
    await expect(collect(readEvents({ from: '2026-02-02', to: new Date('x'), dir }))).rejects.toBeInstanceOf(TypeError)
    expect(await collect(readEvents({ from: '2026-02-03', to: '2026-02-01', dir }))).toEqual([])
    expect(await collect(readEvents({ from: '2026-02-01', to: '2026-02-03', dir: join(base, 'none') }))).toEqual([])
  })

  it('type guards', async () => {
    const es = await collect(readEvents({ from: '2026-01-31', to: '2026-02-02', dir }))
    expect(es.filter(isSendEvent).map((e) => (e as any).n)).toEqual([1, 3])
    expect(es.filter(isKeyEvent).map((e) => e.keys)).toEqual([['y']])
    expect(es.filter(isOperationEvent)).toHaveLength(3)
  })

  it('round-trip: lines written by scope() are read back (default dir from env)', async () => {
    const live = join(base, 'live')
    process.env.IST_MESSENGER_EVENTLOG_DIR = live
    process.env.IST_MESSENGER_EVENTLOG = '1'
    _resetForTests()
    const t0 = new Date()
    await scope({ event: 'send', to: 'ist--w1', from: 'mgr', caller: 'test' }, (r) => r.addText('[IDLE] hi'))
    await scope({ event: 'key', to: 'w1', from: 'mgr', caller: 'test' }, (r) => r.addKeys('y'))
    const es = await collect(readEvents({ from: t0, to: new Date(Date.now() + 1000) }))
    expect(es.map((e) => e.event)).toEqual(['send', 'key'])
    expect(es[0]).toMatchObject({ v: 1, to: 'w1', toTmux: 'ist--w1', len: 9, tag: 'idle' })
  })
})
