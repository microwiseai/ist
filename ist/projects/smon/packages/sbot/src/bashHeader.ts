/**
 * bashHeader — robust extraction of the PENDING Bash command from a Claude Code
 * permission screen.
 *
 * Replaces the legacy `/●?\s*Bash\(([^)]+)\)/` + first-match approach, which
 *   (a) cut the command at the first ')' (e.g. `python3 -c "print(1)"` → `…print(1`),
 *   (b) returned the FIRST header in the tail, i.e. possibly a STALE header of
 *       an already-completed tool above the pending one, and
 *   (c) could not tell that Claude Code had elided the command with '…'.
 *
 * Two on-screen sources, measured on Claude Code v2.1.283:
 *
 *   Header (tool-call line, above the dialog):
 *     ● Bash(python3 -c "print(42)" && echo "(alpha|beta)" && … && echo
 *           bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb…)
 *       ⎿  Waiting…
 *   - pending tools show `⎿  Waiting…`; completed ones show their output.
 *   - word-wrapped at ~90 cols with a 6-space continuation indent; long
 *     commands are elided with '…' right before the closing ')'.
 *   - parallel tool calls: several pending headers; the dialog is for the FIRST.
 *
 *   Dialog body (authoritative, full text while it fits the pane):
 *      Bash command
 *      Tip: …                                   (optional)
 *        │ <command line>                       (│ gutter for multi-line/wrapped)
 *        │ <command line>
 *        <description>
 *      This command requires approval
 *   - a single short command is shown without the │ gutter (first indented line).
 *   - over-long lines are soft-wrapped mid-token at (pane width − 3) columns.
 *   - a command taller than the pane scrolls the title (and head) off-screen.
 *
 * Priority: complete body > complete header > truncated (prefix/partial).
 * Anything we cannot prove complete is reported with `truncated: true`, which
 * the Tier D gate treats as unjudgeable (never auto-approved).
 */

export type BashTargetSource = 'body' | 'header' | 'body-partial'

export interface BashHeaderResult {
  /** Best-effort command text (never includes the '…' marker). */
  target: string
  /** true when the full command is NOT provably visible (elided/scrolled/ambiguous). */
  truncated: boolean
  /** Which on-screen source produced `target`. */
  source: BashTargetSource
  /** Number of pending (`⎿ Waiting…`) Bash headers on screen. */
  pendingCount: number
  /** true when the chosen header carried a `⎿ Waiting…` marker. */
  headerPending: boolean
  /**
   * true when a Bash permission dialog is positively identified (dialog body
   * title / tail, or a pending header). Weak results (only a non-pending,
   * possibly stale header) are false.
   */
  strong: boolean
  /** Raw matched text (for PermissionRequest.fullMatch). */
  fullMatch: string
  /**
   * true when the chosen header already shows a tool result (`⎿ <output>`,
   * not `⎿ Waiting…`): a FINISHED call, never a pending request.
   */
  headerCompleted?: boolean
}

/**
 * Terminal display width: East Asian wide / fullwidth characters and emoji take
 * two columns (`.length` counted 한글 as one, so full-width wrapped lines were
 * mistaken for real newlines).
 */
export function displayWidth(s: string): number {
  let w = 0
  for (const ch of s) {
    const c = ch.codePointAt(0)!
    if (c < 0x20 || (c >= 0x300 && c <= 0x36f) || c === 0x200b || (c >= 0xfe00 && c <= 0xfe0f)) continue // control / combining / ZW / VS
    w += (
      (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0x303e) || (c >= 0x3041 && c <= 0x33ff) ||
      (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xa000 && c <= 0xa4cf) ||
      (c >= 0xa960 && c <= 0xa97f) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) ||
      (c >= 0x1f300 && c <= 0x1f64f) || (c >= 0x1f900 && c <= 0x1f9ff) || (c >= 0x20000 && c <= 0x3fffd)
    ) ? 2 : 1
  }
  return w
}

// Real tool-call headers sit at column 0 and their result marker at column 2.
// An INDENTED `● Bash(` / `⎿ Waiting…` is screen text quoted inside some tool
// output (a manager `cat`-ing an escalation file, a tmux capture of another
// pane) — treating it as a pending header made the body/header cross-check
// fail and flagged complete commands as truncated (2.6.3).
const HEADER_RE = /^●\s*Bash\(/
const WAITING_RE = /^ {0,2}⎿\s*Waiting…/
const RESULT_RE = /^ {0,2}⎿/
// v2.1.286: right-aligned "1 of 2" for parallel permissions; sub-agent dialogs
// append " · from the <X> agent" (FP 1001 f).
const BODY_TITLE_RE = /^\s*Bash command(?:\s*[·•]\s*from the\s+.+?\s+agent)?(?:\s{2,}\d+ of \d+)?\s*$/i
const DASHED_RE = /^\s*╌{10,}\s*$/
const BODY_END_RE = /^\s*(This command requires approval|Do you want to proceed\?)/
const TIP_RE = /^\s*Tip:/
const GUTTER_RE = /^\s+│ ?/
const ELLIPSIS = '…'
const HEADER_CONT_INDENT = /^ {6}/

// ─────────────────────────────────────────────────────────────────────────────
// Scanner
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Find the index of the ')' that closes a `Bash(` whose '(' precedes `text[0]`.
 * Tracks single/double quotes, backslash escapes, `$(`/`(` nesting.
 * Returns -1 when no balanced close exists.
 */
export function findClosingParen(text: string): number {
  let depth = 1
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote === "'") {
      if (c === "'") quote = null
      continue
    }
    if (c === '\\') {
      i++ // skip escaped char (inside "…" or bare)
      continue
    }
    if (quote === '"') {
      if (c === '"') quote = null
      else if (c === '$' && text[i + 1] === '(') { depth++; i++ }
      else if (c === ')' && depth > 1) depth-- // closes a $( inside "…"
      continue
    }
    if (c === "'" || c === '"') { quote = c; continue }
    if (c === '(') { depth++; continue }
    if (c === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

interface HeaderInfo {
  lineIndex: number
  endIndex: number // last line index belonging to the header block
  pending: boolean
  completed: boolean // followed by a tool result (`⎿ …` other than Waiting…)
  raw: string // text after 'Bash(' with continuation lines joined by '\n'
}

function collectHeaders(lines: string[]): HeaderInfo[] {
  const out: HeaderInfo[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = HEADER_RE.exec(lines[i])
    if (!m) continue
    const parts = [lines[i].slice(m[0].length)]
    let j = i + 1
    while (j < lines.length && HEADER_CONT_INDENT.test(lines[j]) && !WAITING_RE.test(lines[j]) && !/^\s*⎿/.test(lines[j])) {
      // Stop the continuation once the previous part already closed the call.
      if (findClosingParen(parts.join('\n')) >= 0) break
      parts.push(lines[j].replace(HEADER_CONT_INDENT, ''))
      j++
    }
    // Next non-blank line after the block decides pending state.
    let k = j
    while (k < lines.length && lines[k].trim() === '') k++
    const pending = k < lines.length && WAITING_RE.test(lines[k])
    const completed = !pending && k < lines.length && RESULT_RE.test(lines[k])
    out.push({ lineIndex: i, endIndex: j - 1, pending, completed, raw: parts.join('\n') })
    i = j - 1
  }
  return out
}

function parseHeaderRaw(raw: string): { target: string; truncated: boolean } {
  const close = findClosingParen(raw)
  if (close >= 0) {
    let target = raw.slice(0, close)
    let truncated = false
    if (target.endsWith(ELLIPSIS)) {
      target = target.slice(0, -1)
      truncated = true
    }
    if (target.includes(ELLIPSIS)) truncated = true
    return { target: target.trim(), truncated }
  }
  // Unbalanced — typically an elision cut inside quotes: `echo "abc…)`.
  const t = raw.trimEnd()
  if (t.endsWith(ELLIPSIS + ')')) return { target: t.slice(0, -2).trim(), truncated: true }
  if (t.endsWith(')')) return { target: t.slice(0, -1).trim(), truncated: true }
  return { target: t.trim(), truncated: true }
}

/**
 * Join a │-guttered command block back into the command text. Widths are
 * terminal DISPLAY widths (2.6.3: `.length` under-counted 한글 lines, so a
 * full-width wrapped line looked short and got a spurious '\n').
 */
function joinGutterBlock(block: string[], screenWidth: number): string {
  const softWrapAt = screenWidth - 3
  const strip = (l: string) => (GUTTER_RE.test(l) ? l.replace(GUTTER_RE, '') : l.replace(/^ /, ''))
  let target = ''
  for (let i = 0; i < block.length; i++) {
    const content = strip(block[i])
    target += content
    if (i < block.length - 1) {
      // A line that reaches the wrap column is a soft wrap (joined with ''),
      // anything shorter ended on a real newline.
      // A full-width line is a hard (mid-token) wrap ONLY if the token spanning
      // the break could not have fitted on one line — Claude Code word-wraps,
      // and char-wraps only tokens longer than the content width. Otherwise
      // the break is a real newline or a word-wrap at a space: keep '\n' so a
      // following command (`rm …`) can never be glued into the previous
      // command's argument (conservative: extra segments, never fewer).
      const next = strip(block[i + 1])
      const lineWidth = displayWidth(block[i])
      const contentWidth = screenWidth - (lineWidth - displayWidth(content))
      const spanning = displayWidth(content.match(/\S+$/)?.[0] ?? '') + displayWidth(next.match(/^\S+/)?.[0] ?? '')
      const hardWrap = lineWidth >= softWrapAt && spanning > contentWidth
      target += hardWrap ? '' : '\n'
    }
  }
  return target
}

interface BodyInfo {
  target: string
  complete: boolean
  fullMatch: string
  /**
   * true when the whole dialog frame is visible — title, a short description,
   * the opening and closing ╌ separators around the command, and the end marker
   * ("This command requires approval", or "Do you want to proceed?" after a
   * short warning note). The frame itself proves the command is complete.
   */
  framed?: boolean
}

/** How far a description / a warning note may sit between the frame parts (parity: smon-approval dialogCompleteness). */
const MAX_DESCRIPTION_LINES = 6
const MAX_NOTE_LINES = 8

/**
 * Parse the dialog body. Returns null when no Bash dialog body is present.
 * `complete` is false when the title has scrolled off (only a tail is visible).
 */
function parseBody(lines: string[], screenWidth: number): BodyInfo | null {
  // Anchor on the LAST end marker; the body is above it.
  let end = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (BODY_END_RE.test(lines[i])) {
      // Prefer "This command requires approval" if it sits just above "Do you want…"
      end = i
      for (let k = i - 1; k >= Math.max(0, i - 3); k--) {
        if (/^\s*This command requires approval/.test(lines[k])) { end = k; break }
      }
      break
    }
  }
  if (end < 0) return null

  // Find the title above `end` (not crossing another dialog / header).
  let title = -1
  for (let i = end - 1; i >= 0; i--) {
    if (BODY_TITLE_RE.test(lines[i])) { title = i; break }
    if (HEADER_RE.test(lines[i]) || /^\s*⎿/.test(lines[i]) || /^─{10,}/.test(lines[i].trim())) break
  }

  // Without the title, only the Bash-specific wording identifies the dialog.
  if (title < 0 && !/^\s*This command requires approval/.test(lines[end])) return null

  const startScan = title >= 0 ? title + 1 : 0
  const region = lines.slice(startScan, end)

  // Pane width: the dialog's own ╌ separators span the full pane. Take them from
  // INSIDE this dialog only — a short ╌ line in tool output above the dialog
  // must not shrink the width (a narrower width turns real newlines into
  // "hard wraps" and glues the next command into the previous one's argument).
  // No separator (v2.1.283 layout) → caller's longest-line width, which can
  // only over-estimate the width (fewer joins = conservative).
  const ownSeps = region.filter((l) => DASHED_RE.test(l))
  if (ownSeps.length > 0) screenWidth = Math.max(...ownSeps.map((l) => displayWidth(l)))

  // v2.1.286+ layout: the command is exactly what sits between the FIRST pair of
  // ╌ separators. Anything after the closing separator is Claude Code's own
  // note (`│ sed command contains operations that require explicit approval…`)
  // — never the command, even when it carries the │ gutter and the command
  // line itself does not (2.6.3).
  if (title >= 0) {
    const sep1 = region.findIndex((l) => DASHED_RE.test(l))
    if (sep1 >= 0) {
      let a = sep1
      while (a < region.length && DASHED_RE.test(region[a])) a++
      let b = a
      while (b < region.length && !DASHED_RE.test(region[b])) b++
      const cmd = region.slice(a, b).filter((l) => l.trim() !== '')
      if (cmd.length > 0 && b < region.length) {
        let c = b
        while (c < region.length && DASHED_RE.test(region[c])) c++
        const framed = sep1 <= MAX_DESCRIPTION_LINES && region.length - c <= MAX_NOTE_LINES
        if (cmd.some((l) => GUTTER_RE.test(l))) return { target: joinGutterBlock(cmd, screenWidth), complete: true, fullMatch: cmd.join('\n'), framed }
        return { target: cmd.map((l) => l.trim()).join('\n'), complete: true, fullMatch: cmd.join('\n'), framed }
      }
      // no closing separator: fall through (gutter tail / not provable)
    }
  }

  const gutter = region.filter((l) => GUTTER_RE.test(l))
  if (gutter.length > 0) {
    // Gutter block: contiguous │ lines (the description follows, un-guttered).
    // With the title visible the block is the FIRST run after it; without the
    // title (scrolled off) it is the LAST run before the end marker.
    let first: number
    if (title >= 0) {
      first = region.findIndex((l) => GUTTER_RE.test(l))
    } else {
      let last = region.length - 1
      while (last >= 0 && !GUTTER_RE.test(region[last])) last--
      first = last
      while (first > 0 && GUTTER_RE.test(region[first - 1])) first--
    }
    const block: string[] = []
    for (let i = first; i < region.length && GUTTER_RE.test(region[i]); i++) block.push(region[i])
    if (title < 0) {
      // Title scrolled off: only a visible tail — never complete.
      return {
        target: block.map((l) => l.replace(GUTTER_RE, '')).join('\n'),
        complete: false,
        fullMatch: 'bash-body-partial',
      }
    }
    return { target: joinGutterBlock(block, screenWidth), complete: true, fullMatch: block.join('\n') }
  }

  if (title < 0) return null // un-guttered body without its title: not identifiable

  // v2.1.286 layout with an unclosed separator: not provable.
  if (region.some((l) => DASHED_RE.test(l))) return null

  // v2.1.283 layout, no gutter: the command fits on one line → first indented, non-tip line.
  for (const l of region) {
    if (l.trim() === '' || TIP_RE.test(l)) continue
    if (/^\s{2,}\S/.test(l)) return { target: l.trim(), complete: true, fullMatch: l }
    break
  }
  return null
}

// Cross-check normaliser: header and body wrap at different columns (v2.1.286
// wraps both mid-token), so compare with ALL whitespace removed. This is only a
// "same command?" consistency test — the body text itself stays the target.
const norm = (s: string) => s.replace(/\s+/g, '')

/**
 * Extract the pending Bash command from a permission screen.
 * Returns null when neither a Bash header nor a Bash dialog body is present.
 */
export function extractBashHeader(screen: string): BashHeaderResult | null {
  const lines = screen.split('\n')
  const screenWidth = lines.reduce((m, l) => Math.max(m, displayWidth(l)), 0)

  const headers = collectHeaders(lines)
  const pendingHeaders = headers.filter((h) => h.pending)
  // Dialog is for the FIRST pending header; otherwise fall back to the LAST header.
  const chosen = pendingHeaders[0] ?? headers[headers.length - 1]
  const header = chosen ? { ...parseHeaderRaw(chosen.raw), pending: chosen.pending, completed: chosen.completed, fullMatch: lines.slice(chosen.lineIndex, chosen.endIndex + 1).join('\n') } : null

  const body = parseBody(lines, screenWidth)

  const base = { pendingCount: pendingHeaders.length }

  if (body && body.complete) {
    let truncated = false
    // A fully visible dialog frame proves the command is complete on its own.
    // smon captures 50 lines of scrollback, where Claude Code v2.1.296 leaves
    // stale `● Bash(…) / ⎿ Waiting…` redraw artifacts of earlier calls; a
    // header cross-check there flagged whole commands as truncated (2.6.4).
    // Without the frame (v2.1.283 layout), cross-check against the pending
    // headers: consistent when ANY of them matches the body.
    if (!body.framed && pendingHeaders.length > 0) {
      const b = norm(body.target)
      const consistent = pendingHeaders.some((ph) => {
        const p = parseHeaderRaw(ph.raw)
        // An elided header is only a prefix — up to its first '…'.
        const h = norm(p.truncated ? p.target.split(ELLIPSIS)[0] : p.target)
        return p.truncated ? b.startsWith(h) : b === h
      })
      if (!consistent) truncated = true
    }
    return {
      ...base,
      target: body.target,
      truncated,
      source: 'body',
      headerPending: !!header?.pending,
      strong: true,
      fullMatch: body.fullMatch,
    }
  }

  if (header && (header.pending || !body)) {
    return {
      ...base,
      target: header.target,
      // A partially visible body means the dialog is taller than the pane →
      // the header (if any) cannot be the whole story either.
      truncated: header.truncated || (body !== null && !body.complete),
      source: 'header',
      headerPending: header.pending,
      strong: header.pending || body !== null,
      fullMatch: header.fullMatch,
      headerCompleted: header.completed,
    }
  }

  if (body) {
    // Tail-only body (title scrolled off), no pending header visible.
    return {
      ...base,
      target: body.target,
      truncated: true,
      source: 'body-partial',
      headerPending: false,
      strong: true,
      fullMatch: body.fullMatch,
    }
  }

  return null
}
