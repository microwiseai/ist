/**
 * @ist/messenger-status - Dialog fingerprint (v0.5.0)
 *
 * Moved from @ist/messenger-cli dialogRecheck.ts (dialogFingerprint) so the
 * cli re-check and `imessenger pending` use the same value. cli 0.9.0 removed its copy and
 * imports this one.
 *
 * v0.5.3: the dialog is located by its structure:
 *  - the option block is the numbered run around the focused option ("1." up to the last
 *    consecutive number, same column). A numbered line in the transcript or the command is not an
 *    option, and a rule between options (AskUserQuestion) does not split the block;
 *  - the dashed frame is taken as a whole, so a rule inside it does not cut the head and a command
 *    longer than HEAD_MAX is hashed in full;
 *  - the queue counter right-aligned on the heading ("Read file    1 of 3") is left out: it appears
 *    ~0.05-0.5s after the dialog with the dialog unchanged.
 *
 * Known limits (the value does NOT tell these dialogs apart):
 *  - parallel calls with the same command draw the same screen ("Read file 1 of 2" and "2 of 2" on
 *    one file, two identical Bash calls): the counter is left out, and a Bash pair shows no
 *    counter at all;
 *  - text the screen does not show: the part of a command scrolled above the pane;
 *  - a dialog with no rule and no frame (Codex) is hashed only HEAD_MAX lines above its question;
 *  - only an option's first line is hashed, not its wrapped lines or description;
 *  - a "|" at the start or end of a line is not hashed, so "a |" and "a" have one value. parseDialog
 *    shows it since v0.5.4.
 *
 * Known limit (one dialog gets two values, so keys are refused): a menu whose numbers skip (1, 2, 4)
 * or are right-aligned past 9 is not one run, and the value changes with the focus. No real screen
 * was found with either (2026-11-06, see dialog.structure.test.ts).
 */

import { createHash } from 'crypto'

const TAIL_LINES = 40
const HEAD_MAX = 20
/** With a gutter too: Copilot draws its dialog in a box. A rule inside a dashed frame is not looked at. */
const RULE_RE = /^[\s│┃]*[─━]{10,}/
/** No gutter: "│ ╌╌╌╌" is a line of a command. */
const FRAME_RE = /^\s*[╌┄┈]{10,}\s*$/
const OPTION_RE = /^(?:[❯›>]\s*)?(\d+)[.)]\s+\S/
const FOCUSED_OPTION_RE = /^[❯›>]\s*\d+[.)]\s+\S/
/** Right-aligned, so padded: a single space ("Read file 1 of 3") is not the counter. */
const QUEUE_COUNTER_RE = /\s{2,}\d+ of \d+$/

function clean(line: string): string {
  return line.replace(/^[\s│┃|]+/, '').replace(/[\s│┃|]+$/, '')
}

/** Dialog heading without its queue counter. Only for the line right under the dialog's top rule. */
export function stripQueueCounter(heading: string): string {
  return heading.replace(QUEUE_COUNTER_RE, '')
}

export interface DialogFrame {
  /** Index of the frame's top line; -1 when it is above the pane (the command fills the pane) */
  top: number
  bottom: number
}

export interface DialogLocation {
  /** Line indexes of the numbered options, in order */
  options: number[]
  /** Index of the question: the last non-empty line above the first option */
  question: number
  /** First line of the dialog */
  start: number
  /** The line above `start` is the dialog's top rule */
  underRule: boolean
  frame: DialogFrame | null
}

/**
 * The frame ending at or above `from`, or null when a rule or nothing comes first. Its top is the
 * topmost dashed line of the same width: content may hold dashed lines, and a line wrongly taken
 * as the top only adds text to the value, it never removes any.
 */
export function findFrame(lines: string[], from: number): DialogFrame | null {
  let bottom = -1
  for (let i = from; i >= Math.max(0, from - HEAD_MAX); i--) {
    if (RULE_RE.test(lines[i])) return null
    if (FRAME_RE.test(lines[i])) {
      bottom = i
      break
    }
  }
  if (bottom < 0) return null
  const width = lines[bottom].trim().length
  const top = lines.findIndex((l, i) => i < bottom && FRAME_RE.test(l) && l.trim().length === width)
  return { top, bottom }
}

/** Line indexes of the numbered run around `anchor`, in order. */
function optionBlock(lines: string[], cleaned: string[], anchor: number): number[] {
  const column = (i: number) => lines[i].search(/\d/)
  const col = column(anchor)
  const indent = (i: number) => /^[\s│┃|]*/.exec(lines[i])![0].length
  const numberAt = (i: number) => {
    const m = OPTION_RE.exec(cleaned[i])
    return m && column(i) === col ? Number(m[1]) : null
  }
  /** Blank lines, separators and an option's wrapped lines may sit between options. */
  const passes = (i: number) =>
    cleaned[i] === '' || RULE_RE.test(lines[i]) || FRAME_RE.test(lines[i]) || indent(i) >= col

  const block = [anchor]
  let n = numberAt(anchor)!
  for (let i = anchor - 1; i >= 0 && n > 1; i--) {
    const m = numberAt(i)
    if (m === n - 1) {
      block.unshift(i)
      n = m
    } else if (m !== null || !passes(i)) break
  }
  n = numberAt(anchor)!
  for (let i = anchor + 1; i < lines.length; i++) {
    const m = numberAt(i)
    if (m === n + 1) {
      block.push(i)
      n = m
    } else if (m !== null || !passes(i)) break
  }
  return block
}

/**
 * Where the dialog at the bottom of the pane is, by structure; null when no numbered options are
 * found in the last TAIL_LINES lines. Without a focused option the last numbered line anchors the
 * block. A dialog whose top rule is off screen has underRule false.
 */
export function locateDialog(lines: string[]): DialogLocation | null {
  const cleaned = lines.map(clean)
  const tailStart = Math.max(0, lines.length - TAIL_LINES)
  let anchor = -1
  let anchorFocused = false
  for (let i = lines.length - 1; i >= tailStart && !anchorFocused; i--) {
    if (FOCUSED_OPTION_RE.test(cleaned[i])) {
      anchor = i
      anchorFocused = true
    } else if (anchor < 0 && OPTION_RE.test(cleaned[i])) anchor = i
  }
  if (anchor < 0) return null
  const options = optionBlock(lines, cleaned, anchor)

  let question = options[0] - 1
  while (question >= 0 && cleaned[question] === '') question--

  const found = { options, question }
  const frame = question >= 0 ? findFrame(lines, question) : null
  if (frame && frame.top < 0) return { ...found, start: 0, underRule: false, frame }
  // the heading is above the frame's top when there is a frame, else right above the question
  const from = frame ? frame.top : question
  for (let i = from - 1; i >= Math.max(0, from - HEAD_MAX); i--) {
    if (RULE_RE.test(lines[i])) return { ...found, start: i + 1, underRule: true, frame }
  }
  return { ...found, start: Math.max(0, from - HEAD_MAX), underRule: false, frame }
}

/**
 * Fingerprint of the dialog at the bottom of the pane: the lines from its top rule down to the
 * question (e.g. "Bash command" / the command block / "Do you want to proceed?") plus the numbered
 * option texts, with the cursor (❯/›) removed so moving the focus does not change it. 12 hex chars,
 * or null when no numbered options are found.
 *
 * A dialog whose top rule is off screen keeps its first line as is, counter included: the value
 * may change, which refuses keys (fail closed).
 */
export function dialogFingerprint(pane: string): string | null {
  const lines = pane.replace(/\s+$/, '').split('\n')
  const loc = locateDialog(lines)
  if (!loc) return null
  const isFrameEdge = (i: number) => i === loc.frame?.top || i === loc.frame?.bottom
  const head: string[] = []
  for (let i = loc.start; i <= loc.question; i++) {
    const l = clean(lines[i])
    if (l !== '' && !isFrameEdge(i)) head.push(l)
  }
  if (loc.underRule && head.length > 0) head[0] = stripQueueCounter(head[0])
  const options = loc.options.map((i) => clean(lines[i]).replace(/^[❯›>]\s*/, '').replace(/\s+/g, ' '))
  const norm = [...head.map((l) => l.replace(/\s+/g, ' ')), '--', ...options].join('\n')
  return createHash('sha256').update(norm, 'utf-8').digest('hex').slice(0, 12)
}
