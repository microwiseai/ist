/**
 * Detector event log reader — tolerant, forward-compatible, streaming.
 *
 *  - iterates daily files in UTC-date order, lines in file order
 *  - unknown fields / event / reason values are passed through untouched
 *  - broken lines (partial line after a crash, NUL garbage, non-object JSON,
 *    missing `v`/`event`) are skipped — never thrown; report them via `onSkip`
 *  - a missing directory or a file vanishing mid-read (retention) yields nothing for it
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline'
import type { DetectorEventRecord } from './types.js'
import { EVENT_LOG_FILE_RE, resolveEventLogDir, utcDay } from './writer.js'

export type SkipReason = 'parse' | 'invalid' | 'io'

export interface SkippedLine {
  file: string
  /** 1-based line number (0 for a file-level I/O failure). */
  line: number
  reason: SkipReason
}

export interface ReadEventsOptions {
  /** Directory of daily files (default: resolveEventLogDir()). */
  dir?: string
  /** First UTC day to read, inclusive: 'YYYY-MM-DD' or a Date (its UTC day). Default: oldest file. */
  from?: string | Date
  /** Last UTC day to read, inclusive: 'YYYY-MM-DD' or a Date (its UTC day). Default: newest file. */
  to?: string | Date
  /** Called for each skipped line / unreadable file (diagnostics). Must not throw. */
  onSkip?: (info: SkippedLine) => void
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

function toDay(x: string | Date | undefined, name: string): string | undefined {
  if (x === undefined) return undefined
  if (x instanceof Date) {
    if (!Number.isFinite(x.getTime())) throw new RangeError(`${name}: invalid Date`)
    return utcDay(x)
  }
  if (!DAY_RE.test(x) || !Number.isFinite(Date.parse(`${x}T00:00:00Z`))) {
    throw new RangeError(`${name}: expected YYYY-MM-DD, got ${JSON.stringify(x)}`)
  }
  return x
}

/** Sorted UTC days (YYYY-MM-DD) that have a daily file in `dir`. Missing dir → []. */
export function listEventLogDays(dir: string = resolveEventLogDir()): string[] {
  let names: string[]
  try { names = fs.readdirSync(dir) } catch { return [] }
  const days: string[] = []
  for (const n of names) {
    const m = EVENT_LOG_FILE_RE.exec(n)
    if (m) days.push(m[1])
  }
  return days.sort()
}

/**
 * Parse one JSONL line. Returns the record, or a skip reason.
 * Accepts any JSON object with numeric `v` and string `event`; everything else passes through.
 */
export function parseEventLine(line: string): DetectorEventRecord | Exclude<SkipReason, 'io'> {
  let obj: unknown
  try { obj = JSON.parse(line) } catch { return 'parse' }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return 'invalid'
  const o = obj as Record<string, unknown>
  if (typeof o.v !== 'number' || typeof o.event !== 'string') return 'invalid'
  return o as DetectorEventRecord
}

/**
 * Iterate events of the daily files whose UTC day is within [from, to] (inclusive).
 * Throws only on an invalid `from`/`to` argument (RangeError, at the first `next()`).
 */
export async function* readEvents(opts: ReadEventsOptions = {}): AsyncGenerator<DetectorEventRecord> {
  const dir = opts.dir ?? resolveEventLogDir()
  const from = toDay(opts.from, 'from')
  const to = toDay(opts.to, 'to')
  const skip = (info: SkippedLine) => { try { opts.onSkip?.(info) } catch { /* ignore */ } }

  for (const day of listEventLogDays(dir)) {
    if (from !== undefined && day < from) continue
    if (to !== undefined && day > to) continue
    const file = path.join(dir, `${day}.jsonl`)
    const stream = fs.createReadStream(file, { encoding: 'utf8' })
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
    let lineNo = 0
    try {
      for await (const raw of rl) {
        lineNo++
        const line = raw.trim()
        if (line === '') continue
        const r = parseEventLine(line)
        if (typeof r === 'string') { skip({ file, line: lineNo, reason: r }); continue }
        yield r
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT') skip({ file, line: lineNo, reason: 'io' })
    } finally {
      rl.close()
      stream.destroy()
    }
  }
}
