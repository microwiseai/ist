/**
 * `imessenger sig "<command>" [--json]` — print the smon target signature of a command text
 * (targetSig: "ts1:" + 16 hex of sha256 over the text with every whitespace and '│' removed).
 * For filling stableAllow entries of istate global `approval-approvers`. Pure: no tmux, no log.
 *
 * Several positional words are joined with a space (whitespace does not change the sig).
 * '--' ends options, for a command that starts with '--'.
 */

import { parseArgs } from './args.js'
import { normalizeCommand, targetSig } from './dialogParse.js'

export const SIG_USAGE = 'Usage: imessenger sig "<command>" [--json]'

export type SigResult = { code: 0; out: string } | { code: 1; err: string[] }

export function runSig(args: string[]): SigResult {
  const p = parseArgs(args, { flags: ['--json'], values: [] })
  if ('error' in p) return { code: 1, err: [p.error, SIG_USAGE] }
  if (p.positional.length === 0) return { code: 1, err: [SIG_USAGE] }
  const text = p.positional.join(' ')
  const normalized = normalizeCommand(text)
  if (normalized === '') return { code: 1, err: ['The command text is empty (only whitespace / │)', SIG_USAGE] }
  const sig = targetSig(text)
  return { code: 0, out: p.flags.has('--json') ? JSON.stringify({ sig, normalized }) : sig }
}
