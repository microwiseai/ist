/**
 * @ist/messenger-status - Local screen check
 *
 * Detects an open Claude Code dialog (permission / selection / y-n) by looking
 * at the live bottom of the target tmux pane. Used as a fallback when the
 * detection server has no answer, and as a second guard when it says
 * idle/active. Typing into an open dialog is dangerous: the trailing Enter
 * confirms the focused option (e.g. "❯ 1. Yes").
 */

import { execFile } from 'child_process'
import { DIALOG_PATTERNS, INPUT_BOX_PATTERNS, BUSY_PATTERNS, BUSY_SPINNER_LINES } from './patterns'
import { readBackend, dropReadBackend, isDaemonUnreachable, BACKEND_CALL_TIMEOUT_MS } from './backend'
import { isEndingStartupMenu } from './menu'
import { logDimDisagree } from './eventlog'

/** How many non-empty bottom lines are inspected */
export const SCREEN_TAIL_LINES = 20

/**
 * Without an input box there is no transcript boundary, so only this many
 * bottom lines are searched (a dialog's question and footer sit at the very
 * bottom; older lines may be transcript that merely quotes dialog text).
 */
export const NO_INPUT_BOX_LINES = 12

export interface DialogDetection {
  dialog: boolean
  /** Which indicator matched (for diagnostics) */
  reason?: 'esc-footer' | 'proceed-question' | 'option-list' | 'yn-prompt' | 'startup-dialog'
  /**
   * v0.4.1: the live bottom shows Claude's input box (rule + "❯" line) with
   * no dialog after it. Claude replaces the input box while a dialog is open,
   * so this is positive evidence that no dialog is open (idle or working).
   */
  inputBox: boolean
  /**
   * v0.5.0-beta.2 (detectDialogScreen only): set when the dim-dropped and the
   * dim-kept text gave different verdicts (dialog or reason). Absent otherwise.
   */
  dimDisagree?: true
}

/**
 * Detect an open dialog in captured pane text.
 *
 * Only the live bottom is considered, and any indicator that is followed by
 * an idle input box (rule + "❯" line) is ignored — that text is old
 * transcript, not an open dialog.
 */
export function detectDialog(paneText: string): DialogDetection {
  const tail = screenTail(paneText)
  const { open: inputBoxIdx, close: closeIdx } = findInputBox(tail)
  const hasBox = inputBoxIdx >= 0
  // v0.5.0-beta.5: the input box runs from its opening rule to its closing
  // rule; lines in between are typed text (wrapped / multi-line), not dialog.
  // With a closing rule: only the lines after it (the footer). Without one in
  // the tail: everything after the "❯" prompt line, as before. No input box:
  // only the very bottom.
  const candidates = !hasBox
    ? tail.slice(-NO_INPUT_BOX_LINES)
    : closeIdx >= 0
      ? tail.slice(closeIdx + 1)
      : tail.slice(inputBoxIdx + 2)

  // v0.5.0: an open dialog that is a start-up confirmation whose focused
  // default ends the session (unnumbered menu, decline/exit focused,
  // confirm/cancel footer) is reported as 'startup-dialog' instead.
  const found = (reason: NonNullable<DialogDetection['reason']>): DialogDetection => ({
    dialog: true,
    reason: isEndingStartupMenu(candidates) ? 'startup-dialog' : reason,
    inputBox: false,
  })

  if (candidates.some((l) => DIALOG_PATTERNS.escFooter.test(l))) return found('esc-footer')
  if (candidates.some((l) => DIALOG_PATTERNS.proceedQuestion.test(l))) return found('proceed-question')
  const selIdx = candidates.findIndex((l) => DIALOG_PATTERNS.selectedOption.test(l))
  if (selIdx >= 0) {
    const others = candidates.filter(
      (l, i) => i !== selIdx && DIALOG_PATTERNS.numberedOption.test(l)
    )
    if (others.length > 0) return found('option-list')
  }
  if (candidates.length > 0 && DIALOG_PATTERNS.ynPrompt.test(candidates[candidates.length - 1])) {
    return found('yn-prompt')
  }
  return { dialog: false, inputBox: hasBox }
}

/** Non-empty bottom lines (trailing whitespace trimmed), at most SCREEN_TAIL_LINES */
function screenTail(paneText: string): string[] {
  const lines = paneText.split('\n').map((l) => l.replace(/\s+$/, ''))
  return lines.filter((l) => l !== '').slice(-SCREEN_TAIL_LINES)
}

/**
 * The last idle input box in the tail: `open` = its opening rule (a rule line
 * directly followed by a prompt line "❯"/">"), `close` = the next rule after
 * the prompt line. -1 when absent. Text above `open` is transcript.
 */
function findInputBox(tail: string[]): { open: number; close: number } {
  let open = -1
  for (let i = 0; i < tail.length - 1; i++) {
    if (INPUT_BOX_PATTERNS.rule.test(tail[i]) && INPUT_BOX_PATTERNS.promptLine.test(tail[i + 1])) {
      open = i
    }
  }
  let close = -1
  if (open >= 0) {
    for (let i = open + 2; i < tail.length; i++) {
      if (INPUT_BOX_PATTERNS.rule.test(tail[i])) {
        close = i
        break
      }
    }
  }
  return { open, close }
}

export interface BusyDetection {
  /** The agent is in the middle of a turn */
  busy: boolean
  /** Which signal matched */
  reason?: 'spinner' | 'esc-to-interrupt'
}

/**
 * v0.5.0: is the agent mid-turn? Judged around the input box:
 *  - a spinner line ("✻ Noodling… (7s · …)") among the last
 *    BUSY_SPINNER_LINES non-empty lines above the box, OR
 *  - "esc to interrupt" in the footer below the box.
 * Without an input box (dialog open, or the box scrolled out of the tail)
 * only the footer signal is used, on the last 3 non-empty lines.
 * Callers that wait for the end of a turn should still require ≥ 2 idle polls.
 */
export function detectBusy(paneText: string): BusyDetection {
  const tail = screenTail(paneText)
  const { open, close } = findInputBox(tail)
  const footer = open < 0 ? tail.slice(-3) : close >= 0 ? tail.slice(close + 1) : []
  if (footer.some((l) => BUSY_PATTERNS.escToInterrupt.test(l))) return { busy: true, reason: 'esc-to-interrupt' }
  if (open >= 0) {
    const above = tail.slice(Math.max(0, open - BUSY_SPINNER_LINES), open)
    if (above.some((l) => BUSY_PATTERNS.spinner.test(l))) return { busy: true, reason: 'spinner' }
  }
  return { busy: false }
}

/**
 * Turn a `capture-pane -e` capture into plain text, DROPPING dim (SGR 2) text.
 *
 * Claude Code draws prompt suggestions ("ghost text") dim inside the empty
 * input box; a plain capture shows them as if typed. All other escape
 * sequences are removed, keeping their text.
 */
export function stripDim(raw: string): string {
  return plainText(raw, true)
}

/**
 * v0.5.0-beta.2: turn a `capture-pane -e` capture into plain text, KEEPING dim
 * text (only escape sequences are removed). Same parser as stripDim.
 */
export function stripAnsi(raw: string): string {
  return plainText(raw, false)
}

function plainText(raw: string, dropDim: boolean): string {
  let out = ''
  let dim = false
  let i = 0
  while (i < raw.length) {
    const ch = raw[i]
    if (ch === '\x1b') {
      const csi = /^\x1b\[([0-9;:?]*)([A-Za-z@`~])/.exec(raw.slice(i, i + 64))
      if (csi) {
        if (csi[2] === 'm') {
          const ps = csi[1] === '' ? ['0'] : csi[1].split(';')
          for (let k = 0; k < ps.length; k++) {
            const p = ps[k]
            if (p === '38' || p === '48' || p === '58') {
              // extended colour: 38;5;n or 38;2;r;g;b — skip its arguments
              k += ps[k + 1] === '5' ? 2 : ps[k + 1] === '2' ? 4 : 0
            } else if (p === '0' || p === '' || p === '22') dim = false
            else if (p === '2') dim = true
          }
        }
        i += csi[0].length
        continue
      }
      const osc = /^\x1b\][^\x07\x1b]*(\x07|\x1b\\)/.exec(raw.slice(i, i + 512))
      if (osc) {
        i += osc[0].length
        continue
      }
      i++
      continue
    }
    if (ch === '\n' || !dim || !dropDim) out += ch
    i++
  }
  return out
}

/**
 * Capture the visible pane of a tmux session (exact-match target) as plain
 * text without dim ghost text: capturePaneRaw + stripDim.
 */
export function capturePaneText(tmuxSession: string, timeoutMs = 2000): Promise<string> {
  return capturePaneRaw(tmuxSession, timeoutMs).then(stripDim)
}

/**
 * v0.5.0-beta.2: capture the visible pane with ANSI kept (`capture-pane -e`),
 * for detectDialogScreen.
 *
 * v0.5.0: on win32 the ConPTY backend's ANSI capture is used (supervisor
 * ≥0.5: same shape as `capture-pane -e` — literal spaces, one line per row).
 * Read-only: never boots a supervisor (M10); a missing session / unreachable
 * supervisor rejects. Linux keeps the direct tmux call unchanged.
 */
export function capturePaneRaw(tmuxSession: string, timeoutMs = BACKEND_CALL_TIMEOUT_MS): Promise<string> {
  if (process.platform === 'win32') {
    return readBackend().then((b) =>
      b.capture({ session: tmuxSession }, { ansi: true, throwOnError: true, timeoutMs }).then(
        (r) => r.ansi ?? r.content,
        (err) => {
          if (isDaemonUnreachable(err)) dropReadBackend(b)
          throw err
        }
      )
    )
  }
  return new Promise((resolve, reject) => {
    execFile(
      'tmux',
      ['capture-pane', '-p', '-e', '-t', `=${tmuxSession}:`],
      { timeout: timeoutMs },
      (err, stdout) => (err ? reject(err) : resolve(stdout))
    )
  })
}

export interface ScreenCheckOptions {
  /** Session name recorded in the disagreement log */
  session?: string
}

/**
 * v0.5.0-beta.2: detect an open dialog in a raw (`-e`) capture, judged twice:
 * on the dim-dropped text (stripDim) and on the dim-kept text (stripAnsi).
 * Either one says dialog → dialog (fail closed). Reason: from the side that
 * found the dialog; both → the stripDim side. When both agree (same dialog
 * and reason) the result is exactly the stripDim verdict. Otherwise one line
 * is logged (eventlog.ts) and `dimDisagree: true` is set.
 *
 * Plain text (no escapes) gives the same verdict as detectDialog.
 */
export function detectDialogScreen(raw: string, options: ScreenCheckOptions = {}): DialogDetection {
  const stripped = detectDialog(stripDim(raw))
  const kept = detectDialog(stripAnsi(raw))
  if (stripped.dialog === kept.dialog && stripped.reason === kept.reason) return stripped
  logDimDisagree(
    options.session,
    { dialog: stripped.dialog, reason: stripped.reason ?? null },
    { dialog: kept.dialog, reason: kept.reason ?? null }
  )
  return { ...(stripped.dialog ? stripped : kept), dimDisagree: true }
}
