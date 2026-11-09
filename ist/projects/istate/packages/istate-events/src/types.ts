/**
 * istate event log — schema types and constants (format SSOT).
 *
 * Path:   <dir>/YYYY-MM-DD.jsonl   (UTC day; default dir: ~/.ist/logs/istate-events)
 * Line:   {"v":1,"ts":"<ISO ms UTC>","op":"set","scope":"session","id":"w1","key":"manager",…}
 *
 * Versioning: fields / op / scope values may only be ADDED within `v:1`; changing the
 * meaning or type of an existing field bumps `v`. Consumers must ignore unknown fields.
 */

export const ISTATE_EVENT_VERSION = 1

/** Days of daily files kept; older files are deleted (at most once per UTC day). */
export const DEFAULT_RETENTION_DAYS = 30

/** Per-day file cap (bytes). Events beyond it are dropped for the rest of that UTC day. */
export const DEFAULT_MAX_DAY_BYTES = 5 * 1024 * 1024

/** Total directory cap (bytes). Oldest daily files (never today's) are deleted beyond it. */
export const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024

/** Hex chars kept from the sha256 of the JSON-serialized value. */
export const HASH_HEX_LENGTH = 16

/**
 * Allowlisted values whose JSON serialization exceeds this many UTF-8 bytes are NOT
 * recorded in plaintext (len + hash only) — keeps one line small and bounded.
 */
export const MAX_PLAIN_BYTES = 1024

export type IstateOp = 'set' | 'unset' | 'drop' | 'rename'
export type IstateScope = 'session' | 'namespace' | 'global'

export const ISTATE_OPS: readonly IstateOp[] = ['set', 'unset', 'drop', 'rename']
export const ISTATE_SCOPES: readonly IstateScope[] = ['session', 'namespace', 'global']

/**
 * Why a key was removed without an explicit `istate delete` (added in 0.1.1, additive v:1 field):
 *  - clear: the whole scope was cleared (clearState)
 *  - gc:    gc archived an entry marked expired
 *  - ttl:   gc archived an entry whose expiresAt (--ttl) has passed
 * Writers may only send known values; readers must tolerate unknown ones.
 */
export type IstateCause = 'clear' | 'gc' | 'ttl'
export const ISTATE_CAUSES: readonly IstateCause[] = ['clear', 'gc', 'ttl']

/**
 * What a caller hands to the writer. `from` / `to` are the RAW values (any JSON value);
 * the writer turns them into len + hash, and keeps plaintext only for allowlisted keys.
 * Omit `from` / `to` (undefined) when there was no previous / no new value.
 */
export interface IstateEventInput {
  op: IstateOp
  scope: IstateScope
  /** Session id (scope=session) or namespace name (scope=namespace). Omitted for global. */
  id?: string
  /** Key (set/unset only). */
  key?: string
  /** Previous value (set: overwritten value, unset: removed value). */
  from?: unknown
  /** New value (set only). */
  to?: unknown
  /** rename only: the new session id. */
  newId?: string
  /** set / unset only: why the change happened when it was not a direct set/delete (0.1.1+). */
  cause?: IstateCause
}

/** A record as written by this package's writer (v:1). */
export interface IstateEvent {
  v: number
  ts: string
  op: IstateOp
  scope: IstateScope
  id?: string
  key?: string
  /** UTF-8 byte length of JSON.stringify(previous value). */
  fromLen?: number
  /** sha256 hex (first HASH_HEX_LENGTH chars) of JSON.stringify(previous value). */
  fromHash?: string
  toLen?: number
  toHash?: string
  /** Plaintext previous value — only when `key` is in the plainKeys allowlist. */
  from?: unknown
  /** Plaintext new value — only when `key` is in the plainKeys allowlist. */
  to?: unknown
  newId?: string
  /** 0.1.1+: see IstateCause. Absent = direct set / delete. */
  cause?: IstateCause
}

/**
 * A record as returned by the reader: forward-compatible view of a line.
 * Unknown op / scope values and unknown fields pass through; only `v` (number),
 * `ts` (string) and `op` (string) are checked.
 */
export type IstateEventRecord =
  Omit<Partial<IstateEvent>, 'v' | 'ts' | 'op' | 'scope' | 'cause'> & {
    v: number
    ts: string
    op: IstateOp | (string & {})
    scope?: IstateScope | (string & {})
    cause?: IstateCause | (string & {})
    [field: string]: unknown
  }

/** ~/.ist/state/history.config.json */
export interface HistoryConfig {
  /** Keys whose values are recorded in plaintext. Default []. */
  plainKeys: string[]
}
