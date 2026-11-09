/**
 * promptSelection — choose the semantically correct approval option (P1).
 *
 * Claude Code permission prompts are multi-option numbered menus. Instead of
 * blindly pressing '1', we parse the option structure and pick the option whose
 * semantics === 'approve' (approve-once). Policy (owner-locked):
 *   - approve-and-remember is NEVER auto-selected (a human chooses to remember)
 *   - multi-select prompts are always escalated (never blind-toggled)
 *   - parser failure escalates (fail-safe; no blind '1' — owner 2026-10-19, key migration)
 *
 * This module only DECIDES which key to press; the safety line (performApproval,
 * circuit breaker, Layer A'/B/C) is untouched and still gates the actual firing.
 */

import { parseClaudePromptOptions } from '@ist/sbot'

export type ApprovalSelection =
  | { action: 'fire'; index: number; label: string; note: string }
  | { action: 'escalate'; note: string }

/**
 * Resolve which approval option to fire for a given screen.
 *
 * - multi-select        → escalate (manual selection)
 * - approve option found → fire that option's index
 * - no approve option    → escalate (nothing safe to press)
 * - no parseable menu    → escalate (was: blind option '1'; the screen's real
 *                          choices must be seen before a key is chosen)
 */
export function resolveApprovalOption(screen: string): ApprovalSelection {
  const structure = parseClaudePromptOptions(screen)

  // No structured menu detected → nothing to verify a key against → human.
  if (!structure) {
    return { action: 'escalate', note: 'menu options could not be parsed — no key pressed (no blind option 1)' }
  }

  // Multi-select prompts are never blind-toggled.
  if (structure.kind === 'multi-select') {
    return { action: 'escalate', note: 'multi-select prompt requires manual selection' }
  }

  // Pick the first plain-approve option (approve-once). Never approve-and-remember.
  const approve = structure.options.find((o) => o.semantics === 'approve')
  if (approve) {
    return { action: 'fire', index: approve.index, label: approve.label, note: `approve option ${approve.index}` }
  }

  // A structured menu with no plain-approve option (only remember/deny/amend):
  // there is nothing safe to auto-press → escalate.
  return { action: 'escalate', note: 'no plain-approve option present' }
}

/**
 * The bot answered `select N` but no structured responder is wired (the
 * watch daemon): may option N be fired through the ordinary approval-key path?
 * Only when N is a plain one-time approve on a single-select menu. Remember
 * ("don't ask again"), reject, amend, unknown, or no parseable menu → escalate
 * with the reason (live bug 2026-10-09: 28 escalations "select response but no
 * responder configured" for plain 1/2/3 menus).
 */
export function resolveBotSelect(screen: string, index: number): ApprovalSelection {
  const structure = parseClaudePromptOptions(screen)
  if (!structure) return { action: 'escalate', note: `bot chose option ${index} but the menu could not be parsed` }
  if (structure.kind === 'multi-select') return { action: 'escalate', note: 'multi-select prompt requires manual selection' }
  const opt = structure.options.find((o) => o.index === index)
  if (!opt) return { action: 'escalate', note: `bot chose option ${index}, which is not on the menu` }
  if (opt.semantics === 'approve') return { action: 'fire', index, label: opt.label, note: `bot select ${index} = approve once` }
  const why = opt.semantics === 'approve-and-remember'
    ? "a remember / don't-ask-again option (never auto-selected)"
    : `a '${opt.semantics}' option`
  return { action: 'escalate', note: `bot chose option ${index} — ${why}: "${opt.label}"` }
}
