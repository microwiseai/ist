/**
 * Structured detector event log (JSONL) — unit tests:
 * schema, seq, UTC daily rollover, retention prune, write-failure tolerance.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  EventLog, pruneEventLogs, resolveEventLogDir, resolveRetentionDays, newRunId, utcDay,
  DEFAULT_EVENT_LOG_RETENTION_DAYS, DEFAULT_HEARTBEAT_SEC, resolveHeartbeatSec, repairEventLogTail,
} from '../index.js'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evlog-')) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

function readLines(file: string): any[] {
  return fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l))
}

describe('EventLog schema + seq', () => {
  it('writes v1 lines with ts/run/seq/event/session and only defined optional fields', () => {
    const now = new Date('2026-10-05T08:15:02.123Z')
    const log = new EventLog({ dir: path.join(dir, 'nested', 'events'), runId: 'R1', now: () => now })
    log.emit('daemon_start', '', { pid: 4242 })
    log.emit('snapshot', 'alpha', { to: undefined, cliType: 'claude', profile: 'tda-worker', pid: 77 })
    log.emit('status', 'alpha', { from: undefined, to: 'idle' })
    log.emit('status', 'alpha', { from: 'idle', to: 'stuck' })
    log.emit('session_ended', 'alpha', { from: 'stuck', reason: 'tmux_gone' })

    const file = path.join(dir, 'nested', 'events', '2026-10-05.jsonl')
    const lines = readLines(file)
    expect(lines).toEqual([
      { v: 1, ts: '2026-10-05T08:15:02.123Z', run: 'R1', seq: 1, event: 'daemon_start', session: '', pid: 4242 },
      { v: 1, ts: '2026-10-05T08:15:02.123Z', run: 'R1', seq: 2, event: 'snapshot', session: 'alpha', cliType: 'claude', profile: 'tda-worker', pid: 77 },
      { v: 1, ts: '2026-10-05T08:15:02.123Z', run: 'R1', seq: 3, event: 'status', session: 'alpha', to: 'idle' },
      { v: 1, ts: '2026-10-05T08:15:02.123Z', run: 'R1', seq: 4, event: 'status', session: 'alpha', from: 'idle', to: 'stuck' },
      { v: 1, ts: '2026-10-05T08:15:02.123Z', run: 'R1', seq: 5, event: 'session_ended', session: 'alpha', from: 'stuck', reason: 'tmux_gone' },
    ])
    // key order is stable (v first) for grep-friendliness
    expect(fs.readFileSync(file, 'utf8').startsWith('{"v":1,"ts":')).toBe(true)
  })

  it('run id is unique per instance and contains pid', () => {
    const a = newRunId(new Date('2026-10-05T00:00:00.000Z'), 111)
    const b = newRunId(new Date('2026-10-05T00:00:00.000Z'), 111)
    expect(a).toMatch(/^20261005T000000000Z-111-[0-9a-f]{6}$/)
    expect(a).not.toBe(b)
    expect(new EventLog({ dir }).runId).not.toBe(new EventLog({ dir }).runId)
  })
})

describe('EventLog daily rollover (UTC)', () => {
  it('switches file at UTC midnight while seq keeps increasing within the run', () => {
    let now = new Date('2026-10-05T23:59:59.999Z')
    const log = new EventLog({ dir, runId: 'R', now: () => now })
    log.emit('status', 's', { from: 'idle', to: 'active' })
    now = new Date('2026-10-06T00:00:00.000Z')
    log.emit('status', 's', { from: 'active', to: 'idle' })

    const d1 = readLines(path.join(dir, '2026-10-05.jsonl'))
    const d2 = readLines(path.join(dir, '2026-10-06.jsonl'))
    expect(d1.map(l => l.seq)).toEqual([1])
    expect(d2.map(l => l.seq)).toEqual([2])
    expect(d2[0].ts).toBe('2026-10-06T00:00:00.000Z')
  })

  it('uses the UTC date, not local time', () => {
    expect(utcDay(new Date('2026-10-05T23:30:00.000-05:00'))).toBe('2026-10-06')
  })

  it('appends to an existing day file (append-only)', () => {
    const now = new Date('2026-10-05T01:00:00.000Z')
    new EventLog({ dir, runId: 'A', now: () => now }).emit('daemon_start', '')
    new EventLog({ dir, runId: 'B', now: () => now }).emit('daemon_start', '')
    expect(readLines(path.join(dir, '2026-10-05.jsonl')).map(l => l.run)).toEqual(['A', 'B'])
  })
})

describe('retention', () => {
  it('deletes only YYYY-MM-DD.jsonl files older than retentionDays', () => {
    for (const n of ['2026-06-26.jsonl', '2026-06-27.jsonl', '2026-10-05.jsonl', 'notes.txt', '2020-01-01.json']) {
      fs.writeFileSync(path.join(dir, n), 'x\n')
    }
    // now 2026-10-05, 100 days → cutoff 2026-06-27 (kept); 2026-06-26 deleted
    const deleted = pruneEventLogs(dir, 100, new Date('2026-10-05T12:00:00.000Z'))
    expect(deleted).toEqual(['2026-06-26.jsonl'])
    expect(fs.readdirSync(dir).sort()).toEqual(['2020-01-01.json', '2026-06-27.jsonl', '2026-10-05.jsonl', 'notes.txt'])
  })

  it('prunes on first emit and again once the UTC day changes (not on every emit)', () => {
    let now = new Date('2026-10-05T12:00:00.000Z')
    const log = new EventLog({ dir, runId: 'R', retentionDays: 90, now: () => now })
    fs.writeFileSync(path.join(dir, '2026-07-06.jsonl'), 'x\n') // 91 days before 10-05
    log.emit('daemon_start', '')
    expect(fs.existsSync(path.join(dir, '2026-07-06.jsonl'))).toBe(false)

    fs.writeFileSync(path.join(dir, '2026-07-07.jsonl'), 'x\n') // 90 days → kept today
    log.emit('status', 's', { to: 'idle' })
    expect(fs.existsSync(path.join(dir, '2026-07-07.jsonl'))).toBe(true)

    now = new Date('2026-10-06T00:00:01.000Z') // next day → 91 days old
    log.maybePrune()
    expect(fs.existsSync(path.join(dir, '2026-07-07.jsonl'))).toBe(false)
  })

  it('pruneEventLogs on a missing dir is a no-op', () => {
    expect(pruneEventLogs(path.join(dir, 'nope'), 100)).toEqual([])
  })

  it('retention defaults to 100 days and is env-overridable', () => {
    expect(DEFAULT_EVENT_LOG_RETENTION_DAYS).toBe(100)
    expect(resolveRetentionDays({})).toBe(100)
    expect(resolveRetentionDays({ IST_DETECTOR_EVENTS_RETENTION_DAYS: '120' })).toBe(120)
    expect(resolveRetentionDays({ IST_DETECTOR_EVENTS_RETENTION_DAYS: 'junk' })).toBe(100)
  })

  it('default dir is <IST_LOG_DIR|~/.ist/logs>/detector-events', () => {
    expect(resolveEventLogDir({ HOME: '/h' })).toBe('/h/.ist/logs/detector-events')
    expect(resolveEventLogDir({ HOME: '/h', IST_LOG_DIR: '/l' })).toBe('/l/detector-events')
    expect(resolveEventLogDir({ HOME: '/h', IST_DETECTOR_EVENTS_DIR: '/x' })).toBe('/x')
  })
})

describe('write failures', () => {
  it('never throws and warns only once', () => {
    const blocker = path.join(dir, 'file-not-dir')
    fs.writeFileSync(blocker, '')
    const warn = vi.fn()
    const log = new EventLog({ dir: path.join(blocker, 'events'), warn })
    expect(() => {
      expect(log.emit('daemon_start', '')).toBeNull()
      expect(log.emit('status', 's', { to: 'idle' })).toBeNull()
    }).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('heartbeat event', () => {
  it('interval: default 60s, env-overridable, <=0 disables, invalid → default', () => {
    expect(DEFAULT_HEARTBEAT_SEC).toBe(60)
    expect(resolveHeartbeatSec({})).toBe(60)
    expect(resolveHeartbeatSec({ IST_DETECTOR_HEARTBEAT_SEC: '' })).toBe(60)
    expect(resolveHeartbeatSec({ IST_DETECTOR_HEARTBEAT_SEC: '30' })).toBe(30)
    expect(resolveHeartbeatSec({ IST_DETECTOR_HEARTBEAT_SEC: ' 2.5 ' })).toBe(2.5)
    expect(resolveHeartbeatSec({ IST_DETECTOR_HEARTBEAT_SEC: '0' })).toBe(0)
    expect(resolveHeartbeatSec({ IST_DETECTOR_HEARTBEAT_SEC: '-5' })).toBe(0)
    expect(resolveHeartbeatSec({ IST_DETECTOR_HEARTBEAT_SEC: 'abc' })).toBe(60)
    expect(resolveHeartbeatSec({ IST_DETECTOR_HEARTBEAT_SEC: '10s' })).toBe(60)
  })

  it('writes v1 heartbeat lines with session "" and n (n=0 kept), sharing seq', () => {
    const now = new Date('2026-10-07T10:00:00.000Z')
    const log = new EventLog({ dir, runId: 'R', now: () => now })
    log.emit('daemon_start', '', { pid: 1 })
    log.emit('heartbeat', '', { n: 0 })
    log.emit('heartbeat', '', { n: 3 })
    const lines = readLines(log.filePath())
    expect(lines[1]).toEqual({ v: 1, ts: '2026-10-07T10:00:00.000Z', run: 'R', seq: 2, event: 'heartbeat', session: '', n: 0 })
    expect(lines[2]).toMatchObject({ seq: 3, event: 'heartbeat', n: 3 })
  })
})

describe('trailing NUL repair on open', () => {
  const NUL = (k: number) => Buffer.alloc(k)

  it('NUL-only file → truncated to empty, then the record is appended cleanly', () => {
    const now = new Date('2026-10-07T10:00:00.000Z')
    const log = new EventLog({ dir, runId: 'R', now: () => now })
    fs.writeFileSync(log.filePath(), NUL(4096))
    log.emit('daemon_start', '')
    const raw = fs.readFileSync(log.filePath())
    expect(raw.includes(0)).toBe(false)
    expect(readLines(log.filePath()).map(e => e.event)).toEqual(['daemon_start'])
  })

  it('complete line + partial line + NULs → NULs removed, newline added, middle untouched', () => {
    const now = new Date('2026-10-07T10:00:00.000Z')
    const log = new EventLog({ dir, runId: 'R', now: () => now })
    const good = '{"v":1,"event":"status"}\n'
    const partial = '{"v":1,"ev'
    fs.writeFileSync(log.filePath(), Buffer.concat([Buffer.from(good + partial), NUL(70000)]))
    log.emit('daemon_start', '')
    const text = fs.readFileSync(log.filePath(), 'utf8')
    expect(text.includes('\0')).toBe(false)
    const lines = text.split('\n')
    expect(lines[0]).toBe('{"v":1,"event":"status"}')
    expect(lines[1]).toBe(partial)
    expect(JSON.parse(lines[2]).event).toBe('daemon_start')
    expect(lines[3]).toBe('')
  })

  it('normal file (ends with newline) is unchanged before the append', () => {
    const now = new Date('2026-10-07T10:00:00.000Z')
    const log = new EventLog({ dir, runId: 'R', now: () => now })
    const before = '{"v":1,"event":"status"}\n{"v":1,"event":"heartbeat"}\n'
    fs.writeFileSync(log.filePath(), before)
    expect(repairEventLogTail(log.filePath())).toBe(false)
    expect(fs.readFileSync(log.filePath(), 'utf8')).toBe(before)
    log.emit('daemon_start', '')
    const text = fs.readFileSync(log.filePath(), 'utf8')
    expect(text.startsWith(before)).toBe(true)
  })

  it('NULs in the middle of the file are not touched (only the trailing run)', () => {
    const f = path.join(dir, 'x.jsonl')
    const mid = Buffer.concat([Buffer.from('a\n'), NUL(3), Buffer.from('b\n'), NUL(5)])
    fs.writeFileSync(f, mid)
    expect(repairEventLogTail(f)).toBe(true)
    expect(fs.readFileSync(f)).toEqual(Buffer.concat([Buffer.from('a\n'), NUL(3), Buffer.from('b\n')]))
  })

  it('missing / empty file → no-op', () => {
    expect(repairEventLogTail(path.join(dir, 'nope.jsonl'))).toBe(false)
    const f = path.join(dir, 'empty.jsonl')
    fs.writeFileSync(f, '')
    expect(repairEventLogTail(f)).toBe(false)
    expect(fs.readFileSync(f).length).toBe(0)
  })

  it('repairs once at startup and again on UTC day switch (not per emit)', () => {
    let now = new Date('2026-10-07T23:59:59.000Z')
    const log = new EventLog({ dir, runId: 'R', now: () => now })
    const day1 = log.filePath()
    fs.writeFileSync(day1, Buffer.concat([Buffer.from('x\n'), NUL(8)]))
    log.emit('daemon_start', '')
    // NULs appearing after open are NOT repaired mid-file-session (only on open)
    fs.appendFileSync(day1, NUL(2))
    log.emit('heartbeat', '', { n: 1 })
    expect(fs.readFileSync(day1).includes(0)).toBe(true)

    now = new Date('2026-10-08T00:00:01.000Z')
    const day2 = log.filePath()
    fs.writeFileSync(day2, Buffer.concat([Buffer.from('{"partial'), NUL(16)]))
    log.emit('heartbeat', '', { n: 1 })
    const text2 = fs.readFileSync(day2, 'utf8')
    expect(text2.includes('\0')).toBe(false)
    expect(text2.split('\n')[0]).toBe('{"partial')
    expect(JSON.parse(text2.split('\n')[1])).toMatchObject({ event: 'heartbeat', seq: 3 })
  })
})
