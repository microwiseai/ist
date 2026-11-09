/**
 * Disk caps: per-day file cap (drop + warn once, resume next UTC day) and total
 * directory cap (oldest daily files deleted at prune time, never today's).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  EventLog, pruneEventLogs, resolveMaxDayBytes, resolveMaxTotalBytes,
  DEFAULT_EVENT_LOG_MAX_DAY_BYTES, DEFAULT_EVENT_LOG_MAX_TOTAL_BYTES,
} from '../index.js'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evlog-cap-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

const MB = 1024 * 1024

describe('cap env resolution', () => {
  it('defaults 50 MB/day and 1024 MB total; MB env override; 0/negative = unlimited; junk = default', () => {
    expect(DEFAULT_EVENT_LOG_MAX_DAY_BYTES).toBe(50 * MB)
    expect(DEFAULT_EVENT_LOG_MAX_TOTAL_BYTES).toBe(1024 * MB)
    expect(resolveMaxDayBytes({})).toBe(50 * MB)
    expect(resolveMaxDayBytes({ IST_DETECTOR_EVENTS_MAX_DAY_MB: '10' })).toBe(10 * MB)
    expect(resolveMaxDayBytes({ IST_DETECTOR_EVENTS_MAX_DAY_MB: '0.5' })).toBe(MB / 2)
    expect(resolveMaxDayBytes({ IST_DETECTOR_EVENTS_MAX_DAY_MB: '0' })).toBe(0)
    expect(resolveMaxDayBytes({ IST_DETECTOR_EVENTS_MAX_DAY_MB: '-1' })).toBe(0)
    expect(resolveMaxDayBytes({ IST_DETECTOR_EVENTS_MAX_DAY_MB: 'big' })).toBe(50 * MB)
    expect(resolveMaxTotalBytes({})).toBe(1024 * MB)
    expect(resolveMaxTotalBytes({ IST_DETECTOR_EVENTS_MAX_TOTAL_MB: '200' })).toBe(200 * MB)
    expect(resolveMaxTotalBytes({ IST_DETECTOR_EVENTS_MAX_TOTAL_MB: '0' })).toBe(0)
  })

  it('EventLog picks caps from env when not given', () => {
    const prev = process.env.IST_DETECTOR_EVENTS_MAX_DAY_MB
    process.env.IST_DETECTOR_EVENTS_MAX_DAY_MB = '3'
    try {
      expect(new EventLog({ dir }).maxDayBytes).toBe(3 * MB)
    } finally {
      if (prev === undefined) delete process.env.IST_DETECTOR_EVENTS_MAX_DAY_MB
      else process.env.IST_DETECTOR_EVENTS_MAX_DAY_MB = prev
    }
  })
})

describe('per-day cap', () => {
  it('drops events once the day file would exceed the cap, warns once, seq gaps, resumes next day', () => {
    let now = new Date('2026-10-05T10:00:00.000Z')
    const warn = vi.fn()
    const log = new EventLog({ dir, runId: 'R', now: () => now, maxDayBytes: 300, maxTotalBytes: 0, warn })
    const written: number[] = []
    for (let i = 0; i < 10; i++) {
      const r = log.emit('heartbeat', '', { n: i })
      if (r) written.push(r.seq)
    }
    const file = path.join(dir, '2026-10-05.jsonl')
    expect(fs.statSync(file).size).toBeLessThanOrEqual(300)
    expect(written.length).toBeGreaterThan(0)
    expect(written.length).toBeLessThan(10)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/daily cap/)

    now = new Date('2026-10-06T00:00:01.000Z')
    const r = log.emit('heartbeat', '', { n: 1 })
    expect(r).not.toBeNull()
    expect(r!.seq).toBe(11) // dropped events consumed seq → visible gap
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('counts bytes already in the day file (e.g. previous run)', () => {
    const now = new Date('2026-10-05T10:00:00.000Z')
    fs.writeFileSync(path.join(dir, '2026-10-05.jsonl'), 'x'.repeat(199) + '\n')
    const log = new EventLog({ dir, runId: 'R', now: () => now, maxDayBytes: 210, maxTotalBytes: 0, warn: () => {} })
    expect(log.emit('daemon_start', '')).toBeNull()
  })

  it('maxDayBytes 0 = unlimited', () => {
    const now = new Date('2026-10-05T10:00:00.000Z')
    const log = new EventLog({ dir, runId: 'R', now: () => now, maxDayBytes: 0, maxTotalBytes: 0 })
    for (let i = 0; i < 50; i++) expect(log.emit('heartbeat', '', { n: i })).not.toBeNull()
  })
})

describe('total cap', () => {
  it('deletes oldest daily files until under the cap, never today, ignores foreign files', () => {
    const files: Record<string, number> = {
      '2026-10-01.jsonl': 100, '2026-10-02.jsonl': 100, '2026-10-03.jsonl': 100,
      '2026-10-04.jsonl': 100, '2026-10-05.jsonl': 100, 'notes.txt': 10_000,
    }
    for (const [n, size] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), 'x'.repeat(size))
    const deleted = pruneEventLogs(dir, 100, new Date('2026-10-05T12:00:00.000Z'), 250)
    expect(deleted).toEqual(['2026-10-01.jsonl', '2026-10-02.jsonl', '2026-10-03.jsonl'])
    expect(fs.readdirSync(dir).sort()).toEqual(['2026-10-04.jsonl', '2026-10-05.jsonl', 'notes.txt'])
  })

  it('keeps today even if it alone exceeds the cap', () => {
    fs.writeFileSync(path.join(dir, '2026-10-04.jsonl'), 'x'.repeat(10))
    fs.writeFileSync(path.join(dir, '2026-10-05.jsonl'), 'x'.repeat(500))
    expect(pruneEventLogs(dir, 100, new Date('2026-10-05T12:00:00.000Z'), 100)).toEqual(['2026-10-04.jsonl'])
    expect(fs.existsSync(path.join(dir, '2026-10-05.jsonl'))).toBe(true)
  })

  it('retention runs first, then the cap; 0 = no total cap', () => {
    fs.writeFileSync(path.join(dir, '2026-06-01.jsonl'), 'x'.repeat(10))
    fs.writeFileSync(path.join(dir, '2026-10-04.jsonl'), 'x'.repeat(1000))
    expect(pruneEventLogs(dir, 100, new Date('2026-10-05T12:00:00.000Z'), 0)).toEqual(['2026-06-01.jsonl'])
    expect(fs.existsSync(path.join(dir, '2026-10-04.jsonl'))).toBe(true)
  })

  it('EventLog applies the total cap on its startup prune', () => {
    fs.writeFileSync(path.join(dir, '2026-10-03.jsonl'), 'x'.repeat(400))
    fs.writeFileSync(path.join(dir, '2026-10-04.jsonl'), 'x'.repeat(400))
    const now = new Date('2026-10-05T12:00:00.000Z')
    const log = new EventLog({ dir, runId: 'R', now: () => now, maxTotalBytes: 500 })
    log.emit('daemon_start', '')
    expect(fs.readdirSync(dir).sort()).toEqual(['2026-10-04.jsonl', '2026-10-05.jsonl'])
  })
})
