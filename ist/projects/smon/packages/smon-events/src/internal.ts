import type { RangeBound, TimeInput } from './events.js'

/** Internal helpers (not re-exported from index). */

export const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

/** Epoch ms of a time input; NaN when invalid. Never throws. */
export function toMs(t: TimeInput | undefined): number {
  try {
    if (t instanceof Date) return t.getTime()
    if (typeof t === 'number') return t
    if (typeof t === 'string') return Date.parse(t)
  } catch { /* fallthrough */ }
  return NaN
}

/** Positive integer option, else undefined (NaN, ±Infinity, <=0, fractional are invalid). */
export function positiveInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined
}

/** Env var as MB → bytes, when a finite number > 0 (fractions allowed, floored); else undefined. */
export function envMbBytes(name: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n * MB) : undefined
}

export const MB = 1024 * 1024

const DAY_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * Resolve an inclusive range bound to epoch ms (same rule as @ist/smon-audit readAudit):
 *  - undefined → undefined (unbounded)
 *  - Date → getTime()
 *  - 'YYYY-MM-DD' → start (from) / end (to, 23:59:59.999) of that UTC day
 *  - other string → Date.parse
 * Invalid (Invalid Date, unparseable, impossible day like 2026-02-30, non Date/string) → NaN. Never throws.
 */
export function toBound(b: RangeBound | undefined, end: boolean): number | undefined {
  if (b === undefined) return undefined
  if (b instanceof Date) return b.getTime()
  if (typeof b !== 'string') return NaN
  if (DAY_ONLY_RE.test(b)) {
    const ms = Date.parse(`${b}T${end ? '23:59:59.999' : '00:00:00.000'}Z`)
    // reject rolled-over impossible days (V8 parses 2026-02-30 as 2026-03-02)
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === b ? ms : NaN
  }
  return Date.parse(b)
}
