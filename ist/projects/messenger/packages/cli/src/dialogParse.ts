/**
 * Command block of the dialog at the bottom of a pane + the smon target signature.
 *
 * A small copy of @ist/messenger-status 0.5.0 `parseDialog` (only the command frame part), so this
 * line builds on stable dependencies. The command block of a Claude Code permission dialog sits
 * between two dashed rules (╌┄┈ ×10+) above the options:
 *
 *    Bash command
 *    Publish sbot 2.6.11 without pushing
 *   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 *    glpkg publish --push false 2>&1 | tail -8
 *   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 *    Do you want to proceed?
 *    ❯ 1. Yes
 *
 * When only the LOWER dashed rule is on screen (a long command whose top scrolled off), the visible
 * "│"-framed tail is returned with partial=true; it must never be treated as the full command.
 *
 * targetSig is the smon-core contract (liveState.ts, schemaVersion 1):
 *   sig = "ts1:" + hex(sha256(utf8(T))).slice(0, 16), T = target with every \s and '│' removed.
 * normalizeCommand is that T, and --expect-command uses the same function.
 */

import { createHash } from 'crypto'

export const TARGET_SIG_PREFIX = 'ts1:'
export const TARGET_SIG_RE = /^ts1:[0-9a-f]{16}$/

/** smon-core targetSig() input: every whitespace character and every '│' removed. */
export function normalizeCommand(s: string): string {
  return s.replace(/[\s│]/g, '')
}

/** smon-core targetSig(): "ts1:" + first 16 hex of sha256(normalizeCommand(target)). */
export function targetSig(target: string): string {
  return TARGET_SIG_PREFIX + createHash('sha256').update(normalizeCommand(target), 'utf8').digest('hex').slice(0, 16)
}

/** expect is contained in command, both normalized (case-sensitive). */
export function commandContains(command: string, expect: string): boolean {
  const e = normalizeCommand(expect)
  return e !== '' && normalizeCommand(command).includes(e)
}

export interface CommandBlock {
  /** Command text, frame borders removed, lines joined with "\n" */
  command: string
  /** true when the top of the frame is off screen: only the tail is visible */
  partial: boolean
}

const TAIL_LINES = 40
const RULE_RE = /^[\s│┃]*[─━]{10,}\s*$/
const DASH_RE = /^\s*[╌┄┈]{10,}\s*$/
const OPTION_RE = /^(?:[❯›>]\s*)?\d+[.)]\s+\S/
const FOCUS_RE = /^[❯›]\s*\S/
/**
 * Frame borders only (│ ┃) and whitespace at both ends. An ASCII '|' belongs to the command (a pipe
 * continued on the next line: "cat a.log\n| grep err") and is kept, as smon's targetSig keeps it.
 */
const clean = (l: string) => l.replace(/^[\s│┃]+/, '').replace(/[\s│┃]+$/, '')

/**
 * The command block of the dialog at the bottom of `pane`, or null when the dialog has no
 * command frame (edit / question / y-n / startup dialogs, or no dialog at all).
 */
export function parseCommandBlock(pane: string): CommandBlock | null {
  let L = pane.split('\n').map((l) => l.replace(/\s+$/, ''))
  while (L.length && (L[L.length - 1] === '' || RULE_RE.test(L[L.length - 1]))) L.pop()
  L = L.slice(-TAIL_LINES)
  // the dialog starts after the last full-width rule
  let r0 = 0
  for (let i = L.length - 1; i >= 0; i--) {
    if (RULE_RE.test(L[i])) { r0 = i + 1; break }
  }
  const R = L.slice(r0)
  // the options start at the first numbered / focused line
  const optStart = R.findIndex((l) => OPTION_RE.test(clean(l)) || FOCUS_RE.test(clean(l)))
  if (optStart < 0) return null
  const head = R.slice(0, optStart)
  const dashes = head.map((l, i) => (DASH_RE.test(l) ? i : -1)).filter((i) => i >= 0)
  if (dashes.length >= 2) {
    const cmd = head.slice(dashes[dashes.length - 2] + 1, dashes[dashes.length - 1]).map(clean)
    while (cmd.length && cmd[0] === '') cmd.shift()
    while (cmd.length && cmd[cmd.length - 1] === '') cmd.pop()
    return cmd.length ? { command: cmd.join('\n'), partial: false } : null
  }
  if (dashes.length === 1) {
    const b = dashes[0]
    let a = b
    while (a > 0 && /^\s*[│┃]/.test(head[a - 1])) a--
    if (a < b) return { command: head.slice(a, b).map(clean).join('\n'), partial: true }
  }
  return null
}

/** Signature of the dialog's command as smon computes it; null when there is no full command. */
export function screenSig(pane: string | null): { sig: string | null; block: CommandBlock | null } {
  const block = pane == null ? null : parseCommandBlock(pane)
  return { sig: block && !block.partial ? targetSig(block.command) : null, block }
}
