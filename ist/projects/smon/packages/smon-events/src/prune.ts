/**
 * Retention + total size cap for the events dir. Deletes whole day files,
 * oldest first. Never throws. Never deletes the file of the current UTC day
 * (`now`) — the writer may be appending to it; the daily cap bounds it.
 */

import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { dayOf, defaultEventsDir, type TimeInput } from './events.js'
import { DAY_FILE, MB, envMbBytes, positiveInt, toMs } from './internal.js'

export const DEFAULT_TOTAL_MAX_MB = 500
export const DEFAULT_RETENTION_DAYS = 30

/** $SMON_EVENTS_TOTAL_MAX_MB when a finite number > 0, else 500MB. */
export function defaultTotalMaxBytes(): number {
  return envMbBytes('SMON_EVENTS_TOTAL_MAX_MB') ?? DEFAULT_TOTAL_MAX_MB * MB
}

/**
 * Retention days, parsed exactly like smon-cli logRetention.resolveRetentionDays:
 * integer >= 1 → days; '0' / negative integer → 0 (retention OFF); anything else → 30.
 */
export function resolveRetentionDays(raw: string | undefined = process.env.SMON_LOG_RETENTION_DAYS): number {
  const t = raw?.trim() ?? ''
  if (!/^[+-]?\d+$/.test(t)) return DEFAULT_RETENTION_DAYS
  const n = parseInt(t, 10)
  if (!Number.isSafeInteger(n)) return DEFAULT_RETENTION_DAYS
  return n <= 0 ? 0 : n
}

/** = resolveRetentionDays() ($SMON_LOG_RETENTION_DAYS). */
export function defaultRetentionDays(): number {
  return resolveRetentionDays()
}

export interface PruneEventsOptions {
  /** default: $SMON_EVENTS_DIR or ~/.ist/smon/events */
  dir?: string
  /**
   * keep day files of the last `days` UTC days (today included); <= 0 = age-based
   * deletion OFF (the total cap still applies). Non-finite → $SMON_LOG_RETENTION_DAYS (30).
   */
  days?: number
  /** total bytes of day files, positive integer; invalid → $SMON_EVENTS_TOTAL_MAX_MB (500) MB */
  totalMaxBytes?: number
  /** default / invalid → Date.now() */
  now?: TimeInput
}

export interface PruneEventsResult {
  /** deleted file paths, oldest first */
  deleted: string[]
  /** bytes left in day files after pruning */
  remainingBytes: number
}

export async function pruneEvents(opts: PruneEventsOptions = {}): Promise<PruneEventsResult> {
  const dir = opts.dir ?? defaultEventsDir()
  const days = typeof opts.days === 'number' && Number.isFinite(opts.days) ? Math.min(Math.floor(opts.days), 1_000_000) : defaultRetentionDays()
  const totalMax = positiveInt(opts.totalMaxBytes) ?? defaultTotalMaxBytes()
  const deleted: string[] = []
  let remainingBytes = 0
  try {
    const n = toMs(opts.now)
    const nowMs = Number.isFinite(n) && Math.abs(n) <= 8.64e15 ? n : Date.now()
    const today = dayOf(nowMs)
    // oldest day kept: today - (days - 1); days <= 0 → no age-based deletion
    const cutoff = days > 0 ? dayOf(Date.parse(`${today}T00:00:00.000Z`) - (days - 1) * 86_400_000) : ''
    const files: { day: string; path: string; size: number }[] = []
    for (const name of await fsp.readdir(dir)) {
      const m = DAY_FILE.exec(name)
      if (!m) continue
      const path = join(dir, name)
      try {
        const s = await fsp.stat(path)
        if (s.isFile()) files.push({ day: m[1], path, size: s.size })
      } catch { /* vanished */ }
    }
    files.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
    let total = files.reduce((n, f) => n + f.size, 0)
    for (const f of files) {
      if (f.day >= today) break
      if (f.day >= cutoff && total <= totalMax) break
      try {
        await fsp.unlink(f.path)
        deleted.push(f.path)
        total -= f.size
      } catch { /* ignore */ }
    }
    remainingBytes = total
  } catch { /* dir missing / bad input */ }
  return { deleted, remainingBytes }
}
