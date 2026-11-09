/**
 * promptContext — tell a NEW prompt from the SAME prompt still on screen.
 *
 * Layer C (approval effectiveness) keys on the session + affordance
 * (`bash:execute:<command>`). A manager that legitimately runs the same command
 * again (`imessenger approve smon-mgr-sbot 1`, a new prompt each time) produced
 * the same affordance, so the second prompt inherited the first one's retry
 * state and was escalated as `approval-ineffective` (2026-10-10 16:30:20,
 * smon-mgr: idle → working → waiting, then "ineffective" on the first look).
 *
 * The transcript ABOVE the dialog separates the two cases:
 *   - approval had no effect → nothing ran, the history above the dialog is
 *     byte-identical (a waiting prompt shows no spinner / timer);
 *   - a new prompt after the previous one was answered → the previous tool call
 *     now shows its result and newer lines follow, so the history changed.
 * Pure; no I/O.
 */
import { createHash } from 'crypto'

/** Claude Code draws a full-width ─ rule right above a permission dialog. */
const DIALOG_RULE = /^\s*─{10,}\s*$/
const CONTEXT_LINES = 40
const FALLBACK_DIALOG_LINES = 15

/** Hash of the transcript lines above the (last) permission dialog. */
export function promptContextFingerprint(screen: string): string {
  const lines = (screen ?? '').split('\n')
  let top = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (DIALOG_RULE.test(lines[i])) { top = i; break }
  }
  if (top < 0) top = Math.max(0, lines.length - FALLBACK_DIALOG_LINES)
  const ctx = lines
    .slice(Math.max(0, top - CONTEXT_LINES), top)
    .map((l) => l.trimEnd())
    .filter((l) => l !== '')
    .join('\n')
  return createHash('sha1').update(ctx).digest('hex')
}
