/**
 * @ist/messenger-status - Detection patterns
 *
 * Regex patterns for detecting Claude Code UI states.
 */

/** Permission prompt indicators */
export const PERMISSION_PATTERNS = {
  // Permission dialog with ❯ selector
  dialogSelector: /❯/,
  dialogText: /Do you want to|Yes|allow all edits/,

  // y/n confirmation
  ynPrompt: /\(y\/n\)/i,
  yesNoPrompt: /\(yes\/no\)/i,
}

/** Question prompt indicators */
export const QUESTION_PATTERNS = {
  wouldYouLike: /Would you like/,
  which: /Which/,
  howWouldYou: /How would you/,
}

/** Thinking/Working indicators (Claude is processing) */
export const THINKING_PATTERNS = {
  // Thinking indicators: ∴ Thinking…, ✽ Working…, * 실행 중…
  // Must be at start of line
  thinkingLine: /^[✽✶✢∴✻·*]\s+\S+.*…/m,

  // Tool running: ⎿  Running…
  toolRunning: /^\s*⎿\s+\S+.*…/m,

  // Tool usage: ● Edit, ● Read
  toolUsage: /^●\s+[A-Z][a-z]+/m,
}

/** Ready state indicators */
export const READY_PATTERNS = {
  // Input prompt
  inputPrompt: />\s/,

  // Status bar
  statusBar: /\? for shortcuts/,
}

/** Lines to exclude when checking output */
export const EXCLUDE_PATTERNS = {
  statusBarLine: /^─+/,
  shortcutsHint: /^\? for/,
  boxBorder: /^[╭╰│]/,
}

/**
 * Open selection/permission dialog indicators (Claude Code 2.1.x).
 *
 * While a dialog is open, Claude replaces the input box with the dialog, so
 * these are matched only against the live bottom of the pane (see screen.ts).
 */
export const DIALOG_PATTERNS = {
  // Footer of permission / AskUserQuestion dialogs: "Esc to cancel · Tab to amend",
  // "Enter to select · ↑/↓ to navigate · Esc to cancel". v0.4.1: the whole line
  // must be short "·"-separated key hints — prose quoting the phrase is ignored.
  escFooter: /^\s*(?:[^·]{1,40}·\s*)*Esc to cancel(?:\s*·[^·]{1,40})*\s*$/,
  // Permission question line
  proceedQuestion: /Do you want to (proceed|make this edit|create|allow|run)/,
  // Numbered option list with the cursor on an option: "❯ 1. Yes".
  // v0.5.0 (M6): Windows claude draws the cursor as ">" (also "›"). ">" is
  // accepted ONLY in front of an option number — a bare "^>" is the
  // transcript echo of a user prompt ("> Use the Bash tool…").
  selectedOption: /^\s*[❯›>]\s*\d+[.)]\s+\S/,
  // Plain numbered option ("  2. No") — used together with selectedOption
  numberedOption: /^\s*\d+[.)]\s+\S/,
  // y/n confirmation
  ynPrompt: /\((y\/n|yes\/no)\)\s*$/i,
}

/**
 * Idle input box: "───" rule line followed by a "❯ ..." line.
 * v0.5.0 (M6): Windows claude draws the prompt as ">" (+ NBSP before ghost
 * text; JS \s includes U+00A0). promptLine is only ever tested on the line
 * DIRECTLY below a rule — never on its own (a bare "^>" line is transcript).
 */
export const INPUT_BOX_PATTERNS = {
  rule: /^\s*─{10,}\s*$/,
  promptLine: /^\s*[❯>](\s|$)/,
}

/**
 * v0.5.0 busy (mid-turn) signals. busy = a spinner line among the last
 * BUSY_SPINNER_LINES non-empty lines above the input box, OR "esc to
 * interrupt" in the footer below the box. (11/04 Windows measurement: during
 * a long turn tips / queued messages are drawn under the spinner, so a
 * "spinner is the last line above the box" rule is false the whole turn.)
 */
export const BUSY_PATTERNS = {
  // "✻ Noodling… (7s · ↓ 473 tokens)", "· Leavening…", "* 실행 중…" — the
  // finished line ("✻ Worked for 5s") has no "…"
  spinner: /^\s*[·✢✳✶✻✽∴*]\s+\S.*…/,
  escToInterrupt: /esc to interrupt/i,
}

/** Non-empty lines above the input box searched for a spinner */
export const BUSY_SPINNER_LINES = 6
