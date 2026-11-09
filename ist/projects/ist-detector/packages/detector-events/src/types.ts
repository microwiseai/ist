/**
 * Detector event log — schema types and constants (format SSOT).
 *
 * Path:   <dir>/YYYY-MM-DD.jsonl   (default dir: ~/.ist/logs/detector-events)
 * Line:   {"v":1,"ts":"<ISO ms UTC>","run":"<id>","seq":<n>,"event":"…","session":"…",…}
 *
 * Versioning: adding fields / event / reason values keeps `v`; changing the meaning
 * or type of an existing field or event bumps `v`. Consumers must ignore unknown fields.
 */

export const EVENT_LOG_VERSION = 1

/** Days of daily files kept; older files are deleted (startup + once per day). */
export const DEFAULT_EVENT_LOG_RETENTION_DAYS = 100

/** Per-day file cap (bytes). Events beyond it are dropped for the rest of that UTC day. */
export const DEFAULT_EVENT_LOG_MAX_DAY_BYTES = 50 * 1024 * 1024

/** Total directory cap (bytes). Oldest daily files (never today's) are deleted beyond it. */
export const DEFAULT_EVENT_LOG_MAX_TOTAL_BYTES = 1024 * 1024 * 1024

/** Default heartbeat interval (seconds). 0 / negative via env disables it. */
export const DEFAULT_HEARTBEAT_SEC = 60

export type DetectorEventType =
  | 'daemon_start'
  | 'snapshot'
  | 'session_new'
  | 'status'
  | 'session_ended'
  | 'daemon_stop'
  | 'heartbeat'

/**
 * session_ended reasons — only values the detector can actually distinguish:
 *  - tmux_gone:   the ist--<name> tmux session no longer exists (tmux list-sessions)
 *  - unmonitored: detection was turned OFF server-side (monitored=off) — the tmux
 *                 session may still be alive, but it is no longer tracked
 */
export type SessionEndReason = 'tmux_gone' | 'unmonitored'

/** Optional per-event fields. `from`/`to` are raw detector states (never folded). */
export interface DetectorEventFields {
  from?: string
  to?: string
  cliType?: string
  profile?: string
  pid?: number
  /** session_ended only: why tracking stopped (see SessionEndReason). */
  reason?: SessionEndReason
  /** heartbeat only: number of sessions currently being watched. */
  n?: number
}

/** A record as written by this package's EventLog. */
export interface DetectorEvent extends DetectorEventFields {
  v: number
  ts: string
  run: string
  seq: number
  event: DetectorEventType
  session: string
}

/**
 * A record as returned by the reader: forward-compatible view of a line.
 * Unknown `event` / `reason` values and unknown fields are passed through as-is
 * (written by a newer producer); only `v` (number) and `event` (string) are checked.
 */
export type DetectorEventRecord =
  Omit<Partial<DetectorEvent>, 'v' | 'event' | 'reason'> & {
    v: number
    event: DetectorEventType | (string & {})
    reason?: SessionEndReason | (string & {})
    [field: string]: unknown
  }
