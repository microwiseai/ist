/**
 * Validation of session names before they reach tmux.
 *
 * Up to 0.5.0 tmux.ts ran tmux through `child_process.exec` with the name unquoted, so `x;cmd`,
 * `$(cmd)` or a backtick would run in the shell. Since the move to @ist/terminal-backend there is
 * no shell (argv), but the check stays as defence in depth and as the public contract
 * (UnsafeTmuxArgError, nothing run). Same rule and error as @ist/basic-messenger >=0.4.1.
 */

/** Session names: letters, digits, `.`, `_`, `-` (all isesh / ist-- names fit). */
const SESSION_NAME_RE = /^[A-Za-z0-9._-]+$/

/** Thrown when a session name could be interpreted by the shell. Nothing was run. */
export class UnsafeTmuxArgError extends Error {
  readonly code = 'UNSAFE_TMUX_ARG'
  readonly kind = 'session' as const
  constructor(readonly value: string) {
    super(`Invalid session name ${JSON.stringify(value)}: only letters, digits, '.', '_' and '-' are allowed`)
    this.name = 'UnsafeTmuxArgError'
  }
}

export function isSafeSessionName(name: string): boolean {
  return typeof name === 'string' && SESSION_NAME_RE.test(name)
}

/** Throws {@link UnsafeTmuxArgError} unless `name` is a safe session name. */
export function assertSafeSessionName(name: string): void {
  if (!isSafeSessionName(name)) throw new UnsafeTmuxArgError(String(name))
}
