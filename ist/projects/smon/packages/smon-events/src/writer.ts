/**
 * Event writer — fire-and-forget, never throws, never blocks the caller.
 *
 * emit() validates, serializes and enqueues only (no I/O, no await, no lock). A
 * drain runs on setImmediate and appends with fs.promises.appendFile, one
 * append per day file per batch (whole lines only).
 *
 * Privacy boundary (safety condition 5): emit() accepts only the known event
 * types and copies ONLY their schema fields (allowlist). Unknown/missing type,
 * a missing/mistyped required field, or an invalid ts → rejected and counted
 * (stats().droppedInvalid). Unknown extra fields are silently dropped.
 * `writer.dropped` is reserved for the writer itself.
 *
 * Bounds (all per process — several processes writing the same day file are
 * not coordinated, so the combined file may exceed the daily cap):
 *  - in-memory queue: maxQueue entries; overflow drops the OLDEST and counts it
 *    (reported as one `writer.dropped` {reason:'queue-overflow'} line once written).
 *  - per-day file cap: dailyMaxBytes (default 50MB, $SMON_EVENTS_DAILY_MAX_MB).
 *    Once a line would exceed it, everything further for that day is dropped
 *    and a single `writer.dropped` {reason:'daily-cap'} line is appended (it may
 *    exceed the cap by that one line).
 *  - total dir cap + retention: see pruneEvents() (the writer never deletes).
 *
 * Host shutdown contract (no process hooks are installed by this package):
 *  - graceful: `await writer.close()` bounded by a timeout (e.g. Promise.race ~2s);
 *  - last resort: `writer.closeSync()` from `process.on('exit')` — synchronously
 *    appends the batch drain() has in flight and the still-queued events.
 *
 * Event id: every line gets a writer-owned `id` (`<16 hex>-<seq base36>`; a
 * caller-supplied id is never written). Duplicates on disk: when closeSync()
 * runs after drain() already issued its async append, that batch is written
 * again (duplicate preferred over loss) — same ids. Raw tools (grep, jq, wc -l)
 * see both copies; readEvents() dedupes by id (default). `stats().written`
 * counts physical lines, including such duplicates.
 */

import { randomBytes } from 'node:crypto'
import { appendFileSync, mkdirSync, promises as fsp, statSync } from 'node:fs'
import { join } from 'node:path'
import { EVENTS_SCHEMA_VERSION, dayOf, defaultEventsDir, type EventInput } from './events.js'
import { MB, envMbBytes, positiveInt } from './internal.js'

export const DEFAULT_DAILY_MAX_MB = 50
export const DEFAULT_MAX_QUEUE = 10_000

/** $SMON_EVENTS_DAILY_MAX_MB when a finite number > 0, else 50MB. */
export function defaultDailyMaxBytes(): number {
  return envMbBytes('SMON_EVENTS_DAILY_MAX_MB') ?? DEFAULT_DAILY_MAX_MB * MB
}

export interface EventWriterOptions {
  /** default: $SMON_EVENTS_DIR or ~/.ist/smon/events */
  dir?: string
  /** max queued (unflushed) events, positive integer; invalid → 10000 */
  maxQueue?: number
  /** per-day file cap in bytes, positive integer; invalid → $SMON_EVENTS_DAILY_MAX_MB / 50MB */
  dailyMaxBytes?: number
  /** clock (epoch ms) for ts when the event has none; default Date.now */
  now?: () => number
  /** pid stamped on events without one; default process.pid */
  pid?: number
}

export interface EventWriterStats {
  /** event lines appended to disk — physical lines, incl. closeSync duplicates (writer.dropped markers not counted) */
  written: number
  /** dropped because the queue was full (oldest first) */
  droppedQueue: number
  /** dropped because their day file reached the cap */
  droppedDailyCap: number
  /** dropped on serialization / I/O errors (e.g. unwritable dir) */
  droppedError: number
  /** rejected by emit(): unknown/missing type, missing/mistyped required field, invalid ts */
  droppedInvalid: number
  /** emitted after close()/closeSync() */
  droppedClosed: number
  /** currently queued */
  queued: number
}

export interface EventWriter {
  /** Enqueue an event. Never throws, never blocks. Dropped (counted) after close. */
  emit(event: EventInput | Record<string, unknown>): void
  /** Resolve when everything emitted so far has been written (or dropped). Never rejects. */
  flush(): Promise<void>
  /** Stop accepting events and flush. Never rejects. Bound it with a timeout. */
  close(): Promise<void>
  /** Stop accepting events and append the queue synchronously. Never throws. For process.on('exit'). */
  closeSync(): void
  stats(): EventWriterStats
}

// ── allowlist ──

type Kind = 'string' | 'string|null' | 'number' | 'int' | 'string[]' | 'selfWatch' | 'delivery|null'
interface FieldSpec { kind: Kind; required: boolean }
const req = (kind: Kind): FieldSpec => ({ kind, required: true })
const opt = (kind: Kind): FieldSpec => ({ kind, required: false })

/** Schema fields per emittable type (envelope ts/pid handled separately). */
const SCHEMA: Record<string, Record<string, FieldSpec>> = {
  'watch.start': {
    daemon: req('int'),
    sessions: req('string[]'),
    patterns: req('string[]'),
    notify: req('string|null'),
    selfWatch: req('selfWatch'),
    escalateTo: req('string|null'),
    strategy: opt('string'),
    version: opt('string'),
  },
  'watch.stop': { daemon: req('int'), reason: opt('string') },
  'waiting.transition': { session: req('string'), role: req('string'), from: req('string|null'), to: req('string|null') },
  'prompt.closed': { session: req('string'), resolvedBy: req('string'), option: opt('string'), durationMs: req('number') },
  'escalation.delivery': { session: req('string'), role: req('string'), at: req('int'), from: req('delivery|null'), to: req('delivery|null') },
}

const DELIVERY = new Set(['queued', 'delivered', 'failed'])

const INVALID = Symbol('invalid')

function coerce(kind: Kind, v: unknown): unknown {
  switch (kind) {
    case 'string': return typeof v === 'string' ? v : INVALID
    case 'string|null': return v === null || typeof v === 'string' ? v : INVALID
    case 'number': return typeof v === 'number' && Number.isFinite(v) ? v : INVALID
    case 'int': return typeof v === 'number' && Number.isSafeInteger(v) ? v : INVALID
    case 'string[]': return Array.isArray(v) && v.every((x) => typeof x === 'string') ? [...v] : INVALID
    case 'delivery|null': return v === null || (typeof v === 'string' && DELIVERY.has(v)) ? v : INVALID
    case 'selfWatch':
      if (v === null) return null
      if (v && typeof v === 'object' && typeof (v as any).session === 'string' && typeof (v as any).status === 'string') {
        return { session: (v as any).session, status: (v as any).status } // only these two fields
      }
      return INVALID
  }
}

/** Allowlisted payload (without envelope) or null when rejected. */
function pick(event: Record<string, unknown>): { type: string; payload: Record<string, unknown> } | null {
  const type = event.type
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(SCHEMA, type)) return null
  const payload: Record<string, unknown> = {}
  for (const [k, spec] of Object.entries(SCHEMA[type])) {
    if (!Object.prototype.hasOwnProperty.call(event, k) || event[k] === undefined) {
      if (spec.required) return null
      continue
    }
    const v = coerce(spec.kind, event[k])
    if (v === INVALID) {
      if (spec.required) return null
      continue
    }
    payload[k] = v
  }
  return { type, payload }
}

// ── writer ──

interface Entry {
  day: string
  line: string
  bytes: number
  /** >0: a queue-overflow marker carrying that many drops (not a caller event) */
  marker?: number
}

/** One same-day batch taken from the queue by drain() or closeSync(). */
interface Job {
  day: string
  batch: Entry[]
  /** closeSync() took this batch over; drain() must not append / account it. */
  taken: boolean
  /**
   * Set by drain() right before it issues appendFile (admit → appendFile with no
   * await in between, so admitted ⇔ append issued). Holds the bytes reserved in
   * `sizes` for the batch.
   */
  admitted: Admitted | null
}

interface Admitted {
  chunk: string
  events: number
  /** bytes reserved in `sizes` */
  bytes: number
}

export function createEventWriter(opts: EventWriterOptions = {}): EventWriter {
  const dir = opts.dir ?? defaultEventsDir()
  const maxQueue = positiveInt(opts.maxQueue) ?? DEFAULT_MAX_QUEUE
  const dailyMax = positiveInt(opts.dailyMaxBytes) ?? defaultDailyMaxBytes()
  const now = typeof opts.now === 'function' ? opts.now : Date.now
  const pid = positiveInt(opts.pid) ?? process.pid

  const queue: Entry[] = []
  /** bytes committed (written or in flight) per day file */
  const sizes = new Map<string, number>()
  const cappedDays = new Set<string>()
  const st = { written: 0, droppedQueue: 0, droppedDailyCap: 0, droppedError: 0, droppedInvalid: 0, droppedClosed: 0 }
  let unreportedQueueDrops = 0
  let scheduled = false
  let draining: Promise<void> | null = null
  let dirReady = false
  let closed = false
  let inflight: Job | null = null
  const idPrefix = randomBytes(8).toString('hex')
  let seq = 0
  /** Writer-owned event id: `<16 hex = 8 random bytes per writer>-<seq base36>`. */
  const nextId = (): string => `${idPrefix}-${(seq++).toString(36)}`

  const nowIso = (): string => {
    const t = now()
    return new Date(Number.isFinite(t) ? t : Date.now()).toISOString()
  }

  const line = (obj: Record<string, unknown>): { line: string; bytes: number } => {
    const l = JSON.stringify(obj) + '\n'
    return { line: l, bytes: Buffer.byteLength(l) }
  }

  const markerEntry = (count: number): Entry => {
    const ts = nowIso()
    return { day: dayOf(ts), ...line({ v: EVENTS_SCHEMA_VERSION, id: nextId(), ts, type: 'writer.dropped', pid, reason: 'queue-overflow', count }), marker: count }
  }

  const capMarker = (day: string, count: number): string => {
    // the marker belongs to the capped day's file: keep its ts inside that day
    const iso = nowIso()
    const ts = dayOf(iso) === day ? iso : `${day}T23:59:59.999Z`
    return line({ v: EVENTS_SCHEMA_VERSION, id: nextId(), ts, type: 'writer.dropped', pid, reason: 'daily-cap', count }).line
  }

  /** Apply the daily cap; reserves the admitted bytes in `sizes` (caller releases on I/O error). */
  const admit = (day: string, batch: Entry[], size: number): Admitted => {
    const start = size
    let chunk = ''
    let events = 0
    let dropped = 0
    const wasCapped = cappedDays.has(day)
    for (const e of batch) {
      if (wasCapped || dropped > 0 || size + e.bytes > dailyMax) {
        if (e.marker) unreportedQueueDrops += e.marker // keep the count for another day / later
        else { dropped++; st.droppedDailyCap++ }
        continue
      }
      size += e.bytes
      chunk += e.line
      if (!e.marker) events++
    }
    if (dropped > 0 && !wasCapped) {
      cappedDays.add(day)
      const m = capMarker(day, dropped)
      chunk += m
      size += Buffer.byteLength(m)
    }
    sizes.set(day, size)
    return { chunk, events, bytes: size - start }
  }

  const release = (day: string, bytes: number): void => {
    const cur = sizes.get(day)
    if (cur !== undefined) sizes.set(day, Math.max(0, cur - bytes))
  }

  /** Remove the leading run of same-day entries from the queue. */
  const takeJob = (): Job => {
    const day = queue[0].day
    const batch: Entry[] = []
    while (queue.length > 0 && queue[0].day === day) batch.push(queue.shift()!)
    return { day, batch, taken: false, admitted: null }
  }

  /** On I/O failure: callers' events count as errors; marker counts are kept for later. */
  const fail = (batch: Entry[]): void => {
    for (const e of batch) {
      if (e.marker) unreportedQueueDrops += e.marker
      else st.droppedError++
    }
  }

  const prependMarker = (): void => {
    if (unreportedQueueDrops > 0) {
      try {
        queue.unshift(markerEntry(unreportedQueueDrops))
        unreportedQueueDrops = 0
      } catch { /* keep the count */ }
    }
  }

  const drain = async (): Promise<void> => {
    prependMarker()
    while (queue.length > 0) {
      const job = takeJob()
      inflight = job
      const { day, batch } = job
      const file = join(dir, `${day}.jsonl`)
      try {
        if (!dirReady) {
          await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
          dirReady = true
        }
        let size = sizes.get(day)
        if (size === undefined) {
          try { size = (await fsp.stat(file)).size } catch { size = 0 }
          size = sizes.get(day) ?? size // a concurrent closeSync() may have set it
        }
        // closeSync() took this batch over before the append was issued — it wrote it.
        if (job.taken) continue
        const r = admit(day, batch, size)
        job.admitted = r // append issued from here on (no await in between)
        if (r.chunk) {
          await fsp.appendFile(file, r.chunk, { encoding: 'utf-8', mode: 0o600 })
          st.written += r.events
        }
      } catch {
        dirReady = false
        // If closeSync took the batch it owns accounting (and the reservation).
        if (!job.taken) {
          if (job.admitted) release(day, job.admitted.bytes)
          fail(batch) // a failed marker's count is retried on a later drain
        }
      } finally {
        if (inflight === job) inflight = null
      }
    }
  }

  const startDrain = (): Promise<void> => {
    if (draining) return draining
    draining = drain()
      .catch(() => { /* never surfaces */ })
      .finally(() => {
        draining = null
        if (queue.length > 0) schedule()
      })
    return draining
  }

  const schedule = (): void => {
    if (scheduled || draining) return
    scheduled = true
    setImmediate(() => {
      scheduled = false
      void startDrain()
    })
  }

  const flush = async (): Promise<void> => {
    try {
      // not `scheduled`: with an empty queue the pending setImmediate drain is a no-op,
      // and waiting on it from a microtask loop would starve the macrotask queue.
      while (queue.length > 0 || draining) await startDrain()
    } catch { /* never rejects */ }
  }

  const writeJobSync = (job: Job): void => {
    const { day, batch } = job
    const file = join(dir, `${day}.jsonl`)
    // A batch whose async append was already issued is re-written as admitted
    // (same chunk, its reservation stays): no re-admit, so it is neither counted
    // twice against the cap nor cut by it. Lines may land twice (same id).
    let r: Admitted | null = job.admitted
    const reuse = r !== null
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (!r) {
        let size = sizes.get(day)
        if (size === undefined) {
          try { size = statSync(file).size } catch { size = 0 }
        }
        r = admit(day, batch, size)
      }
      if (r.chunk) {
        appendFileSync(file, r.chunk, { encoding: 'utf-8', mode: 0o600 })
        st.written += r.events
      }
    } catch {
      // a reused reservation belongs to drain's issued append — keep it
      if (r && !reuse) release(day, r.bytes)
      fail(batch)
    }
  }

  /**
   * Stop accepting events and write synchronously: first the batch drain() has
   * in flight (if any), then the queue. In-flight batch whose append was not
   * issued yet → taken over (drain skips it when it resumes); already issued →
   * re-written (duplicates are preferred over loss; readEvents dedupes by id).
   */
  const closeSync = (): void => {
    closed = true
    try {
      const jobs: Job[] = []
      if (inflight && !inflight.taken) {
        inflight.taken = true
        jobs.push(inflight)
      }
      prependMarker()
      while (queue.length > 0) jobs.push(takeJob())
      for (const job of jobs) writeJobSync(job)
    } catch { /* never throw from an exit handler */ }
  }

  return {
    emit(event) {
      try {
        if (closed) { st.droppedClosed++; return }
        let picked: ReturnType<typeof pick>
        let ts: string
        let p: number | undefined
        try {
          // validation reads caller-owned properties (getters / proxies may throw) → invalid
          if (event === null || typeof event !== 'object' || Array.isArray(event)) { st.droppedInvalid++; return }
          const ev = event as Record<string, unknown>
          picked = pick(ev)
          if (!picked) { st.droppedInvalid++; return }
          const rawTs = ev.ts
          if (rawTs === undefined) ts = nowIso()
          else if (typeof rawTs === 'string' && Number.isFinite(Date.parse(rawTs))) ts = new Date(Date.parse(rawTs)).toISOString()
          else { st.droppedInvalid++; return }
          const rawPid = ev.pid
          p = rawPid === undefined ? pid : positiveInt(rawPid)
          if (p === undefined) { st.droppedInvalid++; return }
        } catch {
          st.droppedInvalid++
          return
        }
        // id is writer-owned: a caller-supplied id never reaches the allowlisted payload
        const { line: l, bytes } = line({ v: EVENTS_SCHEMA_VERSION, id: nextId(), ts, type: picked.type, pid: p, ...picked.payload })
        queue.push({ day: dayOf(ts), line: l, bytes })
        if (queue.length > maxQueue) {
          queue.shift()
          st.droppedQueue++
          unreportedQueueDrops++
        }
        schedule()
      } catch {
        st.droppedError++
      }
    },
    flush,
    async close() {
      closed = true
      await flush()
    },
    closeSync,
    stats() {
      return { ...st, queued: queue.length }
    },
  }
}
