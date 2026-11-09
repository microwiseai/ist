/**
 * R-CAP (0.4.0-beta.7): option-key validation and requireFeatures.
 *
 * Every public option object is checked against an explicit key table. The tables are typed
 * `Record<keyof X, true>` so adding a field to an option interface without listing it here is a
 * compile error (the table can never silently lag the type). TypeScript alone cannot catch a
 * newer consumer on an older backend — hence the runtime check.
 */
import {
  TerminalFeatureUnsupportedError,
  TerminalInvalidOptionError,
  type AttachInteractiveOptions,
  type CaptureOptions,
  type CreateSessionOptions,
  type RenameSessionOptions,
  type ITerminalBackend,
  type ListSessionsOptions,
  type OutputLogOptions,
  type PaneQueryOptions,
  type SendKeysOptions,
  type SendTextOptions,
  type TerminalFeature,
  type WatchOptions,
} from './interface.js'

type KeyTable<T> = Readonly<Record<keyof Required<T>, true>>

export const CAPTURE_KEYS: KeyTable<CaptureOptions> = { lines: true, ansi: true, joinWrapped: true, throwOnError: true, timeoutMs: true }
export const LIST_SESSIONS_KEYS: KeyTable<ListSessionsOptions> = { throwOnError: true, timeoutMs: true }
export const PANE_QUERY_KEYS: KeyTable<PaneQueryOptions> = { throwOnError: true, timeoutMs: true }
export const OUTPUT_LOG_KEYS: KeyTable<OutputLogOptions> = { format: true }
export const WATCH_KEYS: KeyTable<WatchOptions> = { intervalMs: true, mode: true }
export const SEND_KEYS_KEYS: KeyTable<SendKeysOptions> = { enter: true, asKeyName: true, literal: true }
export const SEND_TEXT_KEYS: KeyTable<SendTextOptions> = { bracketed: true }
export const RENAME_SESSION_KEYS: KeyTable<RenameSessionOptions> = { title: true }
export const ATTACH_INTERACTIVE_KEYS: KeyTable<AttachInteractiveOptions> = { title: true }
export const CREATE_SESSION_KEYS: KeyTable<CreateSessionOptions> = {
  command: true, args: true, cwd: true, env: true, cols: true, rows: true, logFile: true, title: true,
}

/**
 * Throw TerminalInvalidOptionError if `opts` carries a key outside `allowed`. `null`/`undefined`
 * opts and keys whose value is `undefined` are accepted (they request nothing). A non-object
 * `opts` is rejected too (it cannot be an options bag).
 */
export function checkOptions(backend: string, where: string, opts: unknown, allowed: Readonly<Record<string, true>>): void {
  if (opts === undefined || opts === null) return
  if (typeof opts !== 'object' || Array.isArray(opts)) {
    throw new TerminalInvalidOptionError(backend, where, [`<${Array.isArray(opts) ? 'array' : typeof opts}>`])
  }
  const unknown: string[] = []
  for (const k of Object.keys(opts)) {
    if ((opts as Record<string, unknown>)[k] === undefined) continue
    if (!Object.prototype.hasOwnProperty.call(allowed, k)) unknown.push(k)
  }
  if (unknown.length) throw new TerminalInvalidOptionError(backend, where, unknown)
}

/** Shared body of the backends' requireFeatures methods. */
export function assertFeatures(backend: string, supports: (f: TerminalFeature) => boolean, features: readonly TerminalFeature[]): void {
  const missing = [...new Set(features)].filter((f) => !supports(f))
  if (missing.length) throw new TerminalFeatureUnsupportedError(backend, missing.join(', '), missing)
}

/**
 * Declare the features a consumer needs, on ANY backend (R-CAP): throws
 * TerminalFeatureUnsupportedError listing every missing feature. Uses the backend's own
 * requireFeatures when present, otherwise its supportsFeature (a backend without
 * supportsFeature supports nothing).
 */
export function requireFeatures(backend: Pick<ITerminalBackend, 'type' | 'supportsFeature'> & Partial<Pick<ITerminalBackend, 'requireFeatures'>>, features: readonly TerminalFeature[]): void {
  if (typeof backend.requireFeatures === 'function') return backend.requireFeatures(features)
  const supports = typeof backend.supportsFeature === 'function' ? (f: TerminalFeature) => backend.supportsFeature(f) === true : () => false
  assertFeatures(String(backend.type ?? 'unknown'), supports, features)
}
