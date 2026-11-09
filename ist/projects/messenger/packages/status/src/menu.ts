/**
 * @ist/messenger-status - Option-menu structure (v0.5.0)
 *
 * CLI-neutral: an option menu is found by STRUCTURE only — a focus marker
 * line ("❯"/"›", v0.5.0 also Windows ">") and its sibling lines at the same text column (deeper
 * indented lines continue the previous option). No product wording.
 */

export interface MenuOption {
  /** Option number ("2. No" → 2), null for an unnumbered menu */
  n: number | null
  text: string
  focused: boolean
}

export interface Menu {
  options: MenuOption[]
  /** Index of the first / last line of the option block in the input lines */
  start: number
  end: number
}

// v0.5.0 (M6): ">" (Windows claude) needs a space after it ("> No, exit",
// "> 1. Yes"). Menus are parsed only inside a detected dialog region (live
// bottom after the input box / dialog), never over the transcript.
const FOCUS_RE = /^([\s│┃]*)(?:[❯›]\s*|>\s+)(?=\S)/
const NUM_RE = /^(\d+)[.)]\s+(?=\S)/

/** Indent width with leading box borders counted as spaces */
function indentOf(line: string): number {
  return /^[\s│┃]*/.exec(line)![0].length
}

/**
 * Parse the option block around the LAST focus-marker line.
 * Returns null when there is no focus line.
 */
export function parseMenu(lines: string[]): Menu | null {
  let fi = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (FOCUS_RE.test(lines[i])) {
      fi = i
      break
    }
  }
  if (fi < 0) return null
  const fm = FOCUS_RE.exec(lines[fi])!
  // text column of the options: right after the cursor and its spacing
  const col = fm[0].length

  const kindAt = (i: number): 'option' | 'cont' | 'stop' => {
    const l = lines[i]
    if (l.trim() === '') return 'stop'
    if (i === fi) return 'option'
    if (FOCUS_RE.test(l)) return 'option'
    const ind = indentOf(l)
    if (ind === col) return 'option'
    if (ind > col) return 'cont'
    return 'stop'
  }

  let start = fi
  while (start > 0 && kindAt(start - 1) !== 'stop') start--
  // a block cannot start with a continuation line
  while (start < fi && kindAt(start) === 'cont') start++
  let end = fi
  while (end + 1 < lines.length && kindAt(end + 1) !== 'stop') end++

  const options: MenuOption[] = []
  for (let i = start; i <= end; i++) {
    const k = kindAt(i)
    let text = lines[i].replace(/^[\s│┃]*/, '').replace(/[\s│┃]+$/, '')
    if (k === 'cont') {
      if (options.length) options[options.length - 1].text += ' ' + text
      continue
    }
    const focused = FOCUS_RE.test(lines[i])
    if (focused) text = text.replace(/^[❯›>]\s*/, '')
    const nm = NUM_RE.exec(text)
    options.push({ n: nm ? Number(nm[1]) : null, text: nm ? text.slice(nm[0].length) : text, focused })
  }
  return { options, start, end }
}

/** Option text that declines / quits: "No, exit", "Exit", "Cancel", "Deny" … */
export const ENDING_OPTION_RE = /^(?:no|exit|quit|cancel|deny|decline|reject|abort|don[’']?t|do not)\b/i

/** Key-hint footer that confirms with Enter and cancels/exits: "Enter to confirm · Esc to cancel" */
export const CONFIRM_FOOTER_RE = /\bconfirm\b.*·.*\b(?:cancel|exit)\b|\b(?:cancel|exit)\b.*·.*\bconfirm\b/i

/**
 * Start-up confirmation whose focused default ends the session: an
 * UNNUMBERED menu (≥ 2 options), focus on a decline/exit option, and a
 * confirm/cancel key-hint footer below it. Enter (or any typed text + Enter)
 * there would confirm the default and end the session.
 */
export function isEndingStartupMenu(lines: string[]): boolean {
  const m = parseMenu(lines)
  if (!m || m.options.length < 2) return false
  if (m.options.some((o) => o.n !== null)) return false
  const focused = m.options.find((o) => o.focused)
  if (!focused || !ENDING_OPTION_RE.test(focused.text)) return false
  return lines.slice(m.end + 1).some((l) => CONFIRM_FOOTER_RE.test(l))
}
