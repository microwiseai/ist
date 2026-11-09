/**
 * v1 error taxonomy (interface-v1 §3). Every failure is a typed TerminalError; swallowing is an
 * explicit per-call opt-in (`onError`). InvalidName / InvalidOption / CapabilityUnsupported are
 * call-contract violations: thrown before anything runs and NEVER swallowed by `onError`.
 */

export type TerminalErrorCode =
  | 'SessionNotFound'
  | 'ServerUnavailable'
  | 'Timeout'
  | 'InvalidName'
  | 'InvalidOption'
  | 'CapabilityUnsupported'
  | 'CommandFailed'

export abstract class TerminalError extends Error {
  abstract readonly code: TerminalErrorCode
  constructor(
    /** 'tmux' | 'conpty' (or the factory, for pre-construction errors). */
    public readonly backend: string,
    message: string,
  ) {
    super(`[${backend}] ${message}`)
    this.name = new.target.name
  }
}

/** The addressed session does not exist. */
export class SessionNotFoundError extends TerminalError {
  readonly code = 'SessionNotFound' as const
  constructor(backend: string, public readonly session: string, public readonly stderr = '') {
    super(backend, `session not found: ${session}`)
  }
}

/** The backend server is not there (no tmux server / socket, ConPTY daemon unreachable). Distinct from "0 sessions". */
export class ServerUnavailableError extends TerminalError {
  readonly code = 'ServerUnavailable' as const
  constructor(backend: string, public readonly detail = '') {
    super(backend, `server unavailable${detail ? `: ${detail}` : ''}`)
  }
}

/** A call exceeded its timeout; a tmux child is SIGKILLed. */
export class TimeoutError extends TerminalError {
  readonly code = 'Timeout' as const
  constructor(backend: string, public readonly operation: string, public readonly timeoutMs: number) {
    super(backend, `${operation} timed out after ${timeoutMs}ms`)
  }
}

/** A logical session name violates the grammar (checked before execution). */
export class InvalidNameError extends TerminalError {
  readonly code = 'InvalidName' as const
  constructor(backend: string, public readonly value: string, public readonly reason: string) {
    super(backend, `invalid session name ${JSON.stringify(value)}: ${reason}`)
  }
}

/** Unknown option key, or an option value of the wrong type/range (checked before execution). */
export class InvalidOptionError extends TerminalError {
  readonly code = 'InvalidOption' as const
  constructor(
    backend: string,
    public readonly where: string,
    /** Offending keys (unknown keys, or the key whose value is invalid). */
    public readonly keys: readonly string[],
    public readonly reason = 'unknown option',
  ) {
    super(backend, `${where}: ${reason} ${keys.map((k) => `'${k}'`).join(', ')}`)
  }
}

/** A required / requested capability is missing (unknown capability names count as missing). */
export class CapabilityUnsupportedError extends TerminalError {
  readonly code = 'CapabilityUnsupported' as const
  constructor(
    backend: string,
    public readonly missing: readonly string[],
    /** Package version (and, for ConPTY, daemon protocol) that answered. */
    public readonly version: string,
  ) {
    super(backend, `capability unsupported: ${missing.join(', ')} (${version})`)
  }
}

/** Any other failure. */
export class CommandFailedError extends TerminalError {
  readonly code = 'CommandFailed' as const
  constructor(
    backend: string,
    /** argv that failed (tmux) — empty for daemon ops. */
    public readonly command: readonly string[],
    message: string,
    public readonly stderr = '',
    public readonly exitCode?: number | string,
  ) {
    super(backend, `${command.length ? `${command.join(' ')}: ` : ''}${message}`)
  }
}

/** True for errors `onError` may swallow (execution results — never contract violations). */
export function isSwallowable(e: unknown): boolean {
  return (
    e instanceof SessionNotFoundError ||
    e instanceof ServerUnavailableError ||
    e instanceof TimeoutError ||
    e instanceof CommandFailedError
  )
}
