/**
 * logRetention — prune old smon files (daemon logs, audit jsonl, escalations).
 *
 * Runs whenever `smon watch` starts — daemon (-d) AND foreground — and then
 * once a day while it runs. A file is deleted when its
 * mtime is older than the retention window (default 30 days; env
 * SMON_LOG_RETENTION_DAYS, 0 = off). Only regular files directly inside each
 * directory are considered (no recursion, no directories).
 *
 * Safety for other running daemons: a daemon's current log is appended to on
 * every startup line / stats line / event, so its mtime is fresh and it is never
 * older than the window in practice. As a belt-and-braces guard, every `logFile`
 * advertised by a running instance's state file (~/.ist/smon/<pid>.json) is
 * excluded explicitly — a quiet daemon whose log hasn't been written for 30+
 * days still keeps its (open) log file.
 */

import { readdirSync, lstatSync, unlinkSync } from 'fs'
import { join, resolve } from 'path'
import { homedir } from 'os'

export const DEFAULT_RETENTION_DAYS = 30
export const RETENTION_SUBDIRS = ['logs', 'audit', 'escalations'] as const
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Resolve the retention window in days from the env value.
 * A decimal integer ≥ 1 → that many days; '0' or a negative integer → 0 =
 * disabled; anything else (unset, empty, '1.5', '0x10', '1e3', 'abc') → 30.
 */
export function resolveRetentionDays(raw: string | undefined = process.env.SMON_LOG_RETENTION_DAYS): number {
  const t = raw?.trim() ?? ''
  if (!/^[+-]?\d+$/.test(t)) return DEFAULT_RETENTION_DAYS
  const n = parseInt(t, 10)
  if (!Number.isSafeInteger(n)) return DEFAULT_RETENTION_DAYS
  return n <= 0 ? 0 : n
}

function errText(e: unknown): string {
  const err = e as NodeJS.ErrnoException
  return err?.code ? `${err.code}${err.path ? ` ${err.path}` : ''}` : String((err as Error)?.message ?? e)
}

export interface PruneResult {
  days: number
  deleted: number
  bytes: number
  errors: number
  /** Per-directory deleted counts (only dirs that were scanned). */
  byDir: Record<string, number>
  /** Directories that exist but could not be listed (e.g. 'audit: EACCES …'). */
  dirErrors: string[]
  /** Cause of the first per-file error (others only counted). */
  firstError?: string
}

export interface PruneOptions {
  /** Base dir (default ~/.ist/smon). */
  baseDir?: string
  days?: number
  now?: number
  /** Absolute paths never to delete (e.g. other daemons' current logs). */
  protect?: Iterable<string>
}

export function pruneOldFiles(opts: PruneOptions = {}): PruneResult {
  const days = opts.days ?? resolveRetentionDays()
  const result: PruneResult = { days, deleted: 0, bytes: 0, errors: 0, byDir: {}, dirErrors: [] }
  if (days <= 0) return result
  const base = opts.baseDir ?? join(homedir(), '.ist', 'smon')
  const cutoff = (opts.now ?? Date.now()) - days * DAY_MS
  const protect = new Set([...(opts.protect ?? [])].map((p) => resolve(p)))

  for (const sub of RETENTION_SUBDIRS) {
    const dir = join(base, sub)
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch (e) {
      // Missing dir → nothing to prune; anything else (EACCES, ENOTDIR…) is logged.
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') result.dirErrors.push(`${sub}: ${errText(e)}`)
      continue
    }
    result.byDir[sub] = 0
    for (const name of names) {
      const path = join(dir, name)
      if (protect.has(resolve(path))) continue
      try {
        // lstat: a symlink (incl. a broken one) is neither followed nor deleted.
        const st = lstatSync(path)
        if (!st.isFile() || st.mtimeMs >= cutoff) continue
        unlinkSync(path)
        result.deleted++
        result.bytes += st.size
        result.byDir[sub]++
      } catch (e) {
        // ENOENT: already removed (another daemon pruning concurrently) → fine.
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') continue
        result.errors++
        if (!result.firstError) result.firstError = errText(e)
      }
    }
  }
  return result
}

/** One-line summary for the daemon log. */
export function formatPruneResult(r: PruneResult): string {
  if (r.days <= 0) return '[retention] disabled (SMON_LOG_RETENTION_DAYS=0)'
  const mb = (r.bytes / (1024 * 1024)).toFixed(1)
  const per = Object.entries(r.byDir).map(([d, n]) => `${d}=${n}`).join(' ')
  const errs = r.errors ? ` errors=${r.errors} (first: ${r.firstError})` : ''
  const dirErrs = r.dirErrors.length ? ` unreadable: ${r.dirErrors.join('; ')}` : ''
  return `[retention] removed ${r.deleted} file(s) older than ${r.days}d (${mb} MB)${per ? ` [${per}]` : ''}${errs}${dirErrs}`
}

/**
 * Prune now, then every 24h (timer unref'd so it never keeps the process alive).
 * `getProtected` is re-evaluated on every run. Never throws.
 */
export function startRetention(deps: {
  log: (m: string) => void
  getProtected?: () => Iterable<string>
  days?: number
  baseDir?: string
  intervalMs?: number
}): { stop: () => void } {
  const days = deps.days ?? resolveRetentionDays()
  const run = () => {
    try {
      deps.log(formatPruneResult(pruneOldFiles({ days, baseDir: deps.baseDir, protect: deps.getProtected?.() ?? [] })))
    } catch (e) {
      deps.log(`[retention] failed: ${(e as Error).message}`)
    }
  }
  run()
  if (days <= 0) return { stop: () => {} }
  const timer = setInterval(run, deps.intervalMs ?? DAY_MS)
  timer.unref?.()
  return { stop: () => clearInterval(timer) }
}
