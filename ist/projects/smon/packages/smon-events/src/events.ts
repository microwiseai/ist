/**
 * Event stream contract (v1).
 *
 * Path:   <dir>/<YYYY-MM-DD>.jsonl   dir = $SMON_EVENTS_DIR or ~/.ist/smon/events
 *         date bucket = UTC date of the event's `ts`.
 * Line:   one JSON object per line: { v: 1, ts, type, pid, ...payload }
 *
 * Privacy: NO body / screen / command text anywhere — only session names,
 * kinds, lengths, hashes, counts and durations.
 *
 * Compat: v1 is additive-only (new optional fields, new event types). Readers
 * MUST pass unknown fields and unknown types through. A breaking change bumps `v`.
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

export const EVENTS_SCHEMA_VERSION = 1 as const

export function defaultEventsDir(): string {
  return process.env.SMON_EVENTS_DIR || join(homedir(), '.ist', 'smon', 'events')
}

/** Common envelope of every line. */
export interface EventEnvelope {
  /** Schema version (1). A line without `v` is treated as v0 by consumers. */
  v: number
  /**
   * Writer-owned unique id `<16 hex = 8 random bytes per writer>-<seq base36>`
   * (additive in v1; absent on lines from other writers). The same id twice in
   * one day file = the same event written twice (closeSync); readEvents dedupes.
   */
  id?: string
  /** ISO 8601 UTC with milliseconds, e.g. 2026-10-25T07:26:32.016Z. */
  ts: string
  type: string
  /** pid of the process that wrote the line. */
  pid: number
}

/**
 * Waiting status of a session. Known values: 'pending' | 'escalated' | 'judging'.
 * Open set: readers must accept (and pass through) other strings.
 */
export type WaitingStatus = 'pending' | 'escalated' | 'judging' | (string & {})

export type EventRole = 'primary' | 'approve' | 'self-watch'

export interface WatchStartEvent extends EventEnvelope {
  type: 'watch.start'
  /** daemon pid */
  daemon: number
  sessions: string[]
  patterns: string[]
  /** notify target session, or null */
  notify: string | null
  selfWatch: { session: string; status: string } | null
  escalateTo: string | null
  strategy?: string
  version?: string
}

export interface WatchStopEvent extends EventEnvelope {
  type: 'watch.stop'
  daemon: number
  reason?: string
}

export interface WaitingTransitionEvent extends EventEnvelope {
  type: 'waiting.transition'
  session: string
  role: EventRole | (string & {})
  /** null = was not waiting */
  from: WaitingStatus | null
  /** null = no longer waiting */
  to: WaitingStatus | null
}

export interface PromptClosedEvent extends EventEnvelope {
  type: 'prompt.closed'
  session: string
  resolvedBy: 'smon' | 'external' | (string & {})
  /** option label/number chosen (never prompt body text) */
  option?: string
  durationMs: number
}

/** Delivery state of one escalation to its recipient (smon-core live `escalation.delivery`). */
export type EscalationDelivery = 'queued' | 'delivered' | 'failed'

/**
 * An escalation's delivery state changed. One escalation = one `at`:
 * `from: null` = it appeared, `to: null` = it is gone (the waiting run ended or a
 * newer escalation replaced it). Derived from the live snapshot, so a state that
 * lasted less than one poll interval may not be recorded.
 */
export interface EscalationDeliveryEvent extends EventEnvelope {
  type: 'escalation.delivery'
  session: string
  role: EventRole | (string & {})
  /** epoch ms the escalation was created (smon-core live `escalation.at`) — identifies it */
  at: number
  from: EscalationDelivery | null
  to: EscalationDelivery | null
}

/** Written by the writer itself: events it had to drop. */
export interface WriterDroppedEvent extends EventEnvelope {
  type: 'writer.dropped'
  reason: 'queue-overflow' | 'daily-cap' | (string & {})
  /** dropped events counted at the time of writing this line */
  count: number
}

export type KnownEvent =
  | WatchStartEvent
  | WatchStopEvent
  | WaitingTransitionEvent
  | PromptClosedEvent
  | EscalationDeliveryEvent
  | WriterDroppedEvent

export type KnownEventType = KnownEvent['type']

/** Any line with an unknown type (or a newer version): all fields passed through. */
export interface UnknownEvent extends EventEnvelope {
  [key: string]: unknown
}

export type SmonEvent = KnownEvent | UnknownEvent

export const KNOWN_EVENT_TYPES: readonly KnownEventType[] = [
  'watch.start',
  'watch.stop',
  'waiting.transition',
  'prompt.closed',
  'escalation.delivery',
  'writer.dropped',
]

/** Narrow an event to a known type: `if (isEventType(e, 'watch.start')) e.daemon`. */
export function isEventType<T extends KnownEventType>(e: SmonEvent, type: T): e is Extract<KnownEvent, { type: T }> {
  return e.type === type
}

/** Types a caller may emit (`writer.dropped` is reserved for the writer). */
export type EmittableEvent = Exclude<KnownEvent, WriterDroppedEvent>

/** Input to `emit`: the payload; v / ts / pid are filled by the writer when absent. */
export type EventInput<E extends EmittableEvent = EmittableEvent> = E extends EmittableEvent
  ? Omit<E, 'v' | 'id' | 'ts' | 'pid'> & Partial<Pick<E, 'ts' | 'pid'>>
  : never

/** Accepted time inputs: ISO string, epoch ms or Date. */
export type TimeInput = string | number | Date

/**
 * Inclusive range bound for readers (same rule as @ist/smon-audit readAudit):
 * Date | ISO timestamp | 'YYYY-MM-DD' (= start of that UTC day as `from`,
 * end of that UTC day as `to`). An invalid bound yields nothing (never throws).
 */
export type RangeBound = Date | string

/** UTC day bucket (YYYY-MM-DD) of an ISO ts / Date / epoch ms. */
export function dayOf(t: string | number | Date): string {
  return new Date(t).toISOString().slice(0, 10)
}
