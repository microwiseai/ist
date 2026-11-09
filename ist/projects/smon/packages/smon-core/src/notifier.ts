/**
 * Notifier - Manager notification logic
 *
 * Responsible for sending notifications to the manager session
 */

import { sendMessage, defaultDeliverer, type SendOptions } from './messenger.js'
import { DEFAULT_ESCALATION_DIR, SCREEN_PLACEHOLDER, formatManagerLine, needsDetailFile, writeDetailFile } from './escalationLine.js'

export type EventType = 'idle' | 'escalation' | 'error' | 'stopped' | 'warning' | 'info'

export interface NotifyOptions extends SendOptions {
  /**
   * Re-send of an earlier alert: reuse its detail (screen) file instead of
   * writing a new one, so the retry is the SAME escalation (same line, same file).
   */
  detailFile?: string | null
}

export interface NotifierOptions {
  notifySession: string
  dryRun?: boolean
  verbose?: boolean
  /** Where multi-line escalation/screen detail files go (default ~/.ist/smon/escalations). */
  escalationDir?: string
  /**
   * Per-session recipient (passbook §3.2-4: manager ?? owner). Returns the
   * session to message, or null → `notifySession`. Unset → always `notifySession`.
   * Must not throw (guarded anyway).
   */
  resolveRecipient?: (session: string) => string | null
}

/**
 * The line actually sent to the manager (single line, ~300 chars; see escalationLine.ts):
 *   escalation → '[smon] ESCALATE <session> <type:action> screen=<file> reason="…" target="…"'
 *   other short single-line events keep the legacy "[TYPE] session: message";
 *   multi-line ones become '[smon] <TYPE> <session> detail=<file> text="…"'.
 * `writeFile` is only called when the message needs a detail file; null from it
 * → the full text is inlined (screen=unavailable full="…"). Pure otherwise.
 */
export function managerLine(
  session: string,
  type: EventType,
  message: string,
  writeFile: () => string | null
): string {
  const needs = needsDetailFile(message)
  if (type !== 'escalation' && !needs) return `[${type.toUpperCase()}] ${session}: ${message}`
  return formatManagerLine(session, type, message, needs ? writeFile() ?? 'failed' : null)
}

/** Dedup key for a manager line: the same line with the per-send screen path left out. Pure. */
export function managerLineKey(session: string, type: EventType, message: string): string {
  return managerLine(session, type, message, () => SCREEN_PLACEHOLDER)
}

export class Notifier {
  private options: Required<Omit<NotifierOptions, 'escalationDir' | 'resolveRecipient'>> & { escalationDir: string }
  private resolveRecipient: ((session: string) => string | null) | null
  // Deduplication: Map<message, timestamp>
  private recentMessages: Map<string, number> = new Map()
  // Deduplication TTL (30 seconds)
  private readonly DEDUP_TTL = 30000

  constructor(options: NotifierOptions) {
    this.options = {
      notifySession: options.notifySession,
      dryRun: options.dryRun ?? false,
      verbose: options.verbose ?? false,
      escalationDir: options.escalationDir ?? DEFAULT_ESCALATION_DIR,
    }
    this.resolveRecipient = options.resolveRecipient ?? null
    // Delivery outcomes (retries on exit 5/6, final failures) go to this log.
    defaultDeliverer.setLogger((m) => this.log(m))
  }

  /**
   * Send notification to manager.
   *
   * @param dedup When true (default) an identical message sent within DEDUP_TTL
   *   is suppressed. Callers that own their own dedup (e.g. the idle-settle state
   *   machine, which already guarantees one ping per task cycle) pass false so a
   *   legitimate repeat — a second task completing within the TTL — is not lost.
   */
  /** Returns the detail (screen) file written for this message, if any. */
  notify(session: string, type: EventType, message: string, dedup: boolean = true, opts: NotifyOptions = {}): string | null {
    const msg = `[${type.toUpperCase()}] ${session}: ${message}`
    const now = Date.now()

    // Deduplication: skip if same message was sent recently
    if (dedup) {
      const lastSent = this.recentMessages.get(msg)
      if (lastSent && (now - lastSent) < this.DEDUP_TTL) {
        this.log(`[DEDUP] Skipping duplicate message: ${msg}`)
        return null
      }
    }

    // Mark as sent (still tracked so a later dedup=true call sees this send)
    this.recentMessages.set(msg, now)

    // Clean up old entries
    for (const [key, timestamp] of this.recentMessages) {
      if (now - timestamp > this.DEDUP_TTL) {
        this.recentMessages.delete(key)
      }
    }

    // Full (possibly multi-line) message stays in the daemon log.
    this.log(msg)

    const target = this.recipientFor(session)
    if (!this.options.dryRun) {
      // Same content already queued / retrying for the manager (e.g. a 60s
      // re-escalation while the first is still in backoff) → no new file, no new send.
      const key = managerLineKey(session, type, message)
      const queued = defaultDeliverer.queuedOutcome(target, key)
      if (queued) {
        this.log(`[DEBUG] same message already queued for ${target} — not sent again`)
        // The caller still learns the real outcome (merged into the queued job).
        const cb = opts.onOutcome
        if (cb) void queued.then((o) => { try { cb(o) } catch { /* ignore */ } })
        return null
      }
      let detailFile: string | null = null
      const line = managerLine(session, type, message, () => {
        if (opts.detailFile) return (detailFile = opts.detailFile)
        const p = writeDetailFile(this.options.escalationDir, session, type, message)
        detailFile = p
        if (!p) this.log(`[WARN] could not write escalation detail file under ${this.options.escalationDir} — full text inlined in the line`)
        return p
      })
      this.log(`[DEBUG] Calling sendMessage to ${target}: ${line}`)
      // Async: retried on imessenger exit 5/6, outcome logged by the deliverer.
      // opts.isCurrent: re-checked before every attempt → a stale one is dropped.
      const accepted = sendMessage(target, line, key, { isCurrent: opts.isCurrent, onOutcome: opts.onOutcome })
      this.log(`[DEBUG] sendMessage result: ${accepted ? 'queued for delivery' : 'rejected'}`)
      return detailFile
    } else {
      this.log(`[DEBUG] DRY RUN - would send to ${target}`)
      // Nothing to deliver: count it as handled so callers' "manager has it"
      // bookkeeping (e.g. re-escalation suppression) behaves as in a real run.
      // Async, like a real delivery (callers finish their own bookkeeping first).
      const cb = opts.onOutcome
      if (cb) void Promise.resolve().then(() => { try { cb({ status: 'delivered', attempts: 0 }) } catch { /* ignore */ } })
      return null
    }
  }

  /** Where a notice about `session` goes: the resolver's answer, else notifySession. Never throws. */
  recipientFor(session: string): string {
    if (!this.resolveRecipient) return this.options.notifySession
    try {
      return this.resolveRecipient(session) || this.options.notifySession
    } catch {
      return this.options.notifySession
    }
  }

  /**
   * Log with timestamp
   */
  log(msg: string): void {
    const ts = new Date().toLocaleTimeString()
    console.log(`[${ts}] ${msg}`)
  }

  get notifySession(): string {
    return this.options.notifySession
  }

  get dryRun(): boolean {
    return this.options.dryRun
  }

  get verbose(): boolean {
    return this.options.verbose
  }
}
