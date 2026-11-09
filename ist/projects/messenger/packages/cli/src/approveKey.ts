/**
 * approve-key: explicit approval keystroke planning (pure, testable).
 *
 * Separated from cli.ts so the semantics can be unit-tested without importing
 * cli.ts (which runs main() on load). ADDITIVE: this does not touch the
 * existing `approve` command path.
 *
 * Contract:
 *   imessenger approve-key <session> <keys> [--named] [--enter]
 *     default → literal text, NO Enter (e.g. codex 'y', sendEnter:false)
 *     --enter → append Enter (sendEnter:true)
 *     --named → interpret <keys> as a tmux KEY NAME (e.g. 'Escape'), not text
 *     --force → skip the open-dialog guard (see checkApproveAllowed)
 *     Other --options are rejected; '--' ends options.
 */

import { parseArgs, LOG_VALUES } from './args.js'

export interface ApproveKeyPlan {
  session: string
  keys: string
  named: boolean
  withEnter: boolean
  /** Skip the open-dialog guard (set only when --force is given) */
  force?: boolean
}

/** A single terminal operation the plan expands to, in order. */
export type ApproveKeyOp =
  | { op: 'text'; arg: string } // paste literal text (no Enter)
  | { op: 'key'; arg: string } // send a named key (asKeyName, no Enter)
  | { op: 'enter' } // send Enter

/**
 * Parse approve-key argv (after the subcommand). Flags may appear in any order;
 * the first two non-flag tokens are <session> <keys>.
 */
export function parseApproveKeyArgs(
  args: string[]
): ApproveKeyPlan | { error: string } {
  // Unknown --options are rejected; '--' ends options (keys after it are literal)
  const p = parseArgs(args, { flags: ['--named', '--enter', '--force'], values: LOG_VALUES })
  if ('error' in p) return p
  const named = p.flags.has('--named')
  const withEnter = p.flags.has('--enter')
  const force = p.flags.has('--force')
  const positional = p.positional
  if (positional.length !== 2) {
    return { error: 'Usage: imessenger approve-key <session> <keys> [--named] [--enter] [--force] [--from <session>] [--caller <name>]' }
  }
  return { session: positional[0], keys: positional[1], named, withEnter, ...(force ? { force: true } : {}) }
}

/** Expand a plan into ordered terminal operations. */
export function approveKeyOps(plan: ApproveKeyPlan): ApproveKeyOp[] {
  const ops: ApproveKeyOp[] = [
    plan.named ? { op: 'key', arg: plan.keys } : { op: 'text', arg: plan.keys },
  ]
  if (plan.withEnter) ops.push({ op: 'enter' })
  return ops
}
