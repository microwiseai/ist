import { spawn } from 'child_process'

/**
 * Manager-message delivery via `imessenger send <target> <message>`.
 *
 * NOTE: same implementation as @ist/smon-core src/messenger.ts (sbot does not
 * depend on smon-core). Keep the two in sync.
 *
 * imessenger exit codes (see projects/messenger/architecture/notes/dialogbug-debug.md):
 *   0 — delivered.
 *   5 — REJECTED_WAITING (messenger-cli ≥ 0.5.0): the target has a dialog open
 *       (permission prompt / question). NOTHING was typed. Retry later.
 *   6 — BUSY: the sender saw the target waiting and typed nothing. Nothing is
 *       queued anywhere (the old "6 = queued = success" reading was wrong).
 *   other / spawn error — permanent failure for this message (no retry).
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
 * dropped, logged). On 5/6 (≥ 0.5.0) the in-flight message is retried with
 * backoff (default 2s,4s,8s,15s,30s,30s,30s ≈ 2 min). When it finally gives up
 * the target is considered unreachable and the remaining backlog is dropped too
 * (each logged) — a later message starts afresh.
 *
 * A hung send is killed after DEFAULT_SEND_TIMEOUT_MS together with its whole
 * process group (spawned detached), so imessenger's own children do not linger.
 *
 * The message is passed as a plain argv element (spawn, NO shell), so it must
 * NOT be shell-escaped (escaping used to deliver literal backslashes).
 */

export const EXIT_DELIVERED = 0
export const EXIT_REJECTED_WAITING = 5
export const EXIT_BUSY = 6
export const RETRYABLE_EXIT_CODES: ReadonlySet<number> = new Set([EXIT_REJECTED_WAITING, EXIT_BUSY])
/** Backoff before retry #1, #2, … (ms). Sum ≈ 2 min. */
export const DEFAULT_BACKOFF_MS: readonly number[] = [2000, 4000, 8000, 15000, 30000, 30000, 30000]
export const DEFAULT_MAX_PENDING = 5
/** Kill an imessenger process that hangs (0.5.0 needs ≤ ~4.5s in the worst case). */
export const DEFAULT_SEND_TIMEOUT_MS = 30000
/** First messenger-cli version whose exit 5/6 guarantee "nothing was typed". */
export const MIN_RETRY_VERSION = '0.5.0'

export type DeliveryOutcome =
  | { status: 'delivered'; attempts: number }
  | { status: 'failed'; attempts: number; exitCode: number | null; error: string }
  | { status: 'dropped'; reason: string }

export interface SendAttempt {
  exitCode: number | null
  error?: string
}

export interface DelivererOptions {
  /** imessenger binary (default: $SMON_IMESSENGER_BIN or 'imessenger'). */
  command?: string
  backoffMs?: readonly number[]
  maxPending?: number
  sendTimeoutMs?: number
  log?: (msg: string) => void
  /** Test seam: perform one send attempt. */
  runSend?: (command: string, target: string, message: string, timeoutMs: number) => Promise<SendAttempt>
  /** Test seam: wait `ms`. */
  sleep?: (ms: number) => Promise<void>
  /** Test seam: `<command> --version` output (null = unknown). */
  probeVersion?: (command: string) => Promise<string | null>
  /** Test seam: clock (ms) for the re-probe throttle. */
  now?: () => number
}

/** Min interval between exit-5-triggered re-probes of the same command. */
export const REPROBE_THROTTLE_MS = 60000

interface Job {
  message: string
  key: string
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
export function runImessengerSend(command: string, target: string, message: string, timeoutMs: number): Promise<SendAttempt> {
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
      child = spawn(command, ['send', target, message], { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
    } catch (e) {
      resolve({ exitCode: null, error: e instanceof Error ? e.message : String(e) })
      return
    }
    const timer = setTimeout(() => {
      killGroup(child.pid)
      done({ exitCode: null, error: `timed out after ${timeoutMs}ms` })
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
  private readonly sendTimeoutMs: number
  private log: (msg: string) => void
  private readonly runSend: NonNullable<DelivererOptions['runSend']>
  private readonly sleep: NonNullable<DelivererOptions['sleep']>
  private readonly probeVersion: NonNullable<DelivererOptions['probeVersion']>
  private readonly queues = new Map<string, TargetQueue>()
  private readonly retryCapable = new Map<string, Promise<boolean>>()
  private readonly lastReprobe = new Map<string, number>()
  private readonly now: () => number

  constructor(options: DelivererOptions = {}) {
    this.now = options.now ?? Date.now
    this.command = options.command ?? ''
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS
    this.maxPending = Math.max(1, options.maxPending ?? DEFAULT_MAX_PENDING)
    this.sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS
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

  /**
   * Queue `message` for `target`. Resolves when it is delivered, finally fails,
   * or is dropped. A message with the same dedup `key` (default: the text)
   * already in flight / pending for the same target returns that job's promise
   * instead of queueing a duplicate.
   */
  send(target: string, message: string, key: string = message): Promise<DeliveryOutcome> {
    let q = this.queues.get(target)
    if (!q) {
      q = { inFlight: null, pending: [] }
      this.queues.set(target, q)
    }
    const dup = q.inFlight?.key === key ? q.inFlight : q.pending.find((j) => j.key === key)
    if (dup) {
      this.log(`[DELIVER] ${target}: identical message already queued — not queued again (${short(message)})`)
      return dup.promise
    }
    let resolve!: (o: DeliveryOutcome) => void
    const promise = new Promise<DeliveryOutcome>((r) => { resolve = r })
    q.pending.push({ message, key, promise, resolve })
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
      const outcome = await this.deliverOne(target, job.message)
      q.inFlight = null
      job.resolve(outcome)
      if (outcome.status === 'failed' && outcome.attempts > 1) {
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

  private async deliverOne(target: string, message: string): Promise<DeliveryOutcome> {
    const command = this.currentCommand()
    let canRetry = await this.retryEnabled(command)
    for (let attempt = 1; ; attempt++) {
      const r = await this.runSend(command, target, message, this.sendTimeoutMs)
      if (r.exitCode === EXIT_DELIVERED) {
        if (attempt > 1) this.log(`[DELIVER] ${target}: delivered on attempt ${attempt}`)
        return { status: 'delivered', attempts: attempt }
      }
      const retryable = r.exitCode !== null && RETRYABLE_EXIT_CODES.has(r.exitCode)
      const what = r.exitCode === EXIT_REJECTED_WAITING ? 'exit 5 REJECTED_WAITING (dialog open)'
        : r.exitCode === EXIT_BUSY ? 'exit 6 BUSY (target waiting, nothing typed)'
        : r.exitCode === null ? `error: ${r.error ?? 'unknown'}`
        : `exit ${r.exitCode}${r.error ? ` (${short(r.error)})` : ''}`
      if (r.exitCode === EXIT_REJECTED_WAITING && !canRetry) {
        canRetry = await this.reprobe(command, target)
      }
      if (retryable && canRetry && attempt <= this.backoffMs.length) {
        const wait = this.backoffMs[attempt - 1]
        this.log(`[DELIVER] ${target}: ${what} — retry ${attempt}/${this.backoffMs.length} in ${wait}ms`)
        await this.sleep(wait)
        continue
      }
      const why = !retryable ? what
        : canRetry ? `${what}, gave up after ${attempt} attempts`
        : `${what}, no retry (imessenger < ${MIN_RETRY_VERSION})`
      this.log(`[DELIVER-FAILED] ${target}: NOT delivered — ${why}: ${short(message)}`)
      return { status: 'failed', attempts: attempt, exitCode: r.exitCode, error: why }
    }
  }
}

/** Process-wide deliverer used by the sbot Notifier (one in-flight send per target). */
export const defaultDeliverer = new MessageDeliverer()
