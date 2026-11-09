/**
 * @ist/smon-audit
 *
 * Structured JSONL audit logging of smon auto-approval decisions.
 *
 * Design constraints:
 *  - Pure *leaf* package: depends on NOTHING in the smon stack
 *    (smon-core / smon-cli / smon-approval). This keeps the dependency
 *    graph acyclic — audit is a sink, not a participant.
 *  - Logging is a side effect: a write failure must NEVER throw into the
 *    host process. All I/O is best-effort and errors are swallowed.
 *  - Privacy first: raw screen content is only persisted when the caller
 *    explicitly opts in via `includeScreen`.
 *  - No global side effects: this package never registers process hooks.
 *
 * Host shutdown contract (writes are async, so the host must drain them):
 *  - Graceful shutdown: `await logger.close()` (bound it with a timeout,
 *    e.g. Promise.race with ~2s) before exiting.
 *  - Last resort: call `logger.closeSync()` from `process.on('exit')`; it
 *    writes whatever is still queued synchronously.
 *
 * Limits are per process: the daily size cap and queue bound are tracked
 * in-memory by each logger. Several processes writing the same day file are
 * not coordinated, so the combined file may exceed the cap.
 *
 * Duplicates on disk: closeSync() may re-write a batch whose async append had
 * already started, so a day file can contain the same record (same `id`)
 * twice. Raw tools (grep, jq, wc -l) see both copies; readAudit() dedupes by
 * `id` (default). `stats.written` counts physical lines appended, including
 * such duplicates.
 *
 * Redaction (`redactTargets` / SMON_AUDIT_REDACT=1, default OFF): replaces
 * request.target, decision.reason and decision.matchedPattern by
 * `{ length, sha256 }` info objects (targetInfo / reasonInfo /
 * matchedPatternInfo). decision.action and decision.tier stay verbatim.
 * This is PSEUDONYMISATION, not secrecy: the hash is unsalted and truncated
 * to 12 hex chars, so short or common commands can be recovered by hashing a
 * dictionary of candidates. `length` counts UTF-16 code units (JS
 * `string.length`), not bytes or code points; sha256 is over the UTF-8 bytes.
 */

import { promises as fsp, createReadStream, appendFileSync, mkdirSync, statSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'

/** Schema version stamped on every written record. Records without `v` are v0. */
export const AUDIT_SCHEMA_VERSION = 1

/** Decision actions. 'closed-externally' = prompt vanished before smon acted (R5). */
export type AuditAction = 'approve' | 'reject' | 'escalate' | 'skip' | 'closed-externally'

/**
 * Pseudonymised stand-in for a redacted string (see module header).
 * `length` = UTF-16 code units of the original; `sha256` = first 12 hex chars
 * of sha256 over its UTF-8 bytes (unsalted — not secrecy).
 */
export interface RedactInfo {
  length: number
  sha256: string
}

/** A single structured audit record for one auto-approval decision. */
export interface AuditEntry {
  /** Schema version. Set by the writer (always AUDIT_SCHEMA_VERSION); callers need not pass it. */
  v?: number
  /**
   * Unique record id (`<16 hex = 8 random bytes per logger>-<seq base36>`). Set by the writer;
   * a caller-supplied value is replaced. Used by readers to drop duplicates
   * that closeSync() may produce.
   */
  id?: string
  /** ISO8601 timestamp. Caller may inject; this package may also call new Date(). */
  ts: string
  /** Target worker session the decision applies to. */
  session: string
  /** Manager session that owns the worker, if known. */
  manager?: string
  /** CLI adapter type (e.g. 'claude', 'codex'). */
  cliType?: string
  /** What was read / requested. */
  request: {
    type: string
    target?: string
    /** Written INSTEAD of `target` when redactTargets is on. */
    targetInfo?: RedactInfo
  }
  /** The decision that was taken. */
  decision: {
    action: AuditAction
    tier?: string
    reason?: string
    matchedPattern?: string
    /** Written INSTEAD of `reason` when redactTargets is on. */
    reasonInfo?: RedactInfo
    /** Written INSTEAD of `matchedPattern` when redactTargets is on. */
    matchedPatternInfo?: RedactInfo
  }
  /** Optional severity classification. */
  severity?: string
  /** Last ~20 lines of screen; only persisted when includeScreen=true. */
  screenExcerpt?: string
  /** Version of smon that produced the decision. */
  smonVersion?: string
  /** Set by the writer when screenExcerpt was removed and/or strings were shortened to fit maxLineBytes. */
  truncated?: boolean
}

/** Counters describing writer health (all best-effort, in-process only). */
export interface AuditStats {
  /** Physical lines appended (includes closeSync duplicates — see module header). */
  written: number
  /** Entries dropped because the in-memory queue was full (oldest dropped). */
  droppedQueue: number
  /** Entries dropped because the per-day file reached its size cap. */
  droppedCap: number
  /** Entries lost to I/O errors. */
  droppedError: number
  /** Entries dropped because they could not be shrunk below maxLineBytes (last resort). */
  droppedOversize: number
  /** Entries written with screenExcerpt removed and/or strings truncated to fit maxLineBytes. */
  truncated: number
  /** Entries passed to record() after close()/closeSync(). */
  droppedClosed: number
}

/** Append-only structured audit sink. */
export interface AuditLogger {
  /**
   * Enqueue one entry for persistence as a single JSONL line. Returns
   * immediately (no I/O on the caller's tick). Best-effort; never throws.
   */
  record(entry: AuditEntry): void
  /** Resolve once every entry enqueued so far has been written or dropped. Never rejects. */
  flush(): Promise<void>
  /**
   * Stop accepting records and flush best-effort. Never throws/rejects.
   * Hosts should `await` it (with a timeout) on graceful shutdown.
   */
  close(): Promise<void>
  /**
   * Stop accepting records and write the remaining queue synchronously
   * (appendFileSync, daily cap respected). Never throws. Intended ONLY for
   * `process.on('exit')` handlers / final shutdown — it blocks the event loop.
   * Lines already handed to an in-flight async append are not re-written.
   */
  closeSync(): void
  /** Snapshot of writer counters. */
  stats(): AuditStats
}

export interface AuditLoggerOptions {
  /** Target directory. Defaults to $SMON_AUDIT_DIR || ~/.ist/smon/audit. */
  dir?: string
  /** Master switch. Defaults true unless SMON_AUDIT_DISABLED=1. */
  enabled?: boolean
  /** Persist screenExcerpt (last ~20 lines). Defaults false for privacy. */
  includeScreen?: boolean
  /** Max pending (unwritten) entries; when full the oldest is dropped. Default 1000. */
  maxQueue?: number
  /**
   * Per-day file size cap in bytes; further writes that day are dropped.
   * Default: $SMON_AUDIT_DAILY_MAX_MB (MB) || 50MB.
   */
  dailyMaxBytes?: number
  /**
   * Max bytes of one serialised JSONL line. Default 64KB. Oversized entries
   * are shrunk, never dropped for size alone: screenExcerpt is removed first,
   * then request.target / decision.reason / decision.matchedPattern are
   * truncated (record gets `truncated: true`); if still too big a minimal
   * record {v, id, ts, session (≤256 chars), request.type, decision.action,
   * decision.tier, truncated} is written; dropped only if even that fails.
   */
  maxLineBytes?: number
  /**
   * Replace request.target / decision.reason / decision.matchedPattern by
   * targetInfo / reasonInfo / matchedPatternInfo = { length, sha256-12 }.
   * Pseudonymisation, not secrecy (see module header). Default:
   * SMON_AUDIT_REDACT=1, else false. Off = fields written verbatim.
   */
  redactTargets?: boolean
}

const DEFAULT_MAX_QUEUE = 1000
const DEFAULT_DAILY_MAX_MB = 50
const DEFAULT_MAX_LINE_BYTES = 64 * 1024
const MB = 1024 * 1024
const MAX_SCREEN_LINES = 20
const DATE_RE = /^\d{4}-\d{2}-\d{2}/
const DAY_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/

/** Resolve the default audit directory. */
function defaultDir(): string {
  const fromEnv = process.env.SMON_AUDIT_DIR
  if (fromEnv && fromEnv.length > 0) return fromEnv
  return join(homedir(), '.ist', 'smon', 'audit')
}

/**
 * Derive the YYYY-MM-DD bucket (UTC) from an entry timestamp.
 *  1. parseable ts → UTC day of Date.parse(ts) (so '+09:00' offsets bucket correctly)
 *  2. else ts starting with YYYY-MM-DD → that prefix
 *  3. else → today (UTC wall clock)
 */
function dateBucket(ts?: string): string {
  if (typeof ts === 'string') {
    const t = Date.parse(ts)
    if (!Number.isNaN(t)) {
      const day = new Date(t).toISOString().slice(0, 10)
      if (DAY_ONLY_RE.test(day)) return day
    }
    if (DATE_RE.test(ts)) return ts.slice(0, 10)
  }
  return new Date().toISOString().slice(0, 10)
}

/** Keep only the last ~20 lines of a screen excerpt. */
function tailScreen(screen: string): string {
  const lines = screen.split('\n')
  if (lines.length <= MAX_SCREEN_LINES) return screen
  return lines.slice(-MAX_SCREEN_LINES).join('\n')
}

/**
 * Parse a coarse `tier` label from a decision reason prefix.
 *
 *   'tierD:deny:...'  -> 'tierD-deny'
 *   'tierD:rule:...'  -> 'tierD-rule'
 *   'tierD:safe:...'  -> 'tierD-safe'
 *   'tierB:...'       -> 'tierB'
 *   contains 'bot-first'    -> 'bot-first'
 *   contains 'circuit-open' -> 'circuit'
 *   undefined / empty -> 'unknown'
 *   anything else     -> 'other'
 */
export function parseTier(reason?: string): string {
  if (!reason || reason.length === 0) return 'unknown'
  if (reason.startsWith('tierD:deny:')) return 'tierD-deny'
  if (reason.startsWith('tierD:rule:')) return 'tierD-rule'
  if (reason.startsWith('tierD:safe:')) return 'tierD-safe'
  if (reason.startsWith('tierB:')) return 'tierB'
  if (reason.includes('bot-first')) return 'bot-first'
  if (reason.includes('circuit-open')) return 'circuit'
  return 'other'
}

/** Resolve the per-day byte cap from option / env / default. */
function resolveDailyMax(opt?: number): number {
  if (typeof opt === 'number' && Number.isFinite(opt) && opt > 0) return opt
  const env = Number(process.env.SMON_AUDIT_DAILY_MAX_MB)
  if (Number.isFinite(env) && env > 0) return Math.floor(env * MB)
  return DEFAULT_DAILY_MAX_MB * MB
}

/** Positive finite integer option, else the default. */
function positiveInt(v: number | undefined, def: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : def
}

interface Pending {
  day: string
  line: string
  bytes: number
}

interface Job {
  day: string
  batch: Pending[]
  /** Set by closeSync() once it has taken over this batch. */
  taken: boolean
  /** Bytes drain() reserved in `sizes` for this batch (0 = none). */
  reserved: number
}

/** Pseudonymise a string (see RedactInfo). */
function redactInfo(s: string): RedactInfo {
  return { length: s.length, sha256: createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12) }
}

const MINIMAL_SESSION_CHARS = 256

const TRUNC_MARK = '…[truncated]'
const TRUNC_MIN_CHARS = 32

const noopStats = (): AuditStats => ({
  written: 0,
  droppedQueue: 0,
  droppedCap: 0,
  droppedError: 0,
  droppedOversize: 0,
  truncated: 0,
  droppedClosed: 0,
})

/**
 * Create an append-only JSONL audit logger.
 *
 * `record()` is synchronous and I/O-free: it serialises the entry into a
 * bounded in-memory queue and schedules an async drain (setImmediate +
 * fs.promises.appendFile). The host's event loop is never blocked by audit
 * I/O. When the queue is full the OLDEST pending entry is dropped and
 * counted. Each day file is capped (default 50MB, per process); once a line
 * would exceed the cap, every further line for that day is dropped.
 *
 * See the module header for the host shutdown contract (close / closeSync).
 *
 * No-op when disabled (`enabled=false` or `SMON_AUDIT_DISABLED=1`).
 * All filesystem interaction is best-effort — failures are swallowed so
 * that audit logging can never crash the host process.
 */
export function createAuditLogger(opts: AuditLoggerOptions = {}): AuditLogger {
  const disabledByEnv = process.env.SMON_AUDIT_DISABLED === '1'
  const enabled = opts.enabled !== false && !disabledByEnv
  const includeScreen = opts.includeScreen === true
  const dir = opts.dir && opts.dir.length > 0 ? opts.dir : defaultDir()
  const maxQueue = positiveInt(opts.maxQueue, DEFAULT_MAX_QUEUE)
  const maxLineBytes = positiveInt(opts.maxLineBytes, DEFAULT_MAX_LINE_BYTES)
  const dailyMax = resolveDailyMax(opts.dailyMaxBytes)
  const redactTargets =
    typeof opts.redactTargets === 'boolean' ? opts.redactTargets : process.env.SMON_AUDIT_REDACT === '1'

  if (!enabled) {
    return {
      record() {},
      flush: () => Promise.resolve(),
      close: () => Promise.resolve(),
      closeSync() {},
      stats: noopStats,
    }
  }

  const stats = noopStats()
  const queue: Pending[] = []
  /** Bytes committed (written or in flight) per day file; lazily stat'ed. */
  const sizes = new Map<string, number>()
  /** Days whose cap has been hit — everything further is dropped. */
  const capped = new Set<string>()
  /** Batch taken by drain() whose appendFile has not resolved yet. */
  let inflight: Job | null = null
  let dirReady = false
  let closed = false
  let drainPromise: Promise<void> | null = null
  const idPrefix = randomBytes(8).toString('hex')
  let seq = 0

  /**
   * Apply the daily cap to a batch for `day`, given the current file size.
   * Reserves the admitted bytes in `sizes`; on I/O failure the caller
   * subtracts exactly `bytes` (never restores an absolute value, so a
   * concurrent reservation by the other path survives).
   */
  function admit(day: string, batch: Pending[], size: number): { chunk: string; n: number; bytes: number } {
    let chunk = ''
    let n = 0
    let bytes = 0
    for (const p of batch) {
      if (capped.has(day) || size + bytes + p.bytes > dailyMax) {
        capped.add(day)
        stats.droppedCap++
        continue
      }
      bytes += p.bytes
      chunk += p.line
      n++
    }
    sizes.set(day, size + bytes)
    return { chunk, n, bytes }
  }

  function release(day: string, bytes: number): void {
    const cur = sizes.get(day)
    if (cur !== undefined) sizes.set(day, Math.max(0, cur - bytes))
  }

  /** Remove the leading run of same-day entries from the queue. */
  function takeJob(): Job {
    const day = queue[0].day
    const batch: Pending[] = []
    while (queue.length > 0 && queue[0].day === day) batch.push(queue.shift()!)
    return { day, batch, taken: false, reserved: 0 }
  }

  async function drain(): Promise<void> {
    while (queue.length > 0) {
      const job = takeJob()
      inflight = job
      const { day, batch } = job
      const file = join(dir, `audit-${day}.jsonl`)
      let admitted: { n: number; bytes: number } | null = null
      try {
        if (!dirReady) {
          await fsp.mkdir(dir, { recursive: true })
          dirReady = true
        }
        let size = sizes.get(day)
        if (size === undefined) {
          try {
            size = (await fsp.stat(file)).size
          } catch {
            size = 0
          }
          // A concurrent closeSync() may have set it meanwhile; prefer that.
          size = sizes.get(day) ?? size
        }
        // closeSync() already wrote this batch synchronously — don't repeat it.
        if (job.taken) continue
        const r = admit(day, batch, size)
        admitted = r
        job.reserved = r.bytes
        if (r.n > 0) {
          await fsp.appendFile(file, r.chunk, 'utf8')
          stats.written += r.n
        }
      } catch {
        // Logging is a side effect — never propagate I/O failures.
        // Cap-dropped lines were already counted as droppedCap.
        dirReady = false
        if (admitted) {
          stats.droppedError += admitted.n
          // If closeSync took this job it already released our reservation.
          if (!job.taken) release(day, admitted.bytes)
        } else {
          stats.droppedError += batch.length
        }
      } finally {
        if (inflight === job) inflight = null
      }
    }
  }

  function schedule(): Promise<void> {
    if (drainPromise) return drainPromise
    drainPromise = new Promise<void>((resolve) => {
      setImmediate(() => {
        drain()
          .catch(() => {})
          .finally(() => {
            drainPromise = null
            resolve()
            // A record() that arrived after drain's last queue check but
            // before this point saw a live drainPromise and did not schedule.
            if (queue.length > 0) void schedule()
          })
      })
    })
    return drainPromise
  }

  async function flush(): Promise<void> {
    try {
      // Entries may be enqueued while a drain is running; loop until idle.
      while (drainPromise || queue.length > 0) {
        await (drainPromise ?? schedule())
      }
    } catch {
      // never reject
    }
  }

  function writeJobSync(job: Job): void {
    const { day, batch } = job
    const file = join(dir, `audit-${day}.jsonl`)
    let admitted: { n: number; bytes: number } | null = null
    try {
      mkdirSync(dir, { recursive: true })
      let size = sizes.get(day)
      if (size === undefined) {
        try {
          size = statSync(file).size
        } catch {
          size = 0
        }
      }
      const r = admit(day, batch, size)
      admitted = r
      if (r.n > 0) {
        appendFileSync(file, r.chunk, 'utf8')
        stats.written += r.n
      }
    } catch {
      if (admitted) {
        stats.droppedError += admitted.n
        release(day, admitted.bytes)
      } else {
        stats.droppedError += batch.length
      }
    }
  }

  /**
   * Synchronously write the in-flight batch (if any) and the queue. If the
   * in-flight appendFile had already started, its lines may land twice —
   * duplicates are preferred over loss; readers dedupe by `id`.
   */
  function closeSync(): void {
    closed = true
    try {
      const jobs: Job[] = []
      if (inflight && !inflight.taken) {
        inflight.taken = true
        // Drop drain's reservation before re-admitting the same lines, so the
        // batch is not counted twice against the cap (false droppedCap).
        if (inflight.reserved > 0) {
          release(inflight.day, inflight.reserved)
          inflight.reserved = 0
        }
        jobs.push(inflight)
      }
      while (queue.length > 0) jobs.push(takeJob())
      for (const job of jobs) writeJobSync(job)
    } catch {
      // never throw from an exit handler
    }
  }

  /** Build the JSONL line, shrinking if needed. null = cannot fit. */
  function serialise(entry: AuditEntry): string | null {
    // Copy (incl. nested request/decision) so we never mutate the caller's object.
    const { v: _v, id: _id, ...rest } = entry
    void _v
    void _id
    const out: AuditEntry = { v: AUDIT_SCHEMA_VERSION, id: `${idPrefix}-${(seq++).toString(36)}`, ...rest }
    if (out.request && typeof out.request === 'object') out.request = { ...out.request }
    if (out.decision && typeof out.decision === 'object') out.decision = { ...out.decision }

    if (includeScreen) {
      if (typeof out.screenExcerpt === 'string') out.screenExcerpt = tailScreen(out.screenExcerpt)
    } else {
      delete out.screenExcerpt
    }

    if (redactTargets) {
      if (out.request && typeof out.request.target === 'string') {
        out.request.targetInfo = redactInfo(out.request.target)
        delete out.request.target
      }
      if (out.decision) {
        if (typeof out.decision.reason === 'string') {
          out.decision.reasonInfo = redactInfo(out.decision.reason)
          delete out.decision.reason
        }
        if (typeof out.decision.matchedPattern === 'string') {
          out.decision.matchedPatternInfo = redactInfo(out.decision.matchedPattern)
          delete out.decision.matchedPattern
        }
      }
    }

    let line = JSON.stringify(out) + '\n'
    if (Buffer.byteLength(line, 'utf8') <= maxLineBytes) return line

    // 1) drop the screen excerpt
    if (out.screenExcerpt !== undefined) {
      delete out.screenExcerpt
      out.truncated = true
      line = JSON.stringify(out) + '\n'
      if (Buffer.byteLength(line, 'utf8') <= maxLineBytes) {
        stats.truncated++
        return line
      }
    }

    // 2) truncate long strings, longest first
    out.truncated = true
    const slots: Array<[Record<string, unknown>, string]> = []
    if (out.request) slots.push([out.request as Record<string, unknown>, 'target'])
    if (out.decision) {
      slots.push([out.decision as Record<string, unknown>, 'reason'])
      slots.push([out.decision as Record<string, unknown>, 'matchedPattern'])
    }
    for (let i = 0; i < 16; i++) {
      line = JSON.stringify(out) + '\n'
      const over = Buffer.byteLength(line, 'utf8') - maxLineBytes
      if (over <= 0) {
        stats.truncated++
        return line
      }
      let best: [Record<string, unknown>, string] | null = null
      let bestLen = TRUNC_MIN_CHARS
      for (const [obj, key] of slots) {
        const val = obj[key]
        if (typeof val === 'string' && val.length > bestLen) {
          best = [obj, key]
          bestLen = val.length
        }
      }
      if (!best) break
      // Each removed char frees >= 1 byte, so cutting `over` chars (+ marker) suffices per field.
      const keep = Math.max(TRUNC_MIN_CHARS, bestLen - over - TRUNC_MARK.length)
      best[0][best[1]] = (best[0][best[1]] as string).slice(0, keep) + TRUNC_MARK
    }

    // 3) minimal record: keep the decision itself, shed everything else
    const req = out.request as Record<string, unknown> | undefined
    const dec = out.decision as Record<string, unknown> | undefined
    const minimal: Record<string, unknown> = {
      v: out.v,
      id: out.id,
      ts: out.ts,
      session: typeof out.session === 'string' ? out.session.slice(0, MINIMAL_SESSION_CHARS) : out.session,
      request: { type: req?.type },
      decision: { action: dec?.action, tier: dec?.tier },
      truncated: true,
    }
    line = JSON.stringify(minimal) + '\n'
    if (Buffer.byteLength(line, 'utf8') <= maxLineBytes) {
      stats.truncated++
      return line
    }

    // 4) last resort
    return null
  }

  return {
    record(entry: AuditEntry): void {
      try {
        if (closed) {
          stats.droppedClosed++
          return
        }
        // Serialise BEFORE evicting, so a failing entry never costs a good one.
        const line = serialise(entry)
        if (line === null) {
          stats.droppedOversize++
          return
        }
        const bytes = Buffer.byteLength(line, 'utf8')
        const day = dateBucket(entry.ts)

        if (queue.length >= maxQueue) {
          queue.shift()
          stats.droppedQueue++
        }
        queue.push({ day, line, bytes })
        void schedule()
      } catch {
        // Never propagate (e.g. unserialisable entry).
      }
    },
    flush,
    close(): Promise<void> {
      closed = true
      return flush()
    },
    closeSync,
    stats: () => ({ ...stats }),
  }
}

// ---------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------

export interface ReadAuditOptions {
  /** Inclusive lower bound (Date, epoch ms, ISO timestamp, or YYYY-MM-DD = start of that day UTC). */
  from?: Date | string | number
  /** Inclusive upper bound (Date, epoch ms, ISO timestamp, or YYYY-MM-DD = end of that day UTC). */
  to?: Date | string | number
  /** Audit directory. Defaults to $SMON_AUDIT_DIR || ~/.ist/smon/audit. */
  dir?: string
  /** Drop records whose `id` was already yielded (closeSync duplicates). Default true. Records without id are never dropped. */
  dedupe?: boolean
}

/**
 * A record as read back. `v` is always present: 0 when the line had no `v`
 * (legacy), otherwise the stored value as-is (normally a number; a corrupt
 * non-number value is passed through untouched).
 */
export type ReadAuditEntry = Omit<AuditEntry, 'v'> & {
  /** 0 when absent; otherwise the stored value, unvalidated — check `typeof v === 'number'`. */
  v: unknown
  [key: string]: unknown
}

const FILE_RE = /^audit-(\d{4}-\d{2}-\d{2})\.jsonl$/

/** Resolve a bound to epoch ms; undefined = unbounded; NaN = invalid. */
function toBound(b: Date | string | number | undefined, end: boolean): number | undefined {
  if (b === undefined) return undefined
  if (b instanceof Date) return b.getTime()
  // Non-finite or outside Date's range (±8.64e15 ms) → invalid.
  if (typeof b === 'number') return Number.isNaN(new Date(b).getTime()) ? NaN : b
  if (typeof b !== 'string') return NaN
  if (DAY_ONLY_RE.test(b)) {
    const t = Date.parse(`${b}T00:00:00.000Z`)
    // Reject impossible days that Date silently rolls over (2026-02-30 → 03-02).
    if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== b) return NaN
    return end ? t + 86_400_000 - 1 : t
  }
  return Date.parse(b)
}

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/**
 * Stream audit records in [from, to] (inclusive), oldest day file first.
 *
 *  - Day files outside the range are not opened.
 *  - Broken / non-object lines are skipped silently.
 *  - Unknown fields are passed through untouched (forward compatible).
 *  - Missing `v` is reported as 0; a present `v` is passed through as-is.
 *  - An invalid bound (Invalid Date, non-finite number, unparseable string,
 *    impossible day such as '2026-13-40' or '2026-02-30') yields NOTHING — it never throws and never silently
 *    widens the range to unbounded.
 *  - Records whose `ts` is unparseable are kept (their day file matched).
 *  - Missing directory / unreadable files yield nothing; never throws.
 *  - With `dedupe` (default) a repeated `id` within one day file is yielded
 *    only once (the set resets per file).
 *  - ORDER: files are read day by day, lines in append order. Append order is
 *    NOT guaranteed to be `ts` order (caller-supplied ts, several writer
 *    processes, closeSync re-writes). Sort by `ts` if order matters.
 */
export async function* readAudit(opts: ReadAuditOptions = {}): AsyncIterable<ReadAuditEntry> {
  const dir = opts.dir && opts.dir.length > 0 ? opts.dir : defaultDir()
  const from = toBound(opts.from, false)
  const to = toBound(opts.to, true)
  if ((from !== undefined && Number.isNaN(from)) || (to !== undefined && Number.isNaN(to))) return
  const dedupe = opts.dedupe !== false
  const fromDay = from !== undefined ? dayOf(from) : undefined
  const toDay = to !== undefined ? dayOf(to) : undefined

  let names: string[]
  try {
    names = await fsp.readdir(dir)
  } catch {
    return
  }

  const days = names
    .map((n) => FILE_RE.exec(n)?.[1])
    .filter((d): d is string => d !== undefined)
    .filter((d) => (fromDay === undefined || d >= fromDay) && (toDay === undefined || d <= toDay))
    .sort()

  for (const day of days) {
    // Duplicates only arise within one day file (same batch re-written), so
    // the id set is per file — bounded memory over long ranges.
    const seen = new Set<string>()
    const file = join(dir, `audit-${day}.jsonl`)
    let rl: ReturnType<typeof createInterface> | undefined
    let stream: ReturnType<typeof createReadStream> | undefined
    try {
      stream = createReadStream(file, { encoding: 'utf8' })
      stream.on('error', () => {})
      rl = createInterface({ input: stream, crlfDelay: Infinity })
      for await (const raw of rl) {
        const line = raw.trim()
        if (line.length === 0) continue
        let rec: unknown
        try {
          rec = JSON.parse(line)
        } catch {
          continue
        }
        if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) continue
        const obj = rec as Record<string, unknown>
        const t = typeof obj.ts === 'string' ? Date.parse(obj.ts) : NaN
        if (!Number.isNaN(t)) {
          if (from !== undefined && t < from) continue
          if (to !== undefined && t > to) continue
        }
        if (dedupe && typeof obj.id === 'string') {
          if (seen.has(obj.id)) continue
          seen.add(obj.id)
        }
        if (!('v' in obj)) obj.v = 0
        yield obj as ReadAuditEntry
      }
    } catch {
      // unreadable file — skip
    } finally {
      rl?.close()
      stream?.destroy()
    }
  }
}
