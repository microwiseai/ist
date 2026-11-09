/**
 * istate event log writer (JSONL, append-only, one file per UTC day).
 *
 * Safety contract:
 *  1. best-effort: record() / maybePrune() NEVER throw — every failure (including a
 *     throwing warn sink) is swallowed and the event is dropped (record() → null)
 *  2. no locks, no waiting, no async queue: one small synchronous append per event;
 *     callers invoke it AFTER their own state write succeeded
 *  3. versioned (v:1)
 *  4. bounded disk use: retention 30 days, 5 MB/day (then drop for the rest of the day),
 *     50 MB total (prune oldest). Pruning runs at most once per UTC day across processes
 *     (marker file) — not on every write
 *  5. values are recorded as len + hash only, plaintext only for allowlisted keys
 *     (history.config.json plainKeys); never command lines or screen text
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { readHistoryConfig, resolveHistoryConfigPath } from './config'
import {
  ISTATE_EVENT_VERSION,
  ISTATE_OPS,
  ISTATE_SCOPES,
  ISTATE_CAUSES,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_MAX_DAY_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  HASH_HEX_LENGTH,
  MAX_PLAIN_BYTES,
  type IstateEvent,
  type IstateEventInput,
} from './types'

/** Env: events directory override. */
export const EVENTS_DIR_ENV = 'IST_ISTATE_EVENTS_DIR'
/** Env: `off` / `0` / `false` disables the writer entirely. */
export const EVENTS_ENABLE_ENV = 'IST_ISTATE_EVENTS'
/** Env: `1` routes the default warn sink to stderr (otherwise warnings are silent). */
export const EVENTS_DEBUG_ENV = 'IST_ISTATE_EVENTS_DEBUG'

/** Daily file name pattern (YYYY-MM-DD.jsonl). */
export const EVENT_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/
/** Marker file (in the events dir) holding the UTC day of the last prune. */
export const PRUNE_MARKER = '.last-prune'

const DAY_MS = 24 * 60 * 60 * 1000

export interface IstateEventLogOptions {
  /** Directory for daily files (default: resolveEventsDir()). */
  dir?: string
  /** Allowlist config path (default: resolveHistoryConfigPath()). Read on every record(). */
  configPath?: string
  /** Explicit allowlist; when given, the config file is not read. */
  plainKeys?: readonly string[]
  /** Retention in days (default 30). */
  retentionDays?: number
  /** Per-day cap in bytes; 0 = unlimited (default 5 MB). */
  maxDayBytes?: number
  /** Total directory cap in bytes; 0 = unlimited (default 50 MB). */
  maxTotalBytes?: number
  /** Force-disable (default: env IST_ISTATE_EVENTS=off|0|false disables). */
  disabled?: boolean
  /** Clock (tests). */
  now?: () => Date
  /**
   * Warning sink. Default: silent, or stderr when IST_ISTATE_EVENTS_DEBUG=1 (istate is a
   * CLI used from scripts — the history log must not add noise). Called at most once per
   * kind per UTC day. A throwing sink is swallowed.
   */
  warn?: (msg: string) => void
}

/** Events dir: $IST_ISTATE_EVENTS_DIR, else ${IST_LOG_DIR:-~/.ist/logs}/istate-events. */
export function resolveEventsDir(env: NodeJS.ProcessEnv = process.env): string {
  const d = env[EVENTS_DIR_ENV]
  if (d && d.trim() !== '') return d
  const base = env.IST_LOG_DIR && env.IST_LOG_DIR.trim() !== ''
    ? env.IST_LOG_DIR
    : path.join(os.homedir(), '.ist', 'logs')
  return path.join(base, 'istate-events')
}

/** True unless IST_ISTATE_EVENTS is off / 0 / false. */
export function isEventsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[EVENTS_ENABLE_ENV] ?? '').trim().toLowerCase()
  return !(v === 'off' || v === '0' || v === 'false')
}

/** UTC date (YYYY-MM-DD) used as the daily file name. */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/** Serialized form of a value: UTF-8 byte length + truncated sha256 hex. undefined if not serializable. */
export function digestValue(value: unknown): { json: string; len: number; hash: string } | undefined {
  let json: string | undefined
  try { json = JSON.stringify(value) } catch { return undefined }
  if (typeof json !== 'string') return undefined
  return {
    json,
    len: Buffer.byteLength(json, 'utf8'),
    hash: createHash('sha256').update(json, 'utf8').digest('hex').slice(0, HASH_HEX_LENGTH),
  }
}

function sanitizeDays(n: number | undefined): number {
  return n !== undefined && Number.isFinite(n) && n > 0 ? n : DEFAULT_RETENTION_DAYS
}

function sanitizeCap(n: number | undefined, fallback: number): number {
  if (n === undefined || !Number.isFinite(n)) return fallback
  return n > 0 ? Math.floor(n) : 0
}

/**
 * Build the on-disk record for an input (pure; no I/O). Returns null for an invalid
 * input (unknown op/scope/cause, non-string id/key/newId, set/unset without key, rename
 * without newId).
 */
export function buildIstateEvent(
  input: IstateEventInput,
  plainKeys: readonly string[],
  at: Date,
): IstateEvent | null {
  if (input === null || typeof input !== 'object') return null
  const { op, scope } = input
  if (!ISTATE_OPS.includes(op) || !ISTATE_SCOPES.includes(scope)) return null
  if (input.cause !== undefined && !ISTATE_CAUSES.includes(input.cause)) return null
  for (const f of ['id', 'key', 'newId'] as const) {
    const v = input[f]
    if (v !== undefined && typeof v !== 'string') return null
  }
  const rec: IstateEvent = { v: ISTATE_EVENT_VERSION, ts: at.toISOString(), op, scope }
  if (input.id !== undefined && input.id !== '') rec.id = input.id

  if (op === 'drop' || op === 'rename') {
    // Session-level ops: no key, no values.
    if (op === 'rename') {
      if (!input.newId) return null
      rec.newId = input.newId
    }
    return rec
  }

  if (!input.key) return null
  rec.key = input.key
  if (input.cause !== undefined) rec.cause = input.cause
  const plain = plainKeys.includes(input.key)
  const from = 'from' in input ? digestValue(input.from) : undefined
  const to = op === 'set' && 'to' in input ? digestValue(input.to) : undefined
  if (from) {
    rec.fromLen = from.len
    rec.fromHash = from.hash
  }
  if (to) {
    rec.toLen = to.len
    rec.toHash = to.hash
  }
  if (plain) {
    if (from && from.len <= MAX_PLAIN_BYTES) rec.from = JSON.parse(from.json)
    if (to && to.len <= MAX_PLAIN_BYTES) rec.to = JSON.parse(to.json)
  }
  return rec
}

/**
 * Delete daily files older than `retentionDays` (today's file is never deleted), then —
 * if `maxTotalBytes` > 0 and the remaining daily files exceed it — delete the oldest
 * (never today's) until the total fits. Only touches YYYY-MM-DD.jsonl. Never throws.
 * Returns the deleted file names.
 */
export function pruneEvents(
  dir: string,
  retentionDays: number = DEFAULT_RETENTION_DAYS,
  now: Date = new Date(),
  maxTotalBytes: number = DEFAULT_MAX_TOTAL_BYTES,
): string[] {
  const deleted: string[] = []
  let names: string[]
  try { names = fs.readdirSync(dir) } catch { return deleted }
  const today = utcDay(now)
  const todayFile = `${today}.jsonl`
  const cutoffMs = Date.parse(`${today}T00:00:00Z`) - sanitizeDays(retentionDays) * DAY_MS
  const kept: string[] = []
  for (const name of names) {
    const m = EVENT_FILE_RE.exec(name)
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
      if (name === todayFile) continue
      try {
        fs.rmSync(path.join(dir, name), { force: true })
        deleted.push(name)
        total -= sizes.get(name) ?? 0
      } catch { /* ignore */ }
    }
  }
  return deleted
}

export class IstateEventLog {
  readonly dir: string
  readonly configPath: string
  readonly retentionDays: number
  readonly maxDayBytes: number
  readonly maxTotalBytes: number
  readonly disabled: boolean
  private readonly plainKeys: readonly string[] | undefined
  private readonly now: () => Date
  private readonly warnFn: (msg: string) => void
  private warnDay: string | null = null
  private warned = new Set<string>()
  private dirReady = false
  private lastPruneDay: string | null = null

  constructor(opts: IstateEventLogOptions = {}) {
    // The constructor itself must not throw either (callers may construct inline).
    let dir: string
    try { dir = opts.dir ?? resolveEventsDir() } catch { dir = '' }
    let configPath: string
    try { configPath = opts.configPath ?? resolveHistoryConfigPath() } catch { configPath = '' }
    this.dir = dir
    this.configPath = configPath
    this.plainKeys = opts.plainKeys ? [...opts.plainKeys] : undefined
    this.retentionDays = sanitizeDays(opts.retentionDays)
    this.maxDayBytes = sanitizeCap(opts.maxDayBytes, DEFAULT_MAX_DAY_BYTES)
    this.maxTotalBytes = sanitizeCap(opts.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES)
    let disabled = opts.disabled ?? false
    if (opts.disabled === undefined) {
      try { disabled = !isEventsEnabled() } catch { /* keep enabled */ }
    }
    this.disabled = disabled || dir === ''
    this.now = opts.now ?? (() => new Date())
    let sink = opts.warn
    if (!sink) {
      let debug = false
      try { debug = process.env[EVENTS_DEBUG_ENV] === '1' } catch { /* ignore */ }
      sink = debug ? (m: string) => process.stderr.write(`${m}\n`) : () => {}
    }
    const s = sink
    this.warnFn = (m) => { try { s(m) } catch { /* ignore */ } }
  }

  /** Path of the daily file for `d` (default: now). */
  filePath(d: Date = this.now()): string {
    return path.join(this.dir, `${utcDay(d)}.jsonl`)
  }

  private warnOnce(kind: string, day: string, msg: string): void {
    if (this.warnDay !== day) { this.warnDay = day; this.warned.clear() }
    if (this.warned.has(kind)) return
    this.warned.add(kind)
    this.warnFn(msg)
  }

  /**
   * Retention + total cap, at most once per UTC day: per instance (in memory) and across
   * processes (marker file `<dir>/.last-prune`). Short-lived CLI processes therefore pay
   * one tiny marker read per write, not a directory scan. Never throws.
   */
  maybePrune(): void {
    try {
      if (this.disabled) return
      const at = this.now()
      const day = utcDay(at)
      if (this.lastPruneDay === day) return
      this.lastPruneDay = day
      const marker = path.join(this.dir, PRUNE_MARKER)
      let last = ''
      try { last = fs.readFileSync(marker, 'utf8').trim() } catch { /* none yet */ }
      if (last === day) return
      // Claim the day first so concurrent processes don't all scan.
      try { fs.writeFileSync(marker, `${day}\n`) } catch { /* still prune */ }
      pruneEvents(this.dir, this.retentionDays, at, this.maxTotalBytes)
    } catch { /* best-effort */ }
  }

  private currentPlainKeys(): readonly string[] {
    if (this.plainKeys) return this.plainKeys
    return readHistoryConfig(this.configPath).plainKeys
  }

  /**
   * Append one event. Never throws. Returns the written record, or null when not
   * written (disabled, invalid input, day cap reached, I/O failure).
   */
  record(input: IstateEventInput): IstateEvent | null {
    try {
      if (this.disabled) return null
      const at = this.now()
      const day = utcDay(at)
      const rec = buildIstateEvent(input, this.currentPlainKeys(), at)
      if (!rec) {
        this.warnOnce('invalid', day, '[istate-events] invalid event input — dropped')
        return null
      }
      if (!this.dirReady) {
        fs.mkdirSync(this.dir, { recursive: true })
        this.dirReady = true
      }
      this.maybePrune()
      const file = this.filePath(at)
      let size = 0
      try { size = fs.statSync(file).size } catch { /* new file */ }
      let line = JSON.stringify(rec) + '\n'
      if (size > 0 && !endsWithNewline(file, size)) line = '\n' + line // isolate a torn tail
      const len = Buffer.byteLength(line, 'utf8')
      if (this.maxDayBytes > 0 && size + len > this.maxDayBytes) {
        this.warnOnce('cap', day, `[istate-events] daily cap reached (${file}, ${this.maxDayBytes} bytes) — dropping events until the next UTC day`)
        return null
      }
      fs.appendFileSync(file, line)
      return rec
    } catch (err) {
      this.dirReady = false
      try {
        this.warnOnce('write', utcDay(new Date()), `[istate-events] write failed (${this.dir}) — continuing without it: ${err instanceof Error ? err.message : String(err)}`)
      } catch { /* ignore */ }
      return null
    }
  }
}

function endsWithNewline(file: string, size: number): boolean {
  let fd: number | undefined
  try {
    fd = fs.openSync(file, 'r')
    const b = Buffer.alloc(1)
    fs.readSync(fd, b, 0, 1, size - 1)
    return b[0] === 0x0a
  } catch {
    return true // unknown → don't inject
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch { /* ignore */ }
  }
}

let defaultLog: IstateEventLog | undefined

/**
 * Record one event with the process-wide default writer (dir / config / enable from env).
 * Never throws. This is the one-liner istate commands call after a successful write.
 */
export function recordIstateEvent(input: IstateEventInput): IstateEvent | null {
  try {
    if (!defaultLog) defaultLog = new IstateEventLog()
    return defaultLog.record(input)
  } catch {
    return null
  }
}

/** Test hook: drop the cached default writer so env changes take effect. */
export function resetDefaultIstateEventLog(): void {
  defaultLog = undefined
}
