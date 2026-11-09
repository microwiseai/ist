/**
 * Is a question / permission prompt on screen right now? Used to keep inbox
 * auto-delivery (paste + Enter) from typing into — and thereby ANSWERING — a
 * permission dialog or selection menu.
 *
 * PROMPT_SIGNALS / PROMPT_TAIL_LINES intentionally mirror feat/noise-fix's
 * noise.ts `hasPromptSignal` (not merged yet). When noise-fix lands, replace
 * this list with an import of that one (single source of truth).
 */

const PROMPT_SIGNALS: RegExp[] = [
  // Numbered option menu with a cursor (Claude ❯, codex ›, others > ▸)
  /^\s*[❯›▸>]\s*\d+[.)]\s+\S/m,
  // Claude / generic confirmations
  /\bDo you want to\b/i,
  /\bWould you like to\b/i,
  /\bDo you trust\b/i,
  // Claude prompt footers
  /Esc to cancel/,
  /Enter to (?:select|confirm)/,
  // Copilot / generic allow boxes
  /\bAllow once\b|\bAlways allow\b|\bDon'?t allow\b/i,
  /\bAllow\b[^\n?]{0,40}\?/,
  // agy
  /Run this command\?/i,
  /Requesting permission for:/i,
  // codex
  /Press enter to confirm/i,
  /\bconfirm with .+ enter\b/i,
  /\byes \(y\)/i,
  // y/n style
  /\(y\/n\)|\[y\/n\]|\[Y\]es|\byes\/no\b/i,
]

/** Lines from the bottom of the pane in which a live prompt must appear. */
const PROMPT_TAIL_LINES = 25

const RULE = /^\s*[─━]{10,}\s*$/

function nonBlankLines(screen: string): string[] {
  return screen.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim().length > 0)
}

/**
 * Claude's normal input box is visible at the bottom: a full-width rule, a
 * column-0 `❯` line that is NOT a numbered menu option, and another rule right
 * below. Claude hides this box while a permission dialog / AskUserQuestion menu
 * is up, so its presence means pasted text lands in the chat input, not in a
 * dialog. (Question-like words in the transcript above must not block delivery.)
 */
export function hasIdleInputBox(screen: string): boolean {
  const lines = nonBlankLines(screen ?? '').slice(-10)
  for (let i = 1; i < lines.length - 1; i++) {
    const l = lines[i]
    if (!/^❯(?:[\s ]|$)/.test(l)) continue
    if (/^❯[\s ]*\d+[.)]\s/.test(l)) continue // menu cursor, not the input box
    if (!RULE.test(lines[i - 1])) continue
    // Closing rule within the next 3 lines (multi-line input wraps).
    for (let j = i + 1; j <= Math.min(i + 3, lines.length - 1); j++) {
      if (RULE.test(lines[j])) return true
    }
  }
  return false
}

/** A confirmed approval / question affordance near the bottom of the screen. */
export function hasPromptSignal(screen: string): boolean {
  if (!screen) return false
  const tail = screen.split('\n').slice(-PROMPT_TAIL_LINES).join('\n')
  return PROMPT_SIGNALS.some((re) => re.test(tail))
}

/**
 * Default "is a prompt showing?" detector for the inbox guard: a prompt signal
 * near the bottom AND no idle Claude input box (which proves no dialog is up).
 */
export function isPromptScreen(screen: string): boolean {
  if (hasIdleInputBox(screen)) return false
  return hasPromptSignal(screen)
}
