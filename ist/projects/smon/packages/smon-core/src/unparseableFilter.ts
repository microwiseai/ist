/**
 * unparseableFilter — false-positive gate for server-'waiting' screens (pure, no I/O).
 *
 * 2026-09-30: 182 "Unparseable/unknown permission prompt" escalations, 0 real
 * permission dialogs. The detection server reported 'waiting' for screens that
 * were plainly working (spinner, `esc to interrupt`, tool output) or lagged
 * behind an approval that had already happened (stale waiting).
 *
 * Rule 1 (primary) — INPUT BOX VISIBLE ⇒ NOT WAITING ON A PROMPT.
 *   When Claude Code shows a permission dialog or a select-question it REPLACES
 *   the normal input box (rule / `❯ …` / rule / mode footer) with the dialog. So
 *   a normal input box at the bottom of a fresh capture means there is no
 *   pending dialog → suppress (no approver call, no escalation). Text the user
 *   typed into the box ("❯ 1", multi-line drafts) does not change that.
 *   180/182 of today's escalation screens show the box; the other 2 are the box
 *   with a multi-line draft whose `❯` line scrolled out of the log snippet.
 *
 * Rule 2 (secondary) — an unparseable result on a screen WITHOUT the box:
 *   - permission-dialog traces near the bottom ('Esc to cancel', numbered
 *     options `❯ 1.` / `  2.`, 'Do you want') → re-check a fresh capture after
 *     UNPARSEABLE_RECHECK_MS; escalate only if the box still is not visible.
 *   - neither box nor traces (ambiguous) → escalate (conservative default).
 *
 * Exceptions to rule 1 (never suppressed even with the box visible):
 *   - 'tty': a tool blocked on a tty prompt inside its output.
 *   - 'question': a text question answered IN the input box — noise.ts
 *     classifyWaitingScreen() says 'prompt' (e.g. "Which approach…?" + numbered
 *     options above the box, hasOptionBlock). Today's 189 FP screens are all
 *     'active'/'unknown' there, so this does not re-open them.
 *   - a "box" whose content is an unnumbered option list ("❯ Yes" / "No") is a
 *     dialog, not the input box (→ 'trace').
 */

import { hasTtyPrompt, classifyWaitingScreen } from './noise.js'

/** Long horizontal rule of the input box (Claude draws ~full pane width). */
const BOX_RULE = /^\s*[─━]{8,}/
/**
 * Mode footer under the input box: "⏵⏵ accept edits on (shift+tab to cycle)",
 * "? for shortcuts", "⏸ plan mode on", "bypass permissions on", "← for agents".
 */
const BOX_FOOTER = /⏵⏵|⏸|\? for shortcuts|shift\+tab to cycle|bypass permissions|plan mode|auto-accept|for agents|esc to interrupt|ctrl\+t to/i
/** A numbered option under a cursor — dialog, not input ("❯ 1. Yes"; "❯ 1" typed text is input). */
const NUMBERED_OPTION = /^\s*❯\s*\d+[.)]\s+\S/
const INPUT_LINE = /^\s*❯(?:\s|$)/
/** Max length of one unnumbered option ("Yes", "No", "Allow once"). */
const SHORT_OPTION_MAX = 40
const isShortOption = (l: string): boolean => {
  const t = l.trim().replace(/^❯\s*/, '')
  return t.length > 0 && t.length <= SHORT_OPTION_MAX && !BOX_RULE.test(l) && !/[.,;:!?…]$/.test(t)
}
/**
 * Unnumbered option list under a cursor: "❯ Yes" followed by at least one more
 * short option line ("No"). Claude's input box never shows that shape unless the
 * user typed a two-line draft of single words — then escalating is the safe side.
 */
function isUnnumberedOptionList(inner: string[]): boolean {
  return inner.length >= 2 && /^\s*❯\s+\S/.test(inner[0]) && inner.every(isShortOption)
}
/** Line-wise form of the same trace for hasPermissionTrace (window of lines). */
function hasUnnumberedOptionTrace(lines: string[]): boolean {
  for (let i = 0; i + 1 < lines.length; i++) {
    if (/^\s*❯\s+\S/.test(lines[i]) && isShortOption(lines[i]) && isShortOption(lines[i + 1])) return true
  }
  return false
}

/**
 * Bottom window for the box's BOTTOM rule, in non-empty lines: footer (1–2
 * lines, sometimes a wrapped status/notification line) + the rule itself.
 * Today's screens: rule is always the 2nd-last non-empty line.
 */
export const BOX_BOTTOM_WINDOW = 6
/** Max input-box height searched upward for the TOP rule (multi-line drafts). */
export const BOX_MAX_HEIGHT = 40
/**
 * Bottom window (non-empty lines) searched for permission-dialog traces.
 * Claude's permission dialog is ~6–15 lines tall (title, command, reason,
 * "Do you want…", 2–3 options, "Esc to cancel · Tab to amend"); 15 covers it
 * without reaching tool output far above.
 */
export const TRACE_WINDOW = 15
/** Re-check delay for a trace-bearing unparseable screen (spec: 3–5s). */
export const UNPARSEABLE_RECHECK_MS = 4000
/** Continuous-suppression duration after which the manager gets one summary. */
export const SUPPRESSION_SUMMARY_MS = 10 * 60_000

// Case-insensitive: dialog footers vary ("Esc to cancel" / "esc to cancel").
const PERMISSION_TRACES: RegExp[] = [
  /esc to cancel/i,
  /^\s*❯\s*\d+[.)]\s+\S/m, // "❯ 1. Yes"
  /^\s{1,}\d+[.)]\s+(?:Yes|No)\b/im, // "   2. No" / "  2. Yes, and don't ask again"
  /do you want/i,
  /tab to amend/i,
  /enter to (?:select|confirm)/i,
]

function nonEmptyLines(screen: string): string[] {
  return screen.split('\n').filter((l) => l.trim())
}

/**
 * Rule 1: is Claude Code's normal input box visible at the bottom? Pure.
 * Shape: rule / `❯ …` (not a numbered option) / [draft lines] / rule / [footer].
 * The bottom rule must be within the last BOX_BOTTOM_WINDOW lines and be
 * followed only by footer lines. If the top rule is out of the capture (draft
 * taller than the pane) the box still counts when a mode footer is present.
 */
export function hasInputBox(screen: string): boolean {
  if (!screen) return false
  const lines = nonEmptyLines(screen)
  const start = Math.max(0, lines.length - BOX_BOTTOM_WINDOW)
  for (let b = lines.length - 1; b >= start; b--) {
    if (!BOX_RULE.test(lines[b])) continue
    const below = lines.slice(b + 1)
    // Footer: a known mode line, or (transient notice such as "paste again to
    // expand") a short tail with no dialog trace. Dialogs never END with a rule.
    const footerOk =
      below.length === 0 ||
      below.some((l) => BOX_FOOTER.test(l)) ||
      (below.length <= 3 && !below.some((l) => PERMISSION_TRACES.some((re) => re.test(l))))
    if (!footerOk) return false
    // Walk up to the top rule.
    let t = b - 1
    const stop = Math.max(0, b - BOX_MAX_HEIGHT)
    while (t >= stop && !BOX_RULE.test(lines[t])) t--
    if (t < stop || t < 0) {
      // Top rule not in the capture: a tall draft. Only trust it with a footer.
      return below.length > 0 && !lines.slice(stop, b).some((l) => PERMISSION_TRACES.some((re) => re.test(l)))
    }
    const first = lines[t + 1]
    if (t + 1 >= b) return false // two adjacent rules, no input line
    if (isUnnumberedOptionList(lines.slice(t + 1, b))) return false // "❯ Yes / No" dialog
    return INPUT_LINE.test(first) && !NUMBERED_OPTION.test(first)
  }
  return false
}

/** Rule 2: permission-dialog traces in the bottom TRACE_WINDOW lines. Pure. */
export function hasPermissionTrace(screen: string): boolean {
  if (!screen) return false
  const lines = nonEmptyLines(screen).slice(-TRACE_WINDOW)
  return PERMISSION_TRACES.some((re) => re.test(lines.join('\n'))) || hasUnnumberedOptionTrace(lines)
}

export type GateVerdict = 'input-box' | 'tty' | 'question' | 'trace' | 'ambiguous'

/**
 * Combined verdict for a fresh capture. 'input-box' ⇒ suppress. Pure.
 * Exceptions to rule 1 (box visible but NOT suppressed):
 *   'tty'      — a tool blocked on a tty prompt (git Username, sudo password,
 *                ssh passphrase …) runs INSIDE Claude's tool output.
 *   'question' — a text question answered in the input box: classifyWaitingScreen
 *                says 'prompt' (question header + numbered options above the box).
 */
export function gateVerdict(screen: string): GateVerdict {
  if (hasTtyPrompt(screen)) return 'tty'
  if (hasInputBox(screen)) return classifyWaitingScreen(screen) === 'prompt' ? 'question' : 'input-box'
  if (hasPermissionTrace(screen)) return 'trace'
  return 'ambiguous'
}

/* ── Suppression bookkeeping + 10-minute summary (pure) ── */

export interface SuppressionState {
  count: number
  since: number | null
  summarized: boolean
}

export const emptySuppression = (): SuppressionState => ({ count: 0, since: null, summarized: false })

/**
 * Record one suppression. Returns the new state and whether the one-time
 * summary must be sent now (suppression continuous for ≥ summaryMs with no
 * reset in between). Pure.
 */
export function recordSuppression(
  s: SuppressionState,
  now: number,
  summaryMs: number = SUPPRESSION_SUMMARY_MS
): { state: SuppressionState; summarize: boolean } {
  const since = s.since ?? now
  const count = s.count + 1
  const summarize = !s.summarized && now - since >= summaryMs
  return { state: { count, since, summarized: s.summarized || summarize }, summarize }
}

export function suppressionSummaryMessage(s: SuppressionState, now: number): string {
  const mins = s.since === null ? 0 : Math.round((now - s.since) / 60_000)
  return `unparseable/waiting 판정 ${s.count}건 억제 중 (${mins}분 연속, 화면에 일반 입력창) — 확인 권장`
}
