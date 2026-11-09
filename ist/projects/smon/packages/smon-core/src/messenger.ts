import { spawn } from 'child_process'

/**
 * Manager-message delivery via `imessenger send <target> <message>`.
 *
 * imessenger exit codes (see projects/messenger/architecture/notes/dialogbug-debug.md):
 *   0 — delivered.
 *   5 — REJECTED_WAITING (messenger-cli ≥ 0.5.0): the target has a dialog open
 *       (permission prompt / question). NOTHING was typed. Retry later.
 *   6 — BUSY: the sender saw the target waiting and typed nothing. Nothing is
 *       queued anywhere (the old "6 = queued = success" reading was wrong).
 *   3 — NOT_DELIVERED (messenger-cli 0.7.0): typed but not delivered (stuck in
 *       the input box, lost, or send-retry saw a dialog). Logged as failed with
 *       the stderr reason, NOT retried (the text may sit in the box: a re-send
 *       could duplicate it). The outcome carries `inputPending` so callers do
 *       not re-type it either (the monitor only re-checks the recipient pane).
 *   other / spawn error — permanent failure for this message (no retry).
 *   (messenger-cli 0.7.0 itself exits 0 / 1 / 3 / 5 for `send`; 6 is reserved.)
 *
 * VERSION GUARD (qa5 HIGH): messenger-cli < 0.5.0 (e.g. the installed 0.3.7)
 * exits 6 when it *detects* a waiting target, but when detection misses an open
 * dialog it types the message + Enter into it (the original bug — the Enter can
 * pick "1. Yes"). Retrying 6 there would only add injection chances right after
 * a dialog appears. So the retry is enabled only when `<cmd> --version` reports
 * ≥ 0.5.0 (cached per command). Older or unknown versions: ONE attempt (legacy
 * behaviour), 5/6 logged as NOT delivered, plus a one-time warning.
 *
 * Delivery is async and never blocks the event loop. Per target there is at
 * most ONE send in flight; further messages wait in a small pending list that
 * is de-duplicated by key (default: the message text; callers pass a key that
 * leaves out per-send parts such as a screen-file path) and capped (oldest
 * dropped, logged). On 6 BUSY (≥ 0.5.0) the in-flight message is retried with
 * backoff (default 2s,4s,8s,15s,30s,30s,30s ≈ 2 min). When it finally gives up
 * the target is considered unreachable and the remaining backlog is dropped too
 * (each logged) — a later message starts afresh.
 *
 * On 5 REJECTED_WAITING (≥ 0.5.0) the message is NEVER given up (1009 alert
 * loss: a manager permission dialog open > 2 min used to drop the alert): it is
 * HELD and re-sent (backoff capped at holdMaxBackoffMs) until the dialog closes.
 * Exit-5 attempts do not consume the finite retry budget. The pending queue
 * behind it keeps its order (same key = merged). Only isCurrent() → false
 * (stale) ends a hold without delivery.
 *
 * A hung send is killed after DEFAULT_SEND_TIMEOUT_MS (30s safety net) together
 * with its whole process group (spawned detached), so imessenger's own
 * children do not linger. A send WE killed is UNCERTAIN (it may have typed the
 * message already): never retried (no duplicate delivery) — logged
 * [DELIVER-UNCERTAIN] and ended; the backlog behind it is kept.
 *
 * Env: imessenger inherits process.env (smon-cli ≥ 0.9.1 puts
 * IST_MESSENGER_FROM / IST_MESSENGER_CALLER there). `messengerFrom` (option)
 * overrides IST_MESSENGER_FROM only; IST_MESSENGER_CALLER is never invented.
 *
 * The message is passed as a plain argv element (spawn, NO shell), so it must
 * NOT be shell-escaped (escaping used to deliver literal backslashes).
 */

export const EXIT_DELIVERED = 0
/** messenger-cli 0.7.0 `send`: typed but not delivered (stuck / lost / dialog-open). */
export const EXIT_NOT_DELIVERED = 3
export const EXIT_REJECTED_WAITING = 5
export const EXIT_BUSY = 6
export const RETRYABLE_EXIT_CODES: ReadonlySet<number> = new Set([EXIT_REJECTED_WAITING, EXIT_BUSY])
/** Backoff before retry #1, #2, … (ms). Sum ≈ 2 min. */
export const DEFAULT_BACKOFF_MS: readonly number[] = [2000, 4000, 8000, 15000, 30000, 30000, 30000]
export const DEFAULT_MAX_PENDING = 20
/** Max wait between re-sends while held on exit 5 (dialog open). */
export const DEFAULT_HOLD_MAX_BACKOFF_MS = 10000
/** While held, log one line per this many exit-5 attempts (plus the first). */
export const HOLD_LOG_EVERY = 10
/**
 * Min spacing between two sends to the same target (stale-esc 1003 B2): two
 * escalations typed into the manager back-to-back (11:47:09, same second) →
 * only one arrived. Sends are already serialized per target; this also keeps
 * the next one from landing while the manager is still taking the previous.
 */
export const DEFAULT_MIN_GAP_MS = 1500
/** Safety net: kill an imessenger process that hangs. A kill = UNCERTAIN, never retried. */
export const DEFAULT_SEND_TIMEOUT_MS = 30000
/** First messenger-cli version whose exit 5/6 guarantee "nothing was typed". */
export const MIN_RETRY_VERSION = '0.5.0'

export type DeliveryOutcome =
  | { status: 'delivered'; attempts: number }
  | {
      status: 'failed'; attempts: number; exitCode: number | null; error: string
      /** We killed a hung send: it may have typed the message already. */
      uncertain?: true
      /** exit 3: the text was typed and may still sit in the target's input box. Never re-type it. */
      inputPending?: true
    }
  | { status: 'dropped'; reason: string }

export interface SendAttempt {
  exitCode: number | null
  error?: string
  /** We killed the send after the timeout: it may or may not have typed the message. */
  timedOut?: boolean
}

/**
 * Env for an imessenger child: inherits process.env; `messengerFrom` (non-blank)
 * overrides IST_MESSENGER_FROM. IST_MESSENGER_CALLER is left as inherited. Pure.
 */
export function buildMessengerEnv(base: NodeJS.ProcessEnv, messengerFrom?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  const from = messengerFrom?.trim()
  if (from) env.IST_MESSENGER_FROM = from
  return env
}

export interface DelivererOptions {
  /** imessenger binary (default: $SMON_IMESSENGER_BIN or 'imessenger'). */
  command?: string
  backoffMs?: readonly number[]
  maxPending?: number
  /** Cap on the wait between re-sends while held on exit 5 (default DEFAULT_HOLD_MAX_BACKOFF_MS). */
  holdMaxBackoffMs?: number
  sendTimeoutMs?: number
  /** Min ms between two send attempts to the same target (default DEFAULT_MIN_GAP_MS; 0 = off). */
  minGapMs?: number
  /**
   * IST_MESSENGER_FROM for every send (overrides the inherited value). Default:
   * inherit process.env (smon-cli ≥ 0.9.1 sets it there).
   */
  messengerFrom?: string
  log?: (msg: string) => void
  /** Test seam: perform one send attempt (`env` = the child's full environment). */
  runSend?: (command: string, target: string, message: string, timeoutMs: number, env: NodeJS.ProcessEnv) => Promise<SendAttempt>
  /** Test seam: wait `ms`. */
  sleep?: (ms: number) => Promise<void>
  /** Test seam: `<command> --version` output (null = unknown). */
  probeVersion?: (command: string) => Promise<string | null>
  /** Test seam: clock (ms) for the re-probe throttle. */
  now?: () => number
}

/** Min interval between exit-5-triggered re-probes of the same command. */
export const REPROBE_THROTTLE_MS = 60000

/** A message older than this at send time carries '(queued Ns ago)'. */
export const LATE_NOTE_MS = 10000

export interface SendOptions {
  /**
   * Checked before EVERY attempt (incl. the first, and each backoff retry):
   * false → the message no longer describes reality (e.g. the escalated prompt
   * was answered meanwhile) → dropped as 'stale', never delivered late.
   */
  isCurrent?: () => boolean
  /**
   * Called once with the FINAL outcome (delivered / failed / dropped incl.
   * 'stale'), e.g. so the caller records "the manager has it" only on real
   * delivery. Errors thrown by the callback are swallowed.
   */
  onOutcome?: (o: DeliveryOutcome) => void
}

interface Job {
  message: string
  key: string
  queuedAt: number
  isCurrent?: () => boolean
  promise: Promise<DeliveryOutcome>
  resolve: (o: DeliveryOutcome) => void
}

interface TargetQueue {
  inFlight: Job | null
  pending: Job[]
}

const short = (m: string): string => {
  const one = m.replace(/\s+/g, ' ').trim()
  return one.length > 80 ? one.slice(0, 79) + '…' : one
}

/** Attach an onOutcome callback (errors swallowed); returns the same promise. */
function withOutcome(p: Promise<DeliveryOutcome>, cb?: (o: DeliveryOutcome) => void): Promise<DeliveryOutcome> {
  if (cb) void p.then((o) => { try { cb(o) } catch { /* never break delivery */ } })
  return p
}

/** "cli v0.5.0" / "0.5.0" → [0,5,0]; null when no x.y.z is found. Pure. */
export function parseVersion(text: string | null | undefined): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text ?? '')
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/**
 * The messenger-cli version from `imessenger --version` output — ONLY from a
 * line that says "cli v<x.y.z>" / "imessenger v<x.y.z>" (shim vs npm bin
 * link) or names messenger-cli. Any other x.y.z (e.g. a
 * wrapper/shim printing "node v22.19.0") is ignored → null = unknown (retry
 * off). Returns "x.y.z". Pure.
 */
export function parseCliVersion(output: string | null | undefined): string | null {
  for (const line of (output ?? '').split(/\r?\n/)) {
    const m = /(?:^|[\s(])(?:cli|imessenger) v(\d+\.\d+\.\d+)\b/i.exec(line)
      ?? /messenger-cli\S*?[\s@:v]+v?(\d+\.\d+\.\d+)\b/i.exec(line)
    if (m) return m[1]
  }
  return null
}

/** a ≥ b for x.y.z strings; unknown a → false. Pure. */
export function versionAtLeast(a: string | null | undefined, b: string): boolean {
  const pa = parseVersion(a)
  const pb = parseVersion(b)!
  if (!pa) return false
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i]
  return true
}

function killGroup(pid: number | undefined): void {
  if (!pid) return
  try { process.kill(-pid, 'SIGKILL') } catch {
    try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
  }
}

/** `<command> --version` (stdout), null on error/timeout. Never rejects. */
export function probeImessengerVersion(command: string, timeoutMs = 5000): Promise<string | null> {
  return new Promise((resolve) => {
    let out = ''
    let settled = false
    const done = (v: string | null): void => { if (!settled) { settled = true; clearTimeout(timer); resolve(v) } }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true })
    } catch {
      resolve(null)
      return
    }
    const timer = setTimeout(() => { killGroup(child.pid); done(null) }, timeoutMs)
    child.stdout?.on('data', (d: Buffer) => { if (out.length < 200) out += d.toString() })
    child.on('error', () => done(null))
    child.on('close', (code) => done(code === 0 ? out.trim() : null))
  })
}

/** One `imessenger send` attempt: resolves with the exit code, never rejects. */
export function runImessengerSend(command: string, target: string, message: string, timeoutMs: number, env: NodeJS.ProcessEnv = buildMessengerEnv(process.env)): Promise<SendAttempt> {
  return new Promise((resolve) => {
    let stderr = ''
    let settled = false
    const done = (a: SendAttempt): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(a)
    }
    let child: ReturnType<typeof spawn>
    try {
      // detached → own process group, so a hang kill also reaches grandchildren.
      child = spawn(command, ['send', target, message], { stdio: ['ignore', 'ignore', 'pipe'], detached: true, env })
    } catch (e) {
      resolve({ exitCode: null, error: e instanceof Error ? e.message : String(e) })
      return
    }
    const timer = setTimeout(() => {
      killGroup(child.pid)
      done({ exitCode: null, error: `timed out after ${timeoutMs}ms`, timedOut: true })
    }, timeoutMs)
    child.stderr?.on('data', (d: Buffer) => { if (stderr.length < 500) stderr += d.toString() })
    child.on('error', (e) => done({ exitCode: null, error: e.message }))
    child.on('close', (code) => done({ exitCode: code, error: stderr.trim() || undefined }))
  })
}

export class MessageDeliverer {
  private readonly command: string
  private readonly backoffMs: readonly number[]
  private readonly maxPending: number
  private readonly holdMaxBackoffMs: number
  private readonly sendTimeoutMs: number
  private readonly messengerFrom: string | undefined
  private log: (msg: string) => void
  private readonly runSend: NonNullable<DelivererOptions['runSend']>
  private readonly sleep: NonNullable<DelivererOptions['sleep']>
  private readonly probeVersion: NonNullable<DelivererOptions['probeVersion']>
  private readonly queues = new Map<string, TargetQueue>()
  private readonly retryCapable = new Map<string, Promise<boolean>>()
  private readonly lastReprobe = new Map<string, number>()
  private readonly now: () => number
  private readonly minGapMs: number
  private readonly lastSendAt = new Map<string, number>()

  constructor(options: DelivererOptions = {}) {
    this.now = options.now ?? Date.now
    this.command = options.command ?? ''
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS
    this.maxPending = Math.max(1, options.maxPending ?? DEFAULT_MAX_PENDING)
    this.holdMaxBackoffMs = Math.max(0, options.holdMaxBackoffMs ?? DEFAULT_HOLD_MAX_BACKOFF_MS)
    this.sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS
    this.messengerFrom = options.messengerFrom
    this.minGapMs = Math.max(0, options.minGapMs ?? DEFAULT_MIN_GAP_MS)
    this.log = options.log ?? ((m) => console.log(m))
    this.runSend = options.runSend ?? runImessengerSend
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.probeVersion = options.probeVersion ?? ((c) => probeImessengerVersion(c))
  }

  setLogger(log: (msg: string) => void): void {
    this.log = log
  }

  /** Resolved per attempt so $SMON_IMESSENGER_BIN can be set after import. */
  private currentCommand(): string {
    return this.command || process.env.SMON_IMESSENGER_BIN || 'imessenger'
  }

  /** Is 5/6 retry safe for `command` (messenger-cli ≥ MIN_RETRY_VERSION)? Cached; warns once when not. */
  retryEnabled(command: string = this.currentCommand(), quiet = false): Promise<boolean> {
    let p = this.retryCapable.get(command)
    if (!p) {
      p = this.probeVersion(command).then((v) => {
        const ok = versionAtLeast(parseCliVersion(v), MIN_RETRY_VERSION)
        if (!ok && !quiet) {
          this.log(`[DELIVER-WARN] imessenger ${v ? `'${v}'` : '(version unknown)'} < ${MIN_RETRY_VERSION}: exit 5/6 retry DISABLED (older versions can type into an undetected dialog) — one attempt per message; install @ist/messenger-cli ≥ ${MIN_RETRY_VERSION}`)
        }
        return ok
      }, () => false)
      this.retryCapable.set(command, p)
    }
    return p
  }

  /**
   * Retry is off but imessenger just answered exit 5 (a ≥ 0.5.0 code): it may
   * have been upgraded since the cached probe. Drop the cache and probe again,
   * at most once per REPROBE_THROTTLE_MS per command. Returns the new verdict,
   * or false when throttled.
   */
  private async reprobe(command: string, target: string): Promise<boolean> {
    const t = this.now()
    const last = this.lastReprobe.get(command)
    if (last !== undefined && t - last < REPROBE_THROTTLE_MS) return false
    this.lastReprobe.set(command, t)
    this.retryCapable.delete(command)
    const ok = await this.retryEnabled(command, true)
    this.log(ok
      ? `[DELIVER] ${target}: exit 5 with retry off — re-probe: imessenger ≥ ${MIN_RETRY_VERSION}, exit 5/6 retry ENABLED`
      : `[DELIVER] ${target}: exit 5 with retry off — re-probe: still < ${MIN_RETRY_VERSION} (or unknown), retry stays off`)
    return ok
  }

  /** Is a message with this dedup key already in flight / pending for `target`? */
  isQueued(target: string, key: string): boolean {
    const q = this.queues.get(target)
    return !!q && (q.inFlight?.key === key || q.pending.some((j) => j.key === key))
  }

  /** The outcome promise of the job with this dedup key in flight / pending for `target`, if any. */
  queuedOutcome(target: string, key: string): Promise<DeliveryOutcome> | undefined {
    const q = this.queues.get(target)
    if (!q) return undefined
    return (q.inFlight?.key === key ? q.inFlight : q.pending.find((j) => j.key === key))?.promise
  }

  /**
   * Queue `message` for `target`. Resolves when it is delivered, finally fails,
   * or is dropped. A message with the same dedup `key` (default: the text)
   * already in flight / pending for the same target returns that job's promise
   * instead of queueing a duplicate.
   */
  send(target: string, message: string, key: string = message, opts: SendOptions = {}): Promise<DeliveryOutcome> {
    let q = this.queues.get(target)
    if (!q) {
      q = { inFlight: null, pending: [] }
      this.queues.set(target, q)
    }
    const dup = q.inFlight?.key === key ? q.inFlight : q.pending.find((j) => j.key === key)
    if (dup) {
      this.log(`[DELIVER] ${target}: identical message already queued — not queued again (${short(message)})`)
      return withOutcome(dup.promise, opts.onOutcome)
    }
    let resolve!: (o: DeliveryOutcome) => void
    const promise = new Promise<DeliveryOutcome>((r) => { resolve = r })
    withOutcome(promise, opts.onOutcome)
    q.pending.push({ message, key, promise, resolve, queuedAt: this.now(), isCurrent: opts.isCurrent })
    while (q.pending.length > this.maxPending) {
      const old = q.pending.shift()!
      this.log(`[DELIVER] ${target}: backlog full (${this.maxPending}) — dropped oldest pending message: ${short(old.message)}`)
      old.resolve({ status: 'dropped', reason: 'backlog-full' })
    }
    if (!q.inFlight) void this.drain(target, q)
    return promise
  }

  /** Messages waiting or in flight for `target` (for tests / status). */
  backlog(target: string): number {
    const q = this.queues.get(target)
    return q ? q.pending.length + (q.inFlight ? 1 : 0) : 0
  }

  /** Resolves once every target's queue is empty (tests / graceful shutdown). */
  async idle(): Promise<void> {
    for (;;) {
      const busy = [...this.queues.values()].flatMap((q) => [q.inFlight, ...q.pending]).filter(Boolean) as Job[]
      if (busy.length === 0) return
      await Promise.all(busy.map((j) => j.promise))
    }
  }

  private async drain(target: string, q: TargetQueue): Promise<void> {
    while (q.pending.length > 0) {
      const job = q.pending.shift()!
      q.inFlight = job
      const outcome = await this.deliverOne(target, job)
      q.inFlight = null
      job.resolve(outcome)
      if (outcome.status === 'failed' && outcome.attempts > 1 && outcome.exitCode !== null && RETRYABLE_EXIT_CODES.has(outcome.exitCode)) {
        // Target stayed unreachable for the whole backoff window: the backlog
        // would only repeat the same 2 minutes per message. Drop it, loudly.
        for (const rest of q.pending.splice(0)) {
          this.log(`[DELIVER] ${target}: dropped pending message (target unreachable): ${short(rest.message)}`)
          rest.resolve({ status: 'dropped', reason: 'target-unreachable' })
        }
      }
    }
    if (!q.inFlight && q.pending.length === 0) this.queues.delete(target)
  }

  /** isCurrent() guard: a throwing check counts as still current (never lose a message to a bug). */
  private stillCurrent(job: Job): boolean {
    if (!job.isCurrent) return true
    try { return job.isCurrent() } catch { return true }
  }

  private async deliverOne(target: string, job: Job): Promise<DeliveryOutcome> {
    const { message } = job
    const command = this.currentCommand()
    let canRetry = await this.retryEnabled(command)
    let budgeted = 0 // attempts that count against the finite retry budget (all but held exit 5)
    let held = 0     // consecutive exit-5 attempts while holding
    for (let attempt = 1; ; attempt++) {
      // Per-target spacing FIRST, then the freshness check (QA 1003 LOW): the
      // prompt may be answered during the wait — check it right before sending.
      const sinceLast = this.now() - (this.lastSendAt.get(target) ?? -Infinity)
      if (sinceLast < this.minGapMs) await this.sleep(this.minGapMs - sinceLast)
      if (!this.stillCurrent(job)) {
        this.log(`[DELIVER] ${target}: dropped stale message (no longer current${attempt > 1 ? ` after ${attempt - 1} attempt(s)` : ''}): ${short(message)}`)
        return { status: 'dropped', reason: 'stale' }
      }
      const ageMs = this.now() - job.queuedAt
      const text = ageMs > LATE_NOTE_MS ? `${message} (queued ${Math.round(ageMs / 1000)}s ago)` : message
      const t0 = this.now()
      // Env resolved per attempt (process.env may change after import, like the command).
      const r = await this.runSend(command, target, text, this.sendTimeoutMs, buildMessengerEnv(process.env, this.messengerFrom))
      this.lastSendAt.set(target, this.now())
      const took = this.now() - t0
      if (r.timedOut) {
        // We killed it: it may already have typed the message. Retrying could
        // deliver it twice → UNCERTAIN, never retried, backlog kept.
        this.log(`[DELIVER-UNCERTAIN] ${target}: attempt ${attempt} killed (${r.error ?? `timed out after ${this.sendTimeoutMs}ms`}) — delivery unknown, NOT retried (avoid duplicate): ${short(message)}`)
        return { status: 'failed', attempts: attempt, exitCode: null, error: r.error ?? `timed out after ${this.sendTimeoutMs}ms`, uncertain: true }
      }
      if (r.exitCode === EXIT_DELIVERED) {
        // (B1) every attempt's result is logged — 'queued for delivery' alone
        // could not tell a lost message from a delivered one (1003).
        this.log(`[DELIVER] ${target}: attempt ${attempt} → exit 0 delivered (${took}ms${r.error ? `, stderr: ${short(r.error)}` : ''})${attempt > 1 ? ` — delivered on attempt ${attempt}` : ''}${held > 0 ? ` after ${held} hold(s) on an open dialog` : ''}: ${short(message)}`)
        return { status: 'delivered', attempts: attempt }
      }
      const retryable = r.exitCode !== null && RETRYABLE_EXIT_CODES.has(r.exitCode)
      const what = r.exitCode === EXIT_REJECTED_WAITING ? 'exit 5 REJECTED_WAITING (dialog open)'
        : r.exitCode === EXIT_BUSY ? 'exit 6 BUSY (target waiting, nothing typed)'
        : r.exitCode === EXIT_NOT_DELIVERED ? `exit 3 NOT_DELIVERED (typed, not delivered${r.error ? `: ${short(r.error)}` : ''})`
        : r.exitCode === null ? `error: ${r.error ?? 'unknown'}`
        : `exit ${r.exitCode}${r.error ? ` (${short(r.error)})` : ''}`
      if (r.exitCode === EXIT_REJECTED_WAITING && !canRetry) {
        canRetry = await this.reprobe(command, target)
      }
      if (r.exitCode === EXIT_REJECTED_WAITING && canRetry) {
        // HOLD (1009): the manager has a dialog open — nothing was typed. Never
        // give up; re-send once it closes. Not counted against the budget.
        held++
        const base = this.backoffMs.length > 0 ? this.backoffMs[Math.min(held - 1, this.backoffMs.length - 1)] : 0
        const wait = Math.min(base, this.holdMaxBackoffMs)
        if (held === 1 || held % HOLD_LOG_EVERY === 0) {
          this.log(`[DELIVER-HOLD] ${target}: attempt ${attempt} → ${what} (${took}ms) — holding (${held} rejection(s) so far, ${this.backlog(target) - 1} queued behind), re-send in ${wait}ms: ${short(message)}`)
        }
        await this.sleep(wait)
        continue
      }
      held = 0
      budgeted++
      if (retryable && canRetry && budgeted <= this.backoffMs.length) {
        const wait = this.backoffMs[budgeted - 1]
        this.log(`[DELIVER] ${target}: attempt ${attempt} → ${what} (${took}ms) — retry ${budgeted}/${this.backoffMs.length} in ${wait}ms`)
        await this.sleep(wait)
        continue
      }
      const why = !retryable ? what
        : canRetry ? `${what}, gave up after ${attempt} attempts`
        : `${what}, no retry (imessenger < ${MIN_RETRY_VERSION})`
      this.log(`[DELIVER-FAILED] ${target}: NOT delivered — ${why} (attempt ${attempt}, ${took}ms): ${short(message)}`)
      if (r.exitCode === EXIT_NOT_DELIVERED) return { status: 'failed', attempts: attempt, exitCode: r.exitCode, error: why, inputPending: true }
      return { status: 'failed', attempts: attempt, exitCode: r.exitCode, error: why }
    }
  }
}

/** Process-wide deliverer used by sendMessage() and the default Notifier. */
export const defaultDeliverer = new MessageDeliverer()

/**
 * Queue a message for async delivery (retry on exit 5/6 when imessenger ≥
 * 0.5.0). Returns true = accepted for delivery (NOT "delivered"); outcomes are
 * logged by the deliverer. `dedupKey` defaults to the message text.
 */
export function sendMessage(session: string, message: string, dedupKey?: string, opts: SendOptions = {}): boolean {
  void defaultDeliverer.send(session, message, dedupKey, opts)
  return true
}
