/**
 * Event stream reader: iterate day files in [from, to] (inclusive, same bound
 * rule as @ist/smon-audit readAudit), skip broken lines, pass unknown fields
 * and unknown types through.
 */

import { createReadStream, promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { dayOf, defaultEventsDir, type RangeBound, type SmonEvent } from './events.js'
import { DAY_FILE, toBound } from './internal.js'

export interface ReadEventsOptions {
  /** Inclusive lower bound: Date | ISO | 'YYYY-MM-DD' (= start of that UTC day). Omitted = unbounded. */
  from?: RangeBound
  /** Inclusive upper bound: Date | ISO | 'YYYY-MM-DD' (= end of that UTC day). Omitted = unbounded. */
  to?: RangeBound
  /** default: $SMON_EVENTS_DIR or ~/.ist/smon/events */
  dir?: string
  /** only these types (known or unknown type strings) */
  types?: readonly string[]
  /**
   * Default true: a repeated `id` within one day file is yielded once (closeSync
   * may write a batch twice). The id set resets per file. Lines without a
   * string `id` are never deduped. false = every physical line.
   */
  dedupe?: boolean
}

/**
 * Yields events with from <= ts <= to, in file order (day files ascending).
 * An invalid bound (Invalid Date, unparseable string, impossible day such as
 * '2026-02-30') yields NOTHING — never throws, never widens to unbounded.
 * A line is yielded when it is a JSON object with string `type` and a parsable
 * string `ts`; `v` is exposed as-is (absent ⇒ consumers treat it as v0) and
 * every other field is passed through untouched. Broken lines are skipped.
 * A missing dir yields nothing. Repeated ids are dropped per day file (`dedupe`).
 * ORDER: append order, not necessarily `ts` order — sort by `ts` if it matters.
 */
export async function* readEvents(opts: ReadEventsOptions = {}): AsyncIterable<SmonEvent> {
  const dir = opts.dir ?? defaultEventsDir()
  const from = toBound(opts.from, false)
  const to = toBound(opts.to, true)
  if (Number.isNaN(from) || Number.isNaN(to)) return
  const fromMs = from ?? -Infinity
  const toMsV = to ?? Infinity
  if (fromMs > toMsV) return
  const fromDay = from === undefined ? '' : dayOf(from)
  const toDay = to === undefined ? '9999-99-99' : dayOf(to)
  const types = opts.types ? new Set(opts.types) : null
  const dedupe = opts.dedupe !== false

  let names: string[]
  try { names = await fsp.readdir(dir) } catch { return }
  const days = names
    .map((n) => DAY_FILE.exec(n)?.[1])
    .filter((d): d is string => d !== undefined && d >= fromDay && d <= toDay)
    .sort()

  for (const day of days) {
    // duplicates only arise within one day file (same batch re-written) → per-file set
    const seen = new Set<string>()
    let stream
    try {
      stream = createReadStream(join(dir, `${day}.jsonl`), { encoding: 'utf-8' })
      stream.on('error', () => { /* surfaced via the iterator / skipped */ })
    } catch { continue }
    const rl = createInterface({ input: stream, crlfDelay: Infinity })
    try {
      for await (const line of rl) {
        const e = parseLine(line)
        if (!e) continue
        const t = Date.parse(e.ts)
        if (t < fromMs || t > toMsV) continue
        if (types && !types.has(e.type)) continue
        if (dedupe && typeof e.id === 'string') {
          if (seen.has(e.id)) continue
          seen.add(e.id)
        }
        yield e
      }
    } catch {
      /* unreadable file → skip the rest of it */
    } finally {
      rl.close()
      stream.destroy()
    }
  }
}

/** Parse one JSONL line; null when broken / not an event. */
export function parseLine(line: string): SmonEvent | null {
  if (!line.trim()) return null
  try {
    const o = JSON.parse(line)
    if (o === null || typeof o !== 'object' || Array.isArray(o)) return null
    if (typeof o.type !== 'string' || typeof o.ts !== 'string' || !Number.isFinite(Date.parse(o.ts))) return null
    return o as SmonEvent
  } catch {
    return null
  }
}
