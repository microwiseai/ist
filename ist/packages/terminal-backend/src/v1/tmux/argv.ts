/**
 * tmux argv hygiene shared by TmuxCore and the /tmux extension.
 *
 * tmux's argument parser (cmd_parse_from_arguments) treats ANY argv element that ENDS in ';' as a
 * command separator and drops that ';' — even with execFile (no shell). `x\;` is the escape: tmux
 * strips the ';' and turns the preceding '\' back into ';'. So a free-form value is passed as ONE
 * element with a trailing ';' rewritten to '\;'. A value that itself ends in '\;' cannot be
 * represented unambiguously → InvalidOption (never a silently different value).
 * (Literal typed text uses `send-keys -H 3b` instead — see TmuxCore.typeText.)
 */
import { InvalidOptionError } from '../errors.js'

/** A free-form value as ONE tmux argv element (trailing ';' preserved). */
export function tmuxValue(where: string, key: string, v: unknown): string {
  if (typeof v !== 'string') throw new InvalidOptionError('tmux', where, [key], 'must be a string —')
  if (v.endsWith('\\;')) throw new InvalidOptionError('tmux', where, [key], 'cannot end with "\\;" (tmux command-separator escaping is ambiguous) —')
  return v.endsWith(';') ? `${v.slice(0, -1)}\\;` : v
}

/** A key token for `send-keys` (`;`, `M-;` …) — same trailing-';' escape. */
export function keyArg(k: string): string {
  return k.endsWith(';') ? `${k.slice(0, -1)}\\;` : k
}
