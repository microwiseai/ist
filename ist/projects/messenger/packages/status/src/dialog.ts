/**
 * @ist/messenger-status - parseDialog (v0.5.1)
 *
 * Structured, READ-ONLY view of the dialog open at the live bottom of a pane,
 * for `imessenger pending` (smon / foreman / managers that otherwise read the
 * pane with raw tmux). Screen only: the detection server is not consulted.
 * Parsing is by structure (rules, dashed command frame, focus marker, option
 * column, key-hint footer); product wording only refines `kind`.
 */

import { detectDialog, type DialogDetection } from './screen'
import { parseMenu, ENDING_OPTION_RE, CONFIRM_FOOTER_RE, type MenuOption } from './menu'
import { dialogFingerprint, locateDialog, stripQueueCounter, type DialogFrame } from './fingerprint'

export type DialogKind = 'command' | 'edit' | 'startup' | 'question' | 'yn' | 'other'

export interface DialogInfo {
  /**
   * command  — a framed command block (permission for a shell command)
   * edit     — a file write / edit permission (heading "Create file" / "Edit file" / "Overwrite file" …);
 *            its framed file content is still returned in `command` (0.5.1: was kind 'command')
   * startup  — unnumbered confirm menu with a decline/exit option (e.g. folder trust)
   * question — any other option menu
   * yn       — "(y/n)" prompt
   * other    — a dialog was detected but not parsed further
   */
  kind: DialogKind
  /** detectDialog reason ('startup-dialog' when Enter would end the session) */
  reason: DialogDetection['reason']
  /** Lines above the command frame, " / "-joined ("Bash command / List files") */
  title: string | null
  /** Command block text (frame borders removed), lines joined with "\n" */
  command: string | null
  /** Other text between the command frame (or dialog top) and the options */
  note: string | null
  /** Question line ("Do you want to proceed?") */
  question: string | null
  options: MenuOption[]
  numbered: boolean
  focused: MenuOption | null
  /** Key-hint footer ("Esc to cancel · Tab to amend") */
  footer: string | null
  /** true when the focused default ends the session if confirmed (reason 'startup-dialog') */
  endsSessionOnEnter: boolean
  /** dialogFingerprint (null for unnumbered menus). The cli's re-check uses the same function since cli 0.9.0. */
  fingerprint: string | null
}

const TAIL_LINES = 40
const HEAD_MAX = 20
const RULE_RE = /^[\s│┃]*[─━]{10,}\s*$/
const DASH_RE = /^\s*[╌┄┈]{10,}\s*$/
const NUM_LINE_RE = /^(?:[❯›>]\s*)?(\d+)[.)]\s+(\S.*)$/
const FOOTER_RE = /·|\b(?:Esc|Enter)\b/

/**
 * Heading of a file write / edit permission dialog ("Create file", "Edit file", "Overwrite file",
 * "Edit notebook"): the whole first line right under the dialog's top rule. Its dashed frame holds
 * file content, not a command. Only these headings make a framed dialog 'edit'; any other frame —
 * or a dialog whose top rule is off screen — stays 'command' (fail closed).
 */
export const FILE_HEADING_RE = /^(?:Create|Edit|Overwrite|Write|Update) (?:file|notebook)$/

/**
 * Removes box borders and padding. v0.5.4: an ASCII "|" stays: it is command text ("| grep err"), and
 * no captured CLI draws a border with it. fingerprint.ts has its own clean, which still removes it.
 */
const clean = (l: string) => l.replace(/^[\s│┃]+/, '').replace(/[\s│┃]+$/, '')

/** Parse the dialog open at the bottom of `paneText`; null when none is open. */
export function parseDialog(paneText: string): DialogInfo | null {
  const det = detectDialog(paneText)
  if (!det.dialog) return null

  let all = paneText.split('\n').map((l) => l.replace(/\s+$/, ''))
  while (all.length && (all[all.length - 1] === '' || RULE_RE.test(all[all.length - 1]))) all.pop()

  // v0.5.3: a numbered menu at the bottom gives the dialog's extent, so a rule inside the
  // command frame or between options (AskUserQuestion "4. Chat about this") does not start it. A
  // rule below the menu means the menu is in the transcript.
  const loc = locateDialog(all)
  const menuAt = loc && !all.slice(loc.options[loc.options.length - 1]).some((l) => RULE_RE.test(l)) ? loc : null
  if (menuAt) {
    const first = menuAt.options[0]
    const last = menuAt.options[menuAt.options.length - 1]
    all = all.filter((l, i) => i <= first || i >= last || !RULE_RE.test(l))
  }

  let L: string[]
  let r0 = 0
  let underRule = false
  let frame: DialogFrame | null = null
  if (menuAt && (menuAt.underRule || menuAt.frame)) {
    L = all
    r0 = menuAt.start
    underRule = menuAt.underRule
    frame = menuAt.frame
  } else {
    // the dialog starts after the last full-width rule
    L = all.slice(-TAIL_LINES)
    for (let i = L.length - 1; i >= 0; i--) {
      if (RULE_RE.test(L[i])) {
        r0 = i + 1
        underRule = true
        break
      }
    }
  }
  const R = L.slice(r0)

  // footer: last non-empty line, if it is a key-hint line
  let footerIdx = -1
  for (let i = R.length - 1; i >= 0; i--) {
    if (R[i].trim() === '') continue
    if (FOOTER_RE.test(R[i]) && !NUM_LINE_RE.test(clean(R[i]))) footerIdx = i
    break
  }
  const footer = footerIdx >= 0 ? clean(R[footerIdx]) : null
  const above = footerIdx >= 0 ? R.slice(0, footerIdx) : R

  let options: MenuOption[] = []
  let optStart = above.length
  const menu = parseMenu(above)
  if (menu) {
    options = menu.options
    optStart = menu.start
  } else {
    above.forEach((l, i) => {
      const m = NUM_LINE_RE.exec(clean(l))
      if (m) {
        if (options.length === 0) optStart = i
        options.push({ n: Number(m[1]), text: m[2], focused: false })
      }
    })
  }

  const head = above.slice(0, optStart)
  // v0.5.3: the heading's queue counter ("Read file    1 of 3") is not part of the title or heading
  const headClean = head.map(clean)
  if (underRule) {
    const h = headClean.findIndex(Boolean)
    if (h >= 0) headClean[h] = stripQueueCounter(headClean[h])
  }
  // the located frame's edges, not its last two dashed lines: the content may hold dashed lines
  const dashes = frame
    ? [frame.top, frame.bottom].filter((i) => i >= 0).map((i) => i - r0)
    : head.map((l, i) => (DASH_RE.test(l) ? i : -1)).filter((i) => i >= 0)
  let title: string | null = null
  let command: string | null = null
  let bodyStart = Math.max(0, optStart - HEAD_MAX)
  if (dashes.length >= 2) {
    const a = dashes[dashes.length - 2]
    const b = dashes[dashes.length - 1]
    const cmd = head.slice(a + 1, b).map(clean)
    while (cmd.length && cmd[0] === '') cmd.shift()
    while (cmd.length && cmd[cmd.length - 1] === '') cmd.pop()
    command = cmd.join('\n')
    title = headClean.slice(0, a).filter(Boolean).join(' / ') || null
    bodyStart = b + 1
  } else if (dashes.length === 1) {
    // long command: the frame top scrolled off — keep the visible "│"-framed tail
    const b = dashes[0]
    let a = b
    while (a > 0 && /^\s*[│┃]/.test(head[a - 1])) a--
    if (a < b) {
      command = head.slice(a, b).map(clean).join('\n')
      bodyStart = b + 1
    }
  }
  const body = head.slice(bodyStart).map(clean).filter(Boolean)
  let qi = -1
  for (let i = body.length - 1; i >= 0; i--) {
    if (/\?(?:\s*\([^)]*\))?\s*$/.test(body[i])) {
      qi = i
      break
    }
  }
  const question = qi >= 0 ? body[qi] : null
  const note = body.filter((_, i) => i !== qi).join('\n') || null

  const numbered = options.some((o) => o.n !== null)
  const focused = options.find((o) => o.focused) ?? null
  const startupShape =
    !numbered &&
    options.length >= 2 &&
    options.some((o) => ENDING_OPTION_RE.test(o.text)) &&
    footer !== null &&
    CONFIRM_FOOTER_RE.test(footer)

  // dialog heading: first non-empty line under the rule ("Bash command", "Create file", ...)
  const heading = underRule ? headClean.find(Boolean) ?? null : null
  const fileDialog = heading !== null && FILE_HEADING_RE.test(heading)

  let kind: DialogKind = 'other'
  if (det.reason === 'startup-dialog' || startupShape) kind = 'startup'
  else if (fileDialog) kind = 'edit'
  else if (command !== null) kind = 'command'
  else if (det.reason === 'yn-prompt') kind = 'yn'
  else if (question && /\b(?:edit|create|write)\b/i.test(question)) kind = 'edit'
  else if (options.length > 0) kind = 'question'

  return {
    kind,
    reason: det.reason,
    title,
    command,
    note,
    question,
    options,
    numbered,
    focused,
    footer,
    endsSessionOnEnter: det.reason === 'startup-dialog',
    fingerprint: dialogFingerprint(paneText),
  }
}
