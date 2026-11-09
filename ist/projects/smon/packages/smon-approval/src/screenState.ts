/**
 * screenState - Terminal screen affordance guards (Layer A')
 *
 * These guards exist to break the feedback loop where smon fires an approval
 * key that never meets a real selection menu, gets queued as input text in the
 * prompt box, and then *itself* creates the confusing screen that the detector
 * later misreads as "waiting" — amplifying a single false signal into a runaway.
 *
 * Rule: only fire an approval key when the prompt box actually shows a real
 * selection menu AND there is no queued/typed text sitting in the input line.
 */

/**
 * Patterns that indicate a REAL, actionable selection menu is on screen.
 */
const VISIBLE_MENU_PATTERNS: RegExp[] = [
  /❯\s*\d*\.?\s*Yes/i, // "❯ 1. Yes" or "❯ Yes"
  /^\s*❯?\s*\d+\.\s+(Yes|No)\b/im, // numbered menu "  1. Yes" / "❯ 2. No"
  /Do you want to (?:proceed|run|make|create|edit|update|allow|continue)/i,
  /\(y\/n\)|\[y\/N\]|\[Y\/n\]|\byes\/no\b/i,
  /Allow once|Always allow|Don'?t allow/i,
  /Esc to cancel/i,
]

/**
 * Patterns that indicate the prompt box is occupied by queued/typed input
 * rather than an actionable menu. If any of these match, firing a key would
 * just append to the input buffer (the exact feedback loop we must avoid).
 */
const QUEUED_INPUT_PATTERNS: RegExp[] = [
  /Press up to edit queued messages/i,
  /❯\s*Press up/i,
  /\b\d+\s+queued\s+messages?\b/i,
  /\bmessage\s+queued\b/i,
]

function getLastLines(output: string, count: number): string {
  return output.split('\n').slice(-count).join('\n')
}

/**
 * Does the screen show a real, actionable selection menu?
 */
export function hasVisibleMenu(screen: string): boolean {
  const tail = getLastLines(screen, 20)
  return VISIBLE_MENU_PATTERNS.some((p) => p.test(tail))
}

/**
 * Is the prompt box occupied by queued/typed input text?
 */
export function hasQueuedInput(screen: string): boolean {
  const tail = getLastLines(screen, 20)
  return QUEUED_INPUT_PATTERNS.some((p) => p.test(tail))
}

/** Lines that make a screen look like it is waiting on a permission menu. */
const PROMPT_SIGNAL_LINE = /Do you want to (?:proceed|run|make|create|edit|update|allow|continue)|^\s*❯\s*\d+\.\s|Esc to cancel/i

/** Indentation (leading spaces) of a line. */
function indentOf(line: string): number {
  return /^ */.exec(line)?.[0].length ?? 0
}

/**
 * Is this line part of a tool-OUTPUT block? Claude-style transcripts show a
 * tool's output under `⎿` (`  ⎿  …` then continuation lines indented ≥ 4).
 * Walk up through indented lines; reaching a `⎿` marker first → tool output.
 * Reaching a line indented < 2 (a header `● …`, the dialog's ` Bash command`,
 * a rule) → not tool output. Generic: screens without `⎿` are never affected.
 */
function inToolOutput(lines: string[], idx: number): boolean {
  for (let i = idx; i >= 0; i--) {
    const l = lines[i]
    if (/^\s{0,4}⎿/.test(l)) return true
    if (!l.trim()) continue
    if (i !== idx && indentOf(l) < 2) return false
    if (i === idx && indentOf(l) < 4) return false
  }
  return false
}

/**
 * Prompt text that only appears INSIDE tool output — e.g. a manager's esc.sh
 * printing a worker's "Do you want to proceed? ❯ 1. Yes" — is not this
 * session's own prompt (live 2026-10-09 smon-mgr 10:28:17 / 10:28:46: escalated
 * as an unparseable prompt; a key would have typed '1' into the input box).
 * True when the screen has prompt-signal lines and EVERY one is in a `⎿` block.
 */
export function promptOnlyInToolOutput(screen: string): boolean {
  const lines = screen.replace(/\r/g, '').split('\n')
  const signals = lines.map((l, i) => (PROMPT_SIGNAL_LINE.test(l) ? i : -1)).filter((i) => i >= 0)
  if (!signals.length) return false
  return signals.every((i) => inToolOutput(lines, i))
}

/**
 * The bottom of the screen shows the session's EMPTY input box (`❯` alone on
 * a line, nothing typed) with no dialog footer after it. A permission dialog
 * replaces the input box, so this screen is not waiting on a permission prompt
 * — whatever prompt text / table borders appear above (tool output, a results
 * table: smon-mgr 2026-10-09 11:22–11:28). Screens without such an input line
 * (other CLIs) are unaffected.
 */
export function idleInputBoxAtBottom(screen: string): boolean {
  const lines = screen.replace(/\r/g, '').split('\n').filter((l) => l.trim()).slice(-8)
  const at = lines.map((l) => /^\s*❯\s*$/.test(l)).lastIndexOf(true)
  if (at < 0) return false
  return !lines.slice(at + 1).some((l) => /Esc to cancel|Do you want to|^\s*❯\s*\d+\./i.test(l))
}

export interface FireGate {
  ok: boolean
  reason: string
}

/**
 * Decide whether it is safe to fire an approval key for this screen.
 *
 * Safe ONLY when a visible menu is present AND there is no queued input text.
 */
export function canFireApproval(screen: string): FireGate {
  if (hasQueuedInput(screen)) {
    return { ok: false, reason: 'queued-input-present' }
  }
  if (!hasVisibleMenu(screen)) {
    return { ok: false, reason: 'no-visible-menu' }
  }
  return { ok: true, reason: 'visible-menu' }
}
