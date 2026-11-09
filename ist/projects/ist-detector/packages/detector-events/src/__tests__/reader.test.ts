/**
 * Reader: date-range iteration, passthrough of unknown fields/events, broken-line skip.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  EventLog, readEvents, listEventLogDays, parseEventLine,
  type DetectorEventRecord, type SkippedLine,
} from '../index.js'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evlog-rd-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

async function collect(it: AsyncIterable<DetectorEventRecord>): Promise<DetectorEventRecord[]> {
  const out: DetectorEventRecord[] = []
  for await (const e of it) out.push(e)
  return out
}

function writeDay(day: string, lines: (string | object)[]): void {
  fs.writeFileSync(path.join(dir, `${day}.jsonl`),
    lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n')
}

describe('readEvents', () => {
  it('round-trips records written by EventLog across day files, in order, exposing v', async () => {
    let now = new Date('2026-10-05T23:59:59.000Z')
    const log = new EventLog({ dir, runId: 'R', now: () => now })
    log.emit('daemon_start', '', { pid: 1 })
    log.emit('status', 'a', { to: 'idle' })
    now = new Date('2026-10-06T00:00:01.000Z')
    log.emit('status', 'a', { from: 'idle', to: 'active' })
    const ev = await collect(readEvents({ dir }))
    expect(ev.map(e => [e.seq, e.event])).toEqual([[1, 'daemon_start'], [2, 'status'], [3, 'status']])
    expect(ev.every(e => e.v === 1)).toBe(true)
    expect(ev[2]).toEqual({ v: 1, ts: '2026-10-06T00:00:01.000Z', run: 'R', seq: 3, event: 'status', session: 'a', from: 'idle', to: 'active' })
  })

  it('filters by inclusive UTC day range (string or Date)', async () => {
    for (const d of ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04']) {
      writeDay(d, [{ v: 1, event: 'heartbeat', ts: `${d}T01:00:00.000Z` }])
    }
    const days = async (o: object) => (await collect(readEvents({ dir, ...o }))).map(e => (e.ts as string).slice(0, 10))
    expect(await days({ from: '2026-10-02', to: '2026-10-03' })).toEqual(['2026-10-02', '2026-10-03'])
    expect(await days({ from: '2026-10-03' })).toEqual(['2026-10-03', '2026-10-04'])
    expect(await days({ to: '2026-10-01' })).toEqual(['2026-10-01'])
    expect(await days({ from: new Date('2026-10-04T23:00:00.000Z') })).toEqual(['2026-10-04'])
    expect(await days({ from: '2026-10-05' })).toEqual([])
  })

  it('passes unknown fields, events and reasons through untouched (and future v)', async () => {
    writeDay('2026-10-05', [
      { v: 1, event: 'status', session: 'a', to: 'idle', extra: { nested: true } },
      { v: 1, event: 'brand_new_event', session: '', foo: 42 },
      { v: 1, event: 'session_ended', session: 'a', reason: 'some_future_reason' },
      { v: 2, event: 'status', session: 'a', newShape: 'x' },
    ])
    const ev = await collect(readEvents({ dir }))
    expect(ev).toEqual([
      { v: 1, event: 'status', session: 'a', to: 'idle', extra: { nested: true } },
      { v: 1, event: 'brand_new_event', session: '', foo: 42 },
      { v: 1, event: 'session_ended', session: 'a', reason: 'some_future_reason' },
      { v: 2, event: 'status', session: 'a', newShape: 'x' },
    ])
  })

  it('skips broken lines without throwing and reports them via onSkip', async () => {
    const good = { v: 1, event: 'heartbeat', n: 1 }
    fs.writeFileSync(path.join(dir, '2026-10-05.jsonl'), [
      JSON.stringify(good),
      '{"v":1,"ev',            // partial line (crash)
      '\0\0\0\0',              // NUL garbage
      '[1,2,3]',               // non-object
      '"str"',                 // non-object
      '{"event":"status"}',    // no v
      '{"v":1}',               // no event
      '',                      // blank
      '   ',                   // whitespace
      JSON.stringify({ ...good, n: 2 }) + '\r',
    ].join('\n'))             // no trailing newline on the last line
    const skipped: SkippedLine[] = []
    const ev = await collect(readEvents({ dir, onSkip: s => skipped.push(s) }))
    expect(ev.map(e => e.n)).toEqual([1, 2])
    expect(skipped.map(s => [s.line, s.reason])).toEqual([
      [2, 'parse'], [3, 'parse'], [4, 'invalid'], [5, 'invalid'], [6, 'invalid'], [7, 'invalid'],
    ])
  })

  it('a throwing onSkip does not break iteration', async () => {
    writeDay('2026-10-05', ['garbage', { v: 1, event: 'heartbeat' }])
    const ev = await collect(readEvents({ dir, onSkip: () => { throw new Error('boom') } }))
    expect(ev).toHaveLength(1)
  })

  it('missing dir → nothing; foreign files ignored', async () => {
    expect(await collect(readEvents({ dir: path.join(dir, 'nope') }))).toEqual([])
    fs.writeFileSync(path.join(dir, 'notes.txt'), '{"v":1,"event":"x"}\n')
    fs.writeFileSync(path.join(dir, '2026-10-05.json'), '{"v":1,"event":"x"}\n')
    writeDay('2026-10-05', [{ v: 1, event: 'heartbeat' }])
    expect(await collect(readEvents({ dir }))).toHaveLength(1)
    expect(listEventLogDays(dir)).toEqual(['2026-10-05'])
  })

  it('default dir follows IST_DETECTOR_EVENTS_DIR', async () => {
    const prev = process.env.IST_DETECTOR_EVENTS_DIR
    process.env.IST_DETECTOR_EVENTS_DIR = dir
    try {
      writeDay('2026-10-05', [{ v: 1, event: 'heartbeat' }])
      expect(await collect(readEvents())).toHaveLength(1)
    } finally {
      if (prev === undefined) delete process.env.IST_DETECTOR_EVENTS_DIR
      else process.env.IST_DETECTOR_EVENTS_DIR = prev
    }
  })

  it('invalid from/to is a RangeError (API misuse), not a silent full read', async () => {
    await expect(collect(readEvents({ dir, from: '2026/10/05' }))).rejects.toThrow(RangeError)
    await expect(collect(readEvents({ dir, to: new Date('nope') }))).rejects.toThrow(RangeError)
  })

  it('early break releases the file (no leak / no throw)', async () => {
    writeDay('2026-10-05', Array.from({ length: 1000 }, (_, i) => ({ v: 1, event: 'heartbeat', n: i })))
    let count = 0
    for await (const _ of readEvents({ dir })) { if (++count === 3) break }
    expect(count).toBe(3)
  })
})

describe('parseEventLine', () => {
  it('returns record or skip reason', () => {
    expect(parseEventLine('{"v":1,"event":"x","k":1}')).toEqual({ v: 1, event: 'x', k: 1 })
    expect(parseEventLine('nope')).toBe('parse')
    expect(parseEventLine('null')).toBe('invalid')
    expect(parseEventLine('{"v":"1","event":"x"}')).toBe('invalid')
  })
})
