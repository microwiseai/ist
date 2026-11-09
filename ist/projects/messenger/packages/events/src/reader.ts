/**
 * @ist/messenger-events - reader
 *
 * Iterates the daily JSONL files (UTC days) in a date range and yields parsed lines.
 * Broken lines are skipped (reported to `onError`); unknown fields pass through untouched.
 */

import { createReadStream } from 'fs'
import { join } from 'path'
import { createInterface } from 'readline'
import { dayOf, logDir } from './writer.js'
import type {
  MessengerCappedEvent, MessengerEvent, MessengerEventCommon, MessengerKeyEvent, MessengerSendEvent,
} from './types.js'

/** A line that could not be parsed. The raw text is not included (only its length). */
export interface ReadEventsError {
  /** Absolute path of the day file. */
  file: string
  /** 1-based line number in that file. */
  line: number
  /** Length of the raw line. */
  length: number
  error: Error
}

export interface ReadEventsOptions {
  /**
   * Range start. 'YYYY-MM-DD' = from the start of that UTC day. A Date or a full ISO timestamp
   * additionally filters lines by `ts >= from`.
   */
  from: Date | string
  /**
   * Range end (inclusive). 'YYYY-MM-DD' = through the end of that UTC day. A Date or a full ISO
   * timestamp additionally filters lines by `ts <= to`.
   */
  to: Date | string
  /** Log directory (default: logDir(), i.e. IST_MESSENGER_EVENTLOG_DIR or ~/.ist/logs/messenger-events). */
  dir?: string
  /** Called for each broken line (invalid JSON or not an object). Default: skip silently. */
  onError?: (err: ReadEventsError) => void
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/

interface Bound {
  day: string
  /** Epoch ms for ts filtering, or undefined for a whole-day bound. */
  ms?: number
}

function bound(v: Date | string, name: string): Bound {
  if (typeof v === 'string' && DATE_ONLY_RE.test(v)) {
    if (Number.isNaN(Date.parse(v + 'T00:00:00Z'))) throw new TypeError(`readEvents: invalid ${name}: ${v}`)
    return { day: v }
  }
  const d = v instanceof Date ? v : new Date(v)
  const ms = d.getTime()
  if (Number.isNaN(ms)) throw new TypeError(`readEvents: invalid ${name}: ${String(v)}`)
  return { day: dayOf(d), ms }
}

/** UTC days from `a` to `b` inclusive ('YYYY-MM-DD'). Empty if a > b. */
export function daysBetween(a: string, b: string): string[] {
  const out: string[] = []
  let t = Date.parse(a + 'T00:00:00Z')
  const end = Date.parse(b + 'T00:00:00Z')
  for (; t <= end; t += 86400_000) out.push(new Date(t).toISOString().slice(0, 10))
  return out
}

/**
 * Read events in [from, to] (UTC). Day files are visited in date order; lines within a file in
 * file order. Missing day files are skipped. Lines whose `ts` is not a string are not time-filtered.
 * Throws TypeError only for invalid `from` / `to`.
 */
export async function* readEvents(opts: ReadEventsOptions): AsyncGenerator<MessengerEvent> {
  const lo = bound(opts.from, 'from')
  const hi = bound(opts.to, 'to')
  const dir = opts.dir ?? logDir()
  for (const day of daysBetween(lo.day, hi.day)) {
    const file = join(dir, `${day}.jsonl`)
    let stream
    try {
      stream = createReadStream(file, { encoding: 'utf-8' })
      await new Promise<void>((resolve, reject) => {
        stream!.once('open', () => resolve())
        stream!.once('error', reject)
      })
    } catch {
      stream?.destroy()
      continue // missing / unreadable day file
    }
    const rl = createInterface({ input: stream, crlfDelay: Infinity })
    let n = 0
    try {
      for await (const raw of rl) {
        n++
        if (raw.trim() === '') continue
        let obj: unknown
        try {
          obj = JSON.parse(raw)
          if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not a JSON object')
        } catch (e) {
          if (opts.onError) {
            try {
              opts.onError({ file, line: n, length: raw.length, error: e instanceof Error ? e : new Error(String(e)) })
            } catch { /* a throwing handler must not stop the read */ }
          }
          continue
        }
        const ev = obj as MessengerEvent
        if (typeof ev.ts === 'string' && (lo.ms !== undefined || hi.ms !== undefined)) {
          const t = Date.parse(ev.ts)
          if (!Number.isNaN(t)) {
            if (lo.ms !== undefined && t < lo.ms) continue
            if (hi.ms !== undefined && t > hi.ms) continue
          }
        }
        yield ev
      }
    } finally {
      rl.close()
      stream.destroy()
    }
  }
}

export function isCappedEvent(e: MessengerEvent): e is MessengerCappedEvent {
  return e.event === 'capped'
}
export function isSendEvent(e: MessengerEvent): e is MessengerSendEvent {
  return e.event === 'send'
}
export function isKeyEvent(e: MessengerEvent): e is MessengerKeyEvent {
  return e.event === 'key'
}
/** Any operation line (everything except the `capped` marker line). */
export function isOperationEvent(e: MessengerEvent): e is MessengerEventCommon {
  return e.event !== 'capped'
}
