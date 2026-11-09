/**
 * dialogTitle — identify WHICH tool a Claude Code permission dialog is for, from
 * the dialog's own title line, instead of from tool-call headers above it.
 *
 * Tool-call headers are unreliable for typing the pending request:
 *   - completed `● Bash(…)` headers stay on screen above the dialog (stale);
 *   - a pending Read is rendered as `Reading 1 file…` (no `● Read(` header);
 *   - a pending Edit is rendered as `● Update(file)`.
 * The dialog title is authoritative. Measured on Claude Code v2.1.286:
 *
 *   ──────────────────────────────────────────── (solid top border, full width)
 *    Read file                              1 of 2   ← title [+ parallel counter]
 *   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 *    Read(/etc/hosts)
 *   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 *    Do you want to proceed?
 *    ❯ 1. Yes …
 *    Esc to cancel · Tab to amend
 *
 * Titles seen: "Bash command", "Read file", "Edit file", "Create file", "Fetch".
 *
 * WebFetch (v2.1.296):
 *    Fetch                                  1 of 2
 *    Claude wants to fetch content from openai.com
 *   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 *    url: https://openai.com/index/chatgpt-plugins/
 *    prompt: Give publication date …
 *   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 *    Do you want to allow Claude to fetch this content?
 */

export type DialogKind = 'bash' | 'read' | 'edit' | 'write' | 'fetch' | 'other'

export interface DialogTitle {
  /** Title text without the "N of M" counter. */
  title: string
  kind: DialogKind
  /** Line index of the title. */
  lineIndex: number
  /** Parallel-permission counter, when shown ("1 of 2"). */
  counter?: { index: number; total: number }
  /** Tool target shown in the dialog: path for read/edit/write, URL for fetch, when found. */
  target?: string
  /**
   * Origin agent from a " · from the <X> agent" title suffix (sub-agent
   * dialogs), e.g. "Explore". The suffix is removed from `title` before typing.
   */
  source?: string
}

const ANCHOR_RE = /^\s*(Esc to cancel|Do you want to )/
const SOLID_BORDER_RE = /^\s*─{20,}\s*$/
const COUNTER_RE = /\s{2,}(\d+) of (\d+)\s*$/
const DASHED_RE = /^\s*╌{10,}\s*$/
/** Origin suffix on sub-agent dialogs: " · from the <X> agent". */
const SOURCE_SUFFIX_RE = /\s*[·•]\s*from the\s+(.+?)\s+agent\s*$/i

const KIND_BY_TITLE: Array<[RegExp, DialogKind]> = [
  [/^Bash command$/i, 'bash'],
  [/^Read files?$/i, 'read'],
  [/^Edit (file|notebook)$/i, 'edit'],
  [/^(Create|Write|Overwrite) file$/i, 'write'],
  [/^Fetch$/i, 'fetch'],
]

/**
 * Find the title of the LAST permission dialog on screen. Returns null when no
 * dialog top border + title can be located (e.g. a tall dialog scrolled its
 * title off-screen) — callers must then fall back to other evidence.
 */
export function detectDialogTitle(screen: string): DialogTitle | null {
  const lines = screen.split('\n')
  let anchor = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (ANCHOR_RE.test(lines[i])) { anchor = i; break }
  }
  if (anchor < 0) return null

  let border = -1
  for (let i = anchor - 1; i >= 0; i--) {
    if (SOLID_BORDER_RE.test(lines[i])) { border = i; break }
  }
  if (border < 0) return null

  let t = border + 1
  while (t < anchor && lines[t].trim() === '') t++
  if (t >= anchor) return null
  const rawTitle = lines[t]
  // The line under the border must be a title, not the confirm question/options.
  if (DASHED_RE.test(rawTitle) || ANCHOR_RE.test(rawTitle) || /❯|^\s*\d+\.\s/.test(rawTitle)) return null

  let counter: DialogTitle['counter']
  let title = rawTitle
  const cm = COUNTER_RE.exec(rawTitle)
  if (cm) {
    counter = { index: Number(cm[1]), total: Number(cm[2]) }
    title = rawTitle.slice(0, cm.index)
  }
  title = title.trim()
  // Sub-agent dialogs append the origin: "Bash command · from the Explore agent".
  let source: string | undefined
  const sm = SOURCE_SUFFIX_RE.exec(title)
  if (sm) {
    source = sm[1].trim()
    title = title.slice(0, sm.index).trim()
  }
  if (!title) return null

  const kind = KIND_BY_TITLE.find(([re]) => re.test(title))?.[1] ?? 'other'
  const out: DialogTitle = { title, kind, lineIndex: t, ...(counter ? { counter } : {}), ...(source ? { source } : {}) }

  const region = lines.slice(t + 1, anchor + 1)
  if (kind === 'fetch') {
    // `url: <url>` line of the dialog body. A long URL wraps onto the next
    // line(s); a URL has no spaces, so continuation lines (up to `prompt:` /
    // the closing ╌ separator) are joined without whitespace.
    const i = region.findIndex((l) => /^\s*url:\s*\S/.test(l))
    if (i >= 0) {
      let url = region[i].replace(/^\s*url:\s*/, '').trim()
      for (let j = i + 1; j < region.length; j++) {
        const l = region[j]
        if (l.trim() === '' || DASHED_RE.test(l) || ANCHOR_RE.test(l) || /^\s*prompt:/.test(l) || /\s\S/.test(l.trim())) break
        url += l.trim()
      }
      out.target = url
    }
  } else if (kind === 'read') {
    for (const l of region) {
      const m = /^\s*Read\((.+)\)\s*$/.exec(l)
      if (m) { out.target = m[1].trim(); break }
    }
  } else if (kind === 'edit' || kind === 'write') {
    // 1) The tool-call header DIRECTLY above the dialog border, if it is of the
    //    same tool (● Write(p) / ● Edit(p) / ● Update(p)) — full path as given.
    const toolRe = kind === 'write' ? /^\s*●\s*Write\((.+)\)\s*$/ : /^\s*●\s*(?:Edit|Update)\((.+)\)\s*$/
    let h = border - 1
    while (h >= 0 && lines[h].trim() === '') h--
    const hm = h >= 0 ? toolRe.exec(lines[h]) : null
    if (hm) out.target = hm[1].trim()
    else {
      // 2) The path line right under the title (v2.1.286), unless it is box art.
      const next = region.find((l) => l.trim() !== '')
      if (next && !DASHED_RE.test(next) && !/[╭╮╰╯│─]/.test(next) && !ANCHOR_RE.test(next)) out.target = next.trim()
      else {
        // 3) The confirm line (basename only).
        const conf = region.map((l) => /Do you want to (?:make this edit to|create|overwrite)\s+(.+?)\?\s*$/.exec(l)).find(Boolean)
        if (conf) out.target = conf[1].trim()
      }
    }
  }
  return out
}
