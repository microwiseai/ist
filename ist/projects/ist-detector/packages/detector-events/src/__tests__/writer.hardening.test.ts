/**
 * QA hardening (pre-publish): H1 retention never deletes today / invalid retention,
 * M4 invalid cap options, M3 re-stat before cap drop, M1 warn-once resets per UTC day.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  EventLog, pruneEventLogs, sanitizeRetentionDays, sanitizeCapBytes,
  DEFAULT_EVENT_LOG_MAX_DAY_BYTES, DEFAULT_EVENT_LOG_MAX_TOTAL_BYTES,
} from '../index.js'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evlog-hd-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

const NOW = new Date('2026-10-05T12:00:00.000Z')
const seed = () => {
  for (const n of ['2026-06-01.jsonl', '2026-10-04.jsonl', '2026-10-05.jsonl']) fs.writeFileSync(path.join(dir, n), 'x\n')
}

describe('H1: retention validation + never-today guard', () => {
  it.each([-1, 0, NaN, Infinity, -Infinity])('pruneEventLogs(retention=%s) → default 100 days, today kept', (days) => {
    seed()
    expect(pruneEventLogs(dir, days, NOW)).toEqual(['2026-06-01.jsonl'])
    expect(fs.readdirSync(dir).sort()).toEqual(['2026-10-04.jsonl', '2026-10-05.jsonl'])
  })

  it('a tiny valid retention still never deletes today', () => {
    seed()
    expect(pruneEventLogs(dir, 0.001, NOW).sort()).toEqual(['2026-06-01.jsonl', '2026-10-04.jsonl'])
    expect(fs.existsSync(path.join(dir, '2026-10-05.jsonl'))).toBe(true)
  })

  it('EventLog({retentionDays: NaN}) keeps today\'s existing lines and warns once', () => {
    fs.writeFileSync(path.join(dir, '2026-10-05.jsonl'), '{"v":1,"event":"heartbeat"}\n')
    const warn = vi.fn()
    const log = new EventLog({ dir, runId: 'R', now: () => NOW, retentionDays: NaN, warn })
    expect(log.retentionDays).toBe(100)
    log.emit('daemon_start', '')
    const lines = fs.readFileSync(path.join(dir, '2026-10-05.jsonl'), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/invalid option.*retentionDays=NaN/)
  })

  it('sanitizeRetentionDays', () => {
    expect(sanitizeRetentionDays(30)).toBe(30)
    expect(sanitizeRetentionDays(-5)).toBe(100)
    expect(sanitizeRetentionDays(NaN)).toBe(100)
  })
})

describe('M4: cap option validation', () => {
  it('non-finite → default + warning; negative → 0 (unlimited); valid untouched, no warning', () => {
    const warn = vi.fn()
    const log = new EventLog({ dir, maxDayBytes: NaN, maxTotalBytes: Infinity, warn })
    expect(log.maxDayBytes).toBe(DEFAULT_EVENT_LOG_MAX_DAY_BYTES)
    expect(log.maxTotalBytes).toBe(DEFAULT_EVENT_LOG_MAX_TOTAL_BYTES)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/maxDayBytes=NaN.*maxTotalBytes=Infinity/)

    const ok = vi.fn()
    const l2 = new EventLog({ dir, maxDayBytes: -1, maxTotalBytes: 1000.7, retentionDays: 30, warn: ok })
    expect(l2.maxDayBytes).toBe(0)
    expect(l2.maxTotalBytes).toBe(1000)
    expect(ok).not.toHaveBeenCalled()
    expect(sanitizeCapBytes(NaN, 7)).toBe(7)
  })
})

describe('M3: re-stat before a cap drop', () => {
  it('today\'s file deleted externally after the cap was hit → writing resumes the same day', () => {
    const warn = vi.fn()
    const log = new EventLog({ dir, runId: 'R', now: () => NOW, maxDayBytes: 300, maxTotalBytes: 0, warn })
    let dropped = false
    for (let i = 0; i < 20 && !dropped; i++) dropped = log.emit('heartbeat', '', { n: i }) === null
    expect(dropped).toBe(true)
    fs.rmSync(log.filePath())
    const r = log.emit('heartbeat', '', { n: 99 })
    expect(r).not.toBeNull()
    expect(fs.readFileSync(log.filePath(), 'utf8')).toContain('"n":99')
  })
})

describe('M1: warn-once resets per UTC day', () => {
  it('cap warning fires once per capped day', () => {
    let now = new Date('2026-10-05T10:00:00.000Z')
    const warn = vi.fn()
    const log = new EventLog({ dir, runId: 'R', now: () => now, maxDayBytes: 200, maxTotalBytes: 0, warn })
    for (let i = 0; i < 10; i++) log.emit('heartbeat', '', { n: i })
    expect(warn).toHaveBeenCalledTimes(1)
    now = new Date('2026-10-06T10:00:00.000Z')
    for (let i = 0; i < 10; i++) log.emit('heartbeat', '', { n: i })
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('write-failure warning fires once per day of failures', () => {
    const blocker = path.join(dir, 'file-not-dir')
    fs.writeFileSync(blocker, '')
    let now = new Date('2026-10-05T10:00:00.000Z')
    const warn = vi.fn()
    const log = new EventLog({ dir: path.join(blocker, 'events'), now: () => now, warn })
    log.emit('daemon_start', ''); log.emit('heartbeat', '')
    expect(warn).toHaveBeenCalledTimes(1)
    now = new Date('2026-10-06T10:00:00.000Z')
    log.emit('heartbeat', ''); log.emit('heartbeat', '')
    expect(warn).toHaveBeenCalledTimes(2)
  })
})

describe('N1: throwing warn sink', () => {
  it('emit never throws even if warn throws (cap path, write-fail path, invalid options)', () => {
    const boom = () => { throw new Error('sink down') }
    const now = new Date('2026-10-05T10:00:00.000Z')
    const capped = new EventLog({ dir, runId: 'R', now: () => now, maxDayBytes: 150, maxTotalBytes: NaN, warn: boom })
    expect(() => { for (let i = 0; i < 10; i++) capped.emit('heartbeat', '', { n: i }) }).not.toThrow()
    const blocker = path.join(dir, 'file-not-dir')
    fs.writeFileSync(blocker, '')
    const failing = new EventLog({ dir: path.join(blocker, 'x'), now: () => now, warn: boom })
    expect(() => { expect(failing.emit('daemon_start', '')).toBeNull() }).not.toThrow()
  })
})
