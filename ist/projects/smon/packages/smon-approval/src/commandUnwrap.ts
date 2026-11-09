/**
 * commandUnwrap — undo screen-width line wrapping in an extracted command
 * (live 2026-10-09: 2,969 of 3,625 escalations had a '\n' in the target, mostly
 * the dialog's soft wrap; e.g. `… cat src/port.ts src/errors.ts\nsrc/index.ts`
 * was judged as a separate command `src/index.ts`).
 *
 * The extractor (sbot detectPermissionRequest / bashHeader) keeps each box line
 * as a line. Here, using the SAME screen, every '\n' of the target is classified:
 *
 *   W   = the pane width: the longest separator rule (╌ / ─ / ━) or, failing
 *         that, the longest screen line
 *   La  = full screen length of the box line that ends before the break
 *   wb  = the first word of the next line
 *
 *   La >= W                    → character wrap (a token cut at the edge): join ''
 *   La + 1 + len(wb) > W       → word wrap (the next word did not fit):    join ' '
 *   otherwise                  → a REAL newline (the CLI would not have wrapped
 *                                there) — kept
 *
 * Only breaks whose two lines are found as consecutive box lines on the screen
 * are touched; anything unmatched is left as it was (no guessing). CLI-neutral:
 * no dialog layout is parsed beyond "a line prefix before the command text".
 * Pure.
 */

const RULE = /^[\s]*[╌─━┄┈═-]{20,}[\s]*$/

/** Display length (code points; box / CJK width differences are ignored). */
function len(s: string): number {
  return [...s.replace(/\s+$/, '')].length
}

function paneWidth(lines: string[]): number {
  const rules = lines.filter((l) => RULE.test(l)).map(len)
  if (rules.length) return Math.max(...rules)
  return Math.max(0, ...lines.map(len))
}

/** Text of a screen line after a box prefix (`│ `, `┃ `, `| `) and indentation. */
function boxText(line: string): string {
  return line.replace(/^\s*[│┃|]\s?/, '').trim()
}

export interface UnwrapResult {
  text: string
  /** Breaks joined as wraps. */
  joined: number
  /** Breaks kept as real newlines. */
  kept: number
  /**
   * The line that followed each joined break. A REAL newline after a long line
   * passes the width test too, so the caller must confirm each tail is not a
   * command of its own before trusting the join (see Approver).
   */
  tails: string[]
}

export function unwrapCommand(target: string, screen: string): UnwrapResult {
  if (!target.includes('\n') || !screen) return { text: target, joined: 0, kept: target.split('\n').length - 1, tails: [] }
  const sl = screen.replace(/\r/g, '').split('\n')
  const W = paneWidth(sl)
  const tl = target.split('\n')
  if (!W) return { text: target, joined: 0, kept: tl.length - 1, tails: [] }

  // locate the target's first line on the screen, then require consecutive matches
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
  let at = -1
  for (let i = 0; i < sl.length; i++) {
    if (norm(boxText(sl[i])) === norm(tl[0]) && norm(tl[0])) {
      // verify the following lines match too (as far as the target goes)
      let ok = true
      for (let k = 1; k < tl.length && ok; k++) {
        const s = sl[i + k]
        if (s === undefined || (norm(tl[k]) && norm(boxText(s)) !== norm(tl[k]))) ok = false
      }
      if (ok) { at = i; break }
    }
  }
  if (at < 0) return { text: target, joined: 0, kept: tl.length - 1, tails: [] }

  let out = tl[0]
  let joined = 0
  let kept = 0
  const tails: string[] = []
  for (let k = 1; k < tl.length; k++) {
    const La = len(sl[at + k - 1])
    const next = tl[k].replace(/^\s+/, '')
    const wb = next.split(/\s+/)[0] ?? ''
    if (!next) { out += '\n' + tl[k]; kept++; continue }
    if (La >= W) { out = out.replace(/\s+$/, '') + next; joined++; tails.push(next) } // character wrap
    else if (La + 1 + [...wb].length > W) { out = out.replace(/\s+$/, '') + ' ' + next; joined++; tails.push(next) } // word wrap
    else { out += '\n' + tl[k]; kept++ }
  }
  return { text: out, joined, kept, tails }
}

/**
 * Accept an unwrap only when no joined tail is a command of its own: judged
 * alone, every tail must be "unknown" (NO_MATCH — a path / flag / argument
 * fragment). A tail that is a recognizable command (rule / SAFE → MATCH) or a
 * dangerous one (DENY) means the break may be a REAL newline → keep the raw
 * target (status quo). `judgeAlone` = the gate on the tail text.
 */
export function acceptUnwrap(u: UnwrapResult, judgeAlone: (tail: string) => 'MATCH' | 'NO_MATCH' | 'DENY'): boolean {
  if (!u.joined) return false
  return u.tails.every((t) => quotedArgumentFragment(t) || judgeAlone(t) === 'NO_MATCH')
}

/**
 * A tail that starts with a quoted word no program could be named after
 * (whitespace, `|`, `\`, regex/glob characters …) — e.g. the grep pattern of
 * `grep -rn⏎"\.ist/smon\|renameSync" dir` (FP 2026-10-10 smon-mgr-core: the
 * tail judged alone was a rules-guard DENY, so the wrap was kept and the
 * pattern became a "program"). As a real line it could only fail with
 * "command not found"; joined, the whole command is judged by the gate.
 */
export function quotedArgumentFragment(tail: string): boolean {
  const m = /^\s*(["'])((?:(?!\1)[^\\]|\\.)*)\1/.exec(tail)
  if (!m) return false
  return /[\s|\\*?[\]()^$+{}]/.test(m[2]) || m[2] === ''
}
