/**
 * @ist/basic-messenger - Validation of values interpolated into tmux shell commands
 *
 * tmux.ts runs tmux through `child_process.exec` (a shell string), with the session name and
 * the key name unquoted (`tmux has-session -t =<name>`, `tmux send-keys -t =<name>: <key>`).
 * Without a check, a target such as `x;cmd`, `$(cmd)` or a backtick would run in the shell.
 * Every function that puts one of these values into a command validates it first and throws
 * {@link UnsafeTmuxArgError} before any shell is started.
 *
 * The allowed sets are deliberately conservative: only characters that the shell never
 * interprets when unquoted.
 */

/** Session names: letters, digits, `.`, `_`, `-` (all isesh / ist-- names fit). */
const SESSION_NAME_RE = /^[A-Za-z0-9._-]+$/

/** Single-character keys typed as-is (no shell metacharacters, no glob characters). */
const SINGLE_KEY_CHAR = '[A-Za-z0-9.,/_+=:@%-]'

/** tmux named keys (same set as `imessenger key`), matched case-insensitively. */
const NAMED_KEYS = [
  'Up', 'Down', 'Left', 'Right',
  'Enter', 'Escape', 'Tab', 'BTab', 'BSpace', 'Space',
  'Home', 'End', 'PageUp', 'PageDown', 'PgUp', 'PgDn', 'PPage', 'NPage',
  'Insert', 'IC', 'Delete', 'DC',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
  'KPEnter', 'KP0', 'KP1', 'KP2', 'KP3', 'KP4', 'KP5', 'KP6', 'KP7', 'KP8', 'KP9',
]

/** `[C-|M-|S-]*` + (named key | one safe character). E.g. `y`, `Escape`, `C-c`, `M-x`, `S-Up`. */
const KEY_NAME_RE = new RegExp(
  `^(?:[CMS]-)*(?:${NAMED_KEYS.join('|')}|${SINGLE_KEY_CHAR})$`,
  'i'
)

/** Thrown when a session or key name could be interpreted by the shell. Nothing was run. */
export class UnsafeTmuxArgError extends Error {
  readonly code = 'UNSAFE_TMUX_ARG'
  constructor(readonly kind: 'session' | 'key', readonly value: string) {
    super(
      kind === 'session'
        ? `Invalid session name ${JSON.stringify(value)}: only letters, digits, '.', '_' and '-' are allowed`
        : `Invalid tmux key name ${JSON.stringify(value)}: expected a key such as Enter, Escape, Up, C-c, M-x, F1 or one letter/digit`
    )
    this.name = 'UnsafeTmuxArgError'
  }
}

export function isSafeSessionName(name: string): boolean {
  return typeof name === 'string' && SESSION_NAME_RE.test(name)
}

export function isSafeKeyName(key: string): boolean {
  return typeof key === 'string' && KEY_NAME_RE.test(key)
}

/** Throws {@link UnsafeTmuxArgError} unless `name` is a safe session name. */
export function assertSafeSessionName(name: string): void {
  if (!isSafeSessionName(name)) throw new UnsafeTmuxArgError('session', String(name))
}

/** Throws {@link UnsafeTmuxArgError} unless `key` is a safe tmux key name. */
export function assertSafeKeyName(key: string): void {
  if (!isSafeKeyName(key)) throw new UnsafeTmuxArgError('key', String(key))
}
