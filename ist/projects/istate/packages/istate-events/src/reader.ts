/**
 * istate event log reader — tolerant, forward-compatible, streaming.
 *
 *  - iterates daily files in UTC-date order, lines in file order
 *  - unknown fields / op / scope values are passed through untouched
 *  - broken lines (torn tail, NUL garbage, non-object JSON, missing v/ts/op) are
 *    skipped — never thrown; reported via `onSkip`
 *  - a missing directory or a file vanishing mid-read (retention) yields nothing for it
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline'
import type { IstateEventRecord } from './types'
import { EVENT_FILE_RE, resolveEventsDir, utcDay } from './writer'

export type SkipReason = 'parse' | 'invalid' | 'io'

export interface SkippedLine {
  file: string
  /** 1-based line number (0 for a file-level I/O failure). */
  line: number
  reason: SkipReason
}

export interface ReadIstateEventsOptions {
  /** Directory of daily files (default: resolveEventsDir()). */
  dir?: string
  /** First UTC day, inclusive: 'YYYY-MM-DD' or a Date (its UTC day). Default: oldest file. */
  from?: string | Date
  /** Last UTC day, inclusive: 'YYYY-MM-DD' or a Date (its UTC day). Default: newest file. */
  to?: string | Date
  /** Only events about this session/namespace id (`id` OR rename `newId` matches). */
  id?: string
  /** Only events for this key (drop/rename carry no key and are therefore excluded). */
  key?: string
  /** Called for each skipped line / unreadable file (diagnostics). Throws are swallowed. */
  onSkip?: (info: SkippedLine) => void
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

function toDay(x: string | Date | undefined, name: string): string | undefined {
  if (x === undefined) return undefined
  if (x instanceof Date) {
    if (!Number.isFinite(x.getTime())) throw new RangeError(`${name}: invalid Date`)
    return utcDay(x)
  }
  if (typeof x !== 'string' || !DAY_RE.test(x) || !Number.isFinite(Date.parse(`${x}T00:00:00Z`))) {
    throw new RangeError(`${name}: expected YYYY-MM-DD, got ${JSON.stringify(x)}`)
  }
  return x
}

/** Sorted UTC days (YYYY-MM-DD) that have a daily file in `dir`. Missing dir → []. */
export function listIstateEventDays(dir: string = resolveEventsDir()): string[] {
  let names: string[]
  try { names = fs.readdirSync(dir) } catch { return [] }
  const days: string[] = []
  for (const n of names) {
    const m = EVENT_FILE_RE.exec(n)
    if (m) days.push(m[1])
  }
  return days.sort()
}

/** Parse one JSONL line → record, or a skip reason. Requires numeric v, string ts and op. */
export function parseIstateEventLine(line: string): IstateEventRecord | Exclude<SkipReason, 'io'> {
  let obj: unknown
  try { obj = JSON.parse(line) } catch { return 'parse' }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return 'invalid'
  const o = obj as Record<string, unknown>
  if (typeof o.v !== 'number' || typeof o.ts !== 'string' || typeof o.op !== 'string') return 'invalid'
  return o as IstateEventRecord
}

/**
 * Iterate events of the daily files whose UTC day is within [from, to] (inclusive),
 * optionally filtered by id / key. Throws only on an invalid from/to (RangeError, at
 * the first next()).
 */
export async function* readIstateEvents(opts: ReadIstateEventsOptions = {}): AsyncGenerator<IstateEventRecord> {
  const dir = opts.dir ?? resolveEventsDir()
  const from = toDay(opts.from, 'from')
  const to = toDay(opts.to, 'to')
  const skip = (info: SkippedLine) => { try { opts.onSkip?.(info) } catch { /* ignore */ } }

  for (const day of listIstateEventDays(dir)) {
    if (from !== undefined && day < from) continue
    if (to !== undefined && day > to) continue
    const file = path.join(dir, `${day}.jsonl`)
    const stream = fs.createReadStream(file, { encoding: 'utf8' })
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
    let lineNo = 0
    try {
      for await (const raw of rl) {
        lineNo++
        const line = raw.replace(/\0+/g, '').trim()
        if (line === '') continue
        const r = parseIstateEventLine(line)
        if (typeof r === 'string') { skip({ file, line: lineNo, reason: r }); continue }
        if (opts.id !== undefined && r.id !== opts.id && r.newId !== opts.id) continue
        if (opts.key !== undefined && r.key !== opts.key) continue
        yield r
      }
    } catch (err: unknown) {
      if ((err as { code?: string } | null)?.code !== 'ENOENT') skip({ file, line: lineNo, reason: 'io' })
    } finally {
      rl.close()
      stream.destroy()
    }
  }
}
