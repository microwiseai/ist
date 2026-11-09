/**
 * @ist/messenger-events - types (writer API + on-disk line shapes)
 *
 * The on-disk format is documented in README "Event log format" (v:1). Fields are only ever ADDED;
 * existing fields never change meaning.
 */

// ─── Writer API ───────────────────────────────────────────────────────────────

export type EventVia = 'cli' | 'lib'
export type EventFromSrc = 'flag' | 'option' | 'env' | 'tmux'
export type EventCallerSrc = 'flag' | 'option' | 'config' | 'env' | 'self' | 'parent'
/**
 * Delivery stage (set by the CLI):
 * - 'typed'    pasted only; text left in the input box (no Enter)
 * - 'sent'     Enter sent, but submission not confirmed by observing the input box
 * - 'verified' submission confirmed by observing the input box
 * - 'submitted' @deprecated kept for type compatibility; since basic-messenger 0.3.0 the CLI writes only typed|sent|verified
 */
export type EventStage = 'typed' | 'sent' | 'verified' | 'submitted'

/**
 * Well-known result fields (placeholders filled by the CLI via ctx or rec.set()).
 * The lib itself never sets them, except `kind` when passed explicitly.
 */
export interface EventResultFields {
  /** Explicit send classification (suppresses auto `tag`). */
  kind?: string | null
  /** How far delivery got. */
  stage?: EventStage | null
  /** Number of injection attempts. */
  attempts?: number | null
  /** Number of holds (waits) before delivery. */
  holds?: number | null
  /** Whether a dialog/prompt was detected on the target. */
  dialog?: boolean | null
  /** Expected pane pattern after injection. */
  expect?: string | null
  /** Whether `expect` matched. */
  expectMatched?: boolean | null
}

/** Context of a scope (one logical injection operation = one line). */
export interface EventScopeContext extends EventResultFields {
  /** Event name, e.g. 'send' | 'key' | 'cancel' | 'approve' */
  event: string
  /** 'cli' (messenger-cli command) or 'lib' (library call). Default 'lib'. */
  via?: EventVia
  /** Identifies the calling program/component (e.g. 'smon', 'imessenger'). */
  caller?: string | null
  /**
   * How `caller` was obtained. If this KEY is present (even null), `caller`/`callerSrc` are used
   * as given and no fallback runs (e.g. CLI `--caller` → 'flag'). Absent → resolution order.
   */
  callerSrc?: EventCallerSrc | null
  /** Sending session. Falls back to configure() → IST_MESSENGER_FROM → current tmux session. */
  from?: string | null
  /** How `from` was obtained. Default 'option' when `from` is given. */
  fromSrc?: EventFromSrc | null
  /** Target session. */
  to: string | null
  /** Any extra event-specific fields (must not collide with reserved keys). */
  [extra: string]: unknown
}

/** Handle passed to a scope callback to add result fields. */
export interface EventRecord {
  /** Merge extra fields into the line (reserved keys are ignored). */
  set(fields: EventResultFields & Record<string, unknown>): void
  /** Mark the operation failed (ok:false) with a short reason. */
  fail(reason: string): void
  /** Clear a previous failure (ok:true, no reason), e.g. after a successful retry. */
  succeed(): void
  /** Account injected text (len / sha12 only — the text itself is never stored). Primitives call this automatically. */
  addText(text: string): void
  /** Account injected key names (keys[]). Primitives call this automatically. */
  addKeys(...keys: string[]): void
}

export interface EventLogConfig {
  /** Default caller for lib-originated lines. */
  caller?: string | null
  /** Default `from` (fromSrc:'option'). */
  from?: string | null
}

// ─── On-disk lines (reader) ───────────────────────────────────────────────────

/** Fields common to every operation line (`event` ≠ 'capped'). Unknown fields pass through. */
export interface MessengerEventCommon extends EventResultFields {
  /** Schema version (1). */
  v: number
  /** ISO-8601 UTC start time of the operation. */
  ts: string
  event: string
  via: EventVia
  caller: string | null
  callerSrc: EventCallerSrc | null
  from: string | null
  fromSrc: EventFromSrc | null
  fromTmux?: string
  to: string | null
  toTmux?: string
  ok: boolean
  reason?: string
  durMs: number
  pid: number
  ppid: number
  parentCmd: string | null
  /** Host lib version (`@ist/basic-messenger`), or null if no host registered. */
  ver: string | null
  /** `@ist/messenger-events` version (added in messenger-events 0.1.0). */
  evVer?: string | null
  /** Total injected text length (UTF-16 code units). Present only if text was injected. */
  len?: number
  /** First 12 hex chars of sha256 of all injected text. */
  sha12?: string | null
  /** Named keys pressed, in order. */
  keys?: string[]
  /** Auto tag from a leading '[..]' (text lines without `kind`). */
  tag?: string | null
  [extra: string]: unknown
}

/** A text/send operation line. */
export interface MessengerSendEvent extends MessengerEventCommon {
  event: 'send'
}

/** A key-only operation line. */
export interface MessengerKeyEvent extends MessengerEventCommon {
  event: 'key'
  keys: string[]
}

/** Written once per UTC day when the daily size cap is reached; later lines of that day are skipped. */
export interface MessengerCappedEvent {
  v: number
  ts: string
  event: 'capped'
  /** UTC day (YYYY-MM-DD) of the file that was capped. */
  day: string
  /** Daily cap in bytes. */
  capBytes: number
  /** File size (bytes) when the cap was hit. */
  bytes: number
  pid: number
  evVer: string | null
  [extra: string]: unknown
}

/** Any line read back from the log. Narrow with `isSendEvent` / `isKeyEvent` / `isCappedEvent`. */
export type MessengerEvent = MessengerEventCommon | MessengerCappedEvent
