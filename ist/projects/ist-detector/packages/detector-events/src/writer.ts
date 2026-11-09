/**
 * Detector event log writer (JSONL, append-only, one file per UTC day).
 *
 * Safety contract:
 *  - best-effort: emit()/maybePrune() NEVER throw — failures are warned once and dropped
 *  - non-blocking for the caller's main work: one small synchronous append per event
 *    (event rate is low: lifecycle + status transitions + 1 heartbeat/min); no fsync,
 *    no reads of existing records on the hot path
 *  - bounded disk use: retention (days) + per-day cap + total directory cap
 *  - records carry state metadata only (names, states, pids) — never screen/body text
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  EVENT_LOG_VERSION,
  DEFAULT_EVENT_LOG_RETENTION_DAYS,
  DEFAULT_EVENT_LOG_MAX_DAY_BYTES,
  DEFAULT_EVENT_LOG_MAX_TOTAL_BYTES,
  DEFAULT_HEARTBEAT_SEC,
  type DetectorEvent,
  type DetectorEventFields,
  type DetectorEventType,
} from './types.js'

export interface EventLogOptions {
  /** Directory for daily files (default: resolveEventLogDir()). */
  dir?: string
  /** Retention in days (default: IST_DETECTOR_EVENTS_RETENTION_DAYS env or 100). */
  retentionDays?: number
  /** Per-day file cap in bytes; 0 = unlimited (default: IST_DETECTOR_EVENTS_MAX_DAY_MB env or 50 MB). */
  maxDayBytes?: number
  /** Total directory cap in bytes; 0 = unlimited (default: IST_DETECTOR_EVENTS_MAX_TOTAL_MB env or 1024 MB). */
  maxTotalBytes?: number
  /** Run id (default: random). */
  runId?: string
  /** Clock (tests). */
  now?: () => Date
  /** Warning sink (default console.warn). Called at most once per kind (write failure / day cap) per UTC day, plus once for invalid options. */
  warn?: (msg: string) => void
}

const DAY_MS = 24 * 60 * 60 * 1000
const MB = 1024 * 1024
/** Daily file name pattern (YYYY-MM-DD.jsonl). */
export const EVENT_LOG_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

export function resolveEventLogDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.IST_DETECTOR_EVENTS_DIR) return env.IST_DETECTOR_EVENTS_DIR
  const base = env.IST_LOG_DIR ?? `${env.HOME}/.ist/logs`
  return path.join(base, 'detector-events')
}

export function resolveRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = parseInt(env.IST_DETECTOR_EVENTS_RETENTION_DAYS ?? '', 10)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_EVENT_LOG_RETENTION_DAYS
}

/** MB env → bytes. Unset / unparsable → fallback; 0 or negative → 0 (unlimited). */
function resolveMbEnv(raw: string | undefined, fallbackBytes: number): number {
  if (raw === undefined || raw.trim() === '') return fallbackBytes
  const n = Number(raw.trim())
  if (!Number.isFinite(n)) return fallbackBytes
  return n > 0 ? Math.floor(n * MB) : 0
}

/** Per-day cap from IST_DETECTOR_EVENTS_MAX_DAY_MB (default 50 MB; `0` = unlimited). */
export function resolveMaxDayBytes(env: NodeJS.ProcessEnv = process.env): number {
  return resolveMbEnv(env.IST_DETECTOR_EVENTS_MAX_DAY_MB, DEFAULT_EVENT_LOG_MAX_DAY_BYTES)
}

/** Total cap from IST_DETECTOR_EVENTS_MAX_TOTAL_MB (default 1024 MB; `0` = unlimited). */
export function resolveMaxTotalBytes(env: NodeJS.ProcessEnv = process.env): number {
  return resolveMbEnv(env.IST_DETECTOR_EVENTS_MAX_TOTAL_MB, DEFAULT_EVENT_LOG_MAX_TOTAL_BYTES)
}

/**
 * Heartbeat interval in seconds from IST_DETECTOR_HEARTBEAT_SEC.
 * Unset / unparsable → DEFAULT_HEARTBEAT_SEC; 0 or negative → 0 (disabled).
 */
export function resolveHeartbeatSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.IST_DETECTOR_HEARTBEAT_SEC
  if (raw === undefined || raw.trim() === '') return DEFAULT_HEARTBEAT_SEC
  const n = Number(raw.trim())
  if (!Number.isFinite(n)) return DEFAULT_HEARTBEAT_SEC
  return n > 0 ? n : 0
}

/**
 * Best-effort tail repair before appending to an existing daily file: a crash /
 * power loss can leave the file ending in a run of NUL bytes (preallocated but
 * never written). Trailing NULs are truncated away and, if the last remaining
 * byte is not '\n' (partial line), a '\n' is appended so the next record starts
 * on its own line. Bytes before the trailing NUL run are never touched.
 * Missing file → no-op. Throws on I/O failure (caller swallows).
 * Returns true if the file was modified.
 */
export function repairEventLogTail(file: string): boolean {
  let fd: number
  try { fd = fs.openSync(file, 'r+') } catch (err: any) {
    if (err?.code === 'ENOENT') return false
    throw err
  }
  try {
    const size = fs.fstatSync(fd).size
    if (size === 0) return false
    const CHUNK = 64 * 1024
    const buf = Buffer.alloc(CHUNK)
    let end = size // exclusive end of the non-NUL content
    scan: while (end > 0) {
      const start = Math.max(0, end - CHUNK)
      const len = end - start
      fs.readSync(fd, buf, 0, len, start)
      for (let i = len - 1; i >= 0; i--) {
        if (buf[i] !== 0) { end = start + i + 1; break scan }
      }
      end = start
    }
    let modified = false
    if (end < size) { fs.ftruncateSync(fd, end); modified = true }
    if (end > 0) {
      const last = Buffer.alloc(1)
      fs.readSync(fd, last, 0, 1, end - 1)
      if (last[0] !== 0x0a) { fs.writeSync(fd, '\n', end); modified = true }
    }
    return modified
  } finally {
    fs.closeSync(fd)
  }
}

/** UTC date (YYYY-MM-DD) used as the daily file name. */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/**
 * Per-process unique run id: compact UTC start time (ms) + pid + random suffix,
 * e.g. "20261005T081502123Z-4242-9f3a1c". Consumers detect daemon restarts by a
 * change of `run` (daemon_stop is best-effort and may be missing).
 */
export function newRunId(now: Date = new Date(), pid: number = process.pid): string {
  const t = now.toISOString().replace(/[-:.]/g, '')
  return `${t}-${pid}-${randomBytes(3).toString('hex')}`
}

/** Retention days as given, or DEFAULT_EVENT_LOG_RETENTION_DAYS when not a finite number > 0. */
export function sanitizeRetentionDays(days: number): number {
  return Number.isFinite(days) && days > 0 ? days : DEFAULT_EVENT_LOG_RETENTION_DAYS
}

/** Cap in bytes as given (<= 0 → 0 = unlimited), or `fallback` when not a finite number. */
export function sanitizeCapBytes(bytes: number, fallback: number): number {
  if (!Number.isFinite(bytes)) return fallback
  return bytes > 0 ? Math.floor(bytes) : 0
}

/**
 * Delete daily files whose UTC date is more than `retentionDays` days before `now`
 * (an invalid `retentionDays` — non-finite or <= 0 — means the default 100; today's
 * file is never deleted),
 * then — if `maxTotalBytes` > 0 and the remaining daily files exceed it — delete the
 * oldest daily files (never today's) until the total fits.
 * Only touches files matching YYYY-MM-DD.jsonl. Never throws; returns deleted names.
 */
export function pruneEventLogs(
  dir: string,
  retentionDays: number,
  now: Date = new Date(),
  maxTotalBytes = 0,
): string[] {
  const deleted: string[] = []
  let names: string[]
  try { names = fs.readdirSync(dir) } catch { return deleted }
  const today = utcDay(now)
  const todayMs = Date.parse(`${today}T00:00:00Z`)
  const cutoffMs = todayMs - sanitizeRetentionDays(retentionDays) * DAY_MS
  const todayFile = `${today}.jsonl`
  const kept: string[] = []
  for (const name of names) {
    const m = EVENT_LOG_FILE_RE.exec(name)
    if (!m) continue
    const dayMs = Date.parse(`${m[1]}T00:00:00Z`)
    if (!Number.isFinite(dayMs)) continue
    if (dayMs >= cutoffMs || name === todayFile) { kept.push(name); continue }
    try { fs.rmSync(path.join(dir, name), { force: true }); deleted.push(name) } catch { /* ignore */ }
  }
  if (maxTotalBytes > 0 && kept.length > 0) {
    kept.sort()
    const sizes = new Map<string, number>()
    let total = 0
    for (const name of kept) {
      let size = 0
      try { size = fs.statSync(path.join(dir, name)).size } catch { /* vanished */ }
      sizes.set(name, size)
      total += size
    }
    for (const name of kept) {
      if (total <= maxTotalBytes) break
      if (name === todayFile) continue // never delete the file being written
      try {
        fs.rmSync(path.join(dir, name), { force: true })
        deleted.push(name)
        total -= sizes.get(name) ?? 0
      } catch { /* ignore */ }
    }
  }
  return deleted
}

export class EventLog {
  readonly dir: string
  readonly runId: string
  readonly retentionDays: number
  readonly maxDayBytes: number
  readonly maxTotalBytes: number
  private seq = 0
  private warned = false
  private capWarned = false
  /** UTC day the warn-once flags belong to (reset on day switch → one warning per kind per day). */
  private warnDay: string | null = null
  private dirReady = false
  private lastPruneDay: string | null = null
  /** Daily file whose tail was last repaired (startup + each UTC day switch). */
  private openedFile: string | null = null
  /** Size of openedFile as tracked by this instance (stat on open + bytes appended). */
  private openedBytes = 0
  private readonly now: () => Date
  private readonly warnFn: (msg: string) => void

  constructor(opts: EventLogOptions = {}) {
    this.dir = opts.dir ?? resolveEventLogDir()
    this.now = opts.now ?? (() => new Date())
    this.runId = opts.runId ?? newRunId(this.now())
    const sink = opts.warn ?? ((m: string) => console.warn(m))
    // A throwing warn sink must never break the never-throw contract of emit().
    this.warnFn = (m) => { try { sink(m) } catch { /* ignore */ } }
    // Options are validated (env values are already validated by the resolve* helpers).
    const bad: string[] = []
    if (opts.retentionDays !== undefined) {
      this.retentionDays = sanitizeRetentionDays(opts.retentionDays)
      if (this.retentionDays !== opts.retentionDays) bad.push(`retentionDays=${opts.retentionDays}`)
    } else this.retentionDays = resolveRetentionDays()
    if (opts.maxDayBytes !== undefined) {
      this.maxDayBytes = sanitizeCapBytes(opts.maxDayBytes, DEFAULT_EVENT_LOG_MAX_DAY_BYTES)
      if (!Number.isFinite(opts.maxDayBytes)) bad.push(`maxDayBytes=${opts.maxDayBytes}`)
    } else this.maxDayBytes = resolveMaxDayBytes()
    if (opts.maxTotalBytes !== undefined) {
      this.maxTotalBytes = sanitizeCapBytes(opts.maxTotalBytes, DEFAULT_EVENT_LOG_MAX_TOTAL_BYTES)
      if (!Number.isFinite(opts.maxTotalBytes)) bad.push(`maxTotalBytes=${opts.maxTotalBytes}`)
    } else this.maxTotalBytes = resolveMaxTotalBytes()
    if (bad.length > 0) {
      this.warnFn(`[Multi-Agent] event log: invalid option(s) ${bad.join(', ')} — using defaults`)
    }
  }

  /** Path of the daily file for `d` (default: now). */
  filePath(d: Date = this.now()): string {
    return path.join(this.dir, `${utcDay(d)}.jsonl`)
  }

  /** Run retention + total cap if not yet done for the current UTC day (startup + daily). Never throws. */
  maybePrune(): void {
    try {
      const day = utcDay(this.now())
      if (this.lastPruneDay === day) return
      this.lastPruneDay = day
      pruneEventLogs(this.dir, this.retentionDays, this.now(), this.maxTotalBytes)
    } catch { /* best-effort */ }
  }

  /**
   * Append one event. Never throws. Returns the record, or null if it was not written
   * (write failure or per-day cap reached). `seq` is consumed either way, so a dropped
   * event shows up as a seq gap.
   */
  emit(event: DetectorEventType, session: string, fields: DetectorEventFields = {}): DetectorEvent | null {
    try {
      const at = this.now()
      const day = utcDay(at)
      if (this.warnDay !== day) { this.warnDay = day; this.warned = false; this.capWarned = false }
      this.maybePrune()
      const rec: DetectorEvent = {
        v: EVENT_LOG_VERSION,
        ts: at.toISOString(),
        run: this.runId,
        seq: ++this.seq,
        event,
        session,
      }
      for (const k of ['from', 'to', 'cliType', 'profile', 'pid', 'reason', 'n'] as const) {
        const val = fields[k]
        if (val !== undefined && val !== null && val !== '') (rec as any)[k] = val
      }
      if (!this.dirReady) {
        fs.mkdirSync(this.dir, { recursive: true })
        this.dirReady = true
      }
      const file = this.filePath(at)
      if (this.openedFile !== file) {
        this.openedFile = file
        try { repairEventLogTail(file) } catch { /* best-effort: keep logging */ }
        try { this.openedBytes = fs.statSync(file).size } catch { this.openedBytes = 0 }
      }
      const line = JSON.stringify(rec) + '\n'
      const len = Buffer.byteLength(line)
      if (this.maxDayBytes > 0 && this.openedBytes + len > this.maxDayBytes) {
        // Re-check the real size before dropping (file may have been deleted/truncated externally).
        try { this.openedBytes = fs.statSync(file).size } catch { this.openedBytes = 0 }
      }
      if (this.maxDayBytes > 0 && this.openedBytes + len > this.maxDayBytes) {
        if (!this.capWarned) {
          this.capWarned = true
          this.warnFn(`[Multi-Agent] event log daily cap reached (${file}, ${this.maxDayBytes} bytes) — dropping events until the next UTC day`)
        }
        return null
      }
      fs.appendFileSync(file, line)
      this.openedBytes += len
      return rec
    } catch (err) {
      this.dirReady = false // retry mkdir next time (dir may have been removed)
      this.openedFile = null // and re-run tail repair on the next successful open
      if (!this.warned) {
        this.warned = true
        this.warnFn(`[Multi-Agent] event log write failed (${this.dir}) — continuing without it: ${err instanceof Error ? err.message : err}`)
      }
      return null
    }
  }
}
