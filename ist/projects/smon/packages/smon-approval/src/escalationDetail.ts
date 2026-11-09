/**
 * Escalation detail — what part of the worker's screen rides along with an
 * escalation notice so the manager can judge it WITHOUT a separate
 * `tmux capture-pane`.
 *
 * Modes (EscalationDetailMode):
 *   'line'    — legacy: the one-line reason only (unparseable keeps its legacy
 *               short snippet). No target line, no screen block.
 *   'tail:N'  — the last N non-blank screen lines.
 *   'prompt'  — (default) the whole question region: permission dialog / question
 *               block (e.g. 'Bash command' title … 'Esc to cancel', an
 *               AskUserQuestion menu, codex/agy/copilot confirm prompts). When no
 *               region can be located it falls back to tail and SAYS so.
 *   'full'    — the whole visible screen the approver was given.
 *
 * Lines are NOT width-truncated. A safety cap (default 150 lines / 12 KB) keeps
 * the message bounded; when exceeded the EARLIEST lines are dropped and an
 * "… N earlier lines omitted" marker is emitted (the bottom of a prompt — the
 * options/footer — is what the manager acts on).
 *
 * `extractPromptRegion` is the single prompt-region extractor; other consumers
 * (e.g. prompt capture) must reuse it rather than re-implementing detection.
 */

export type EscalationDetailMode = 'line' | 'prompt' | 'full' | `tail:${number}`

export const DEFAULT_ESCALATION_DETAIL: EscalationDetailMode = 'prompt'
export const DEFAULT_DETAIL_MAX_LINES = 150
export const DEFAULT_DETAIL_MAX_BYTES = 12 * 1024
/** Tail length used when 'prompt' cannot locate a region. */
export const PROMPT_FALLBACK_TAIL = 20

/**
 * Parse a user-supplied mode string ('line' | 'prompt' | 'full' | 'tail:N' |
 * 'tail' → tail:20). Returns null for anything invalid (callers decide whether
 * to error out or fall back to the default).
 */
export function parseEscalationDetail(raw: unknown): EscalationDetailMode | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim().toLowerCase()
  if (v === 'line' || v === 'prompt' || v === 'full') return v
  if (v === 'tail') return `tail:${PROMPT_FALLBACK_TAIL}`
  const m = /^tail:(\d{1,4})$/.exec(v)
  if (m) {
    const n = parseInt(m[1], 10)
    if (n >= 1) return `tail:${n}`
  }
  return null
}

// ── Prompt-region detection ────────────────────────────────────────────────

/** Bottom anchor: the footer/affordance line that ends a question block. */
const FOOTER_RE =
  /(esc to cancel|enter to select|tab to amend|press enter to confirm|confirm with .+ enter|edit\/expand command|\[y\/n\]|enter to confirm)/i

/** A full-width horizontal rule (Claude's dialog top border / section rule). */
const RULE_RE = /^\s*[─━═┈┄┉┅▔]{10,}\s*$/

/** Box top-left corner (copilot/codex boxed prompts). */
const BOX_TOP_RE = /^\s*[╭┌]/

/** An option line inside a menu (`❯ 1. Yes`, `  4. Chat about this`). */
const OPTION_RE = /^\s*(?:[❯›>▸]\s*)?\d+\.\s/

/**
 * Known question-block title lines. Used as a top anchor when there is no
 * rule/box border (codex, agy) — the nearest one above the footer wins.
 */
const TITLE_RE = new RegExp(
  [
    'Bash command',
    '(Edit|Create|Write|Read) file',
    'Fetch',
    'Would you like to run the following command\\?',
    'Would you like to make the following edits\\?',
    'Requesting permission for:',
    'Run this command\\?',
    'Do you trust the (contents|files)',
    'Do you want to run this command\\?',
    'Execute shell command',
    'Allow command\\?',
  ].join('|'),
  'i'
)

export interface PromptRegion {
  /** True when a question block (footer anchor) was located. */
  found: boolean
  /** Region lines (trailing-whitespace-trimmed, blank runs collapsed). */
  lines: string[]
  /** How the top boundary was determined. */
  top: 'rule' | 'box' | 'title' | 'screen-top' | 'none'
  /**
   * True when no top boundary was on screen and the region was taken from the
   * top of the screen — the dialog head (title/start of command) may have
   * scrolled off.
   */
  topClipped: boolean
}

function rstrip(l: string): string {
  return l.replace(/\s+$/, '')
}

/** Shorten pure horizontal-rule lines (200× '─' = 600 bytes of noise). */
function compactRule(l: string): string {
  return RULE_RE.test(l) ? '─'.repeat(20) : l
}

/** Trim leading/trailing blank lines and collapse internal blank runs to one. */
function tidy(lines: string[]): string[] {
  const out: string[] = []
  for (const l of lines) {
    const blank = l.trim().length === 0
    if (blank && (out.length === 0 || out[out.length - 1].trim().length === 0)) continue
    out.push(blank ? '' : l)
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop()
  return out
}

/**
 * Locate the question/permission block on a screen.
 *
 * Bottom anchor = the LAST footer line (Esc to cancel / Enter to select / Press
 * enter to confirm …). Top anchor, scanning upward from the footer:
 *   1. a horizontal rule whose next non-blank line is NOT a menu option (Claude
 *      dialog top border — the rule between AskUserQuestion options is skipped),
 *   2. a box top corner (╭ / ┌),
 *   3. otherwise the nearest known title line (codex/agy/copilot),
 *   4. otherwise the top of the screen (topClipped — e.g. an overflowing dialog
 *      whose head scrolled off).
 */
export function extractPromptRegion(screen: string): PromptRegion {
  const all = (screen ?? '').split('\n').map(rstrip)

  let footer = -1
  for (let i = all.length - 1; i >= 0; i--) {
    if (FOOTER_RE.test(all[i])) {
      footer = i
      break
    }
  }
  if (footer < 0) return { found: false, lines: [], top: 'none', topClipped: false }

  let start = -1
  let top: PromptRegion['top'] = 'screen-top'
  let nearestTitle = -1
  for (let i = footer - 1; i >= 0; i--) {
    const l = all[i]
    if (RULE_RE.test(l)) {
      let j = i + 1
      while (j < footer && all[j].trim() === '') j++
      if (j <= footer && OPTION_RE.test(all[j])) continue // separator inside a menu
      start = i + 1
      top = 'rule'
      break
    }
    if (BOX_TOP_RE.test(l)) {
      start = i
      top = 'box'
      break
    }
    if (nearestTitle < 0 && TITLE_RE.test(l)) nearestTitle = i
  }
  if (start < 0 && nearestTitle >= 0) {
    // Stacked titles (agy: 'Requesting permission for:' ⏎⏎ 'Run this command?'):
    // climb to an earlier title only when it sits within 3 lines, so a stale
    // title further up in the scrollback is never swallowed.
    let t = nearestTitle
    for (let k = t - 1; k >= 0 && k >= t - 3; k--) {
      if (TITLE_RE.test(all[k])) t = k
    }
    start = t
    top = 'title'
  }
  if (start < 0) start = 0

  const lines = tidy(all.slice(start, footer + 1).map(compactRule))
  return { found: true, lines, top, topClipped: top === 'screen-top' }
}

// ── Rendering ──────────────────────────────────────────────────────────────

export interface DetailOptions {
  maxLines?: number
  maxBytes?: number
}

export interface ScreenDetail {
  /** Header label, e.g. 'prompt', 'tail 20 (prompt block not found — fallback)'. */
  label: string
  lines: string[]
  /** Number of earliest lines dropped by the safety cap. */
  omitted: number
  /** 'prompt' mode only: whether a real question region was extracted. */
  extracted?: boolean
}

function lastNonBlank(screen: string, n: number): string[] {
  return (screen ?? '')
    .split('\n')
    .map(rstrip)
    .filter((l) => l.trim().length > 0)
    .map(compactRule)
    .slice(-n)
}

/** Apply the line/byte safety cap, dropping the EARLIEST lines. */
function capLines(lines: string[], maxLines: number, maxBytes: number): { lines: string[]; omitted: number } {
  let kept = lines.length > maxLines ? lines.slice(-maxLines) : lines.slice()
  let bytes = kept.reduce((s, l) => s + Buffer.byteLength(l, 'utf8') + 1, 0)
  while (kept.length > 1 && bytes > maxBytes) {
    bytes -= Buffer.byteLength(kept[0], 'utf8') + 1
    kept = kept.slice(1)
  }
  // A single line still over budget: cut it from the front (keep its end).
  if (kept.length === 1 && Buffer.byteLength(kept[0], 'utf8') > maxBytes) {
    kept = ['…' + kept[0].slice(-Math.floor(maxBytes / 3))]
  }
  return { lines: kept, omitted: lines.length - kept.length }
}

/**
 * Select the screen lines for a mode. Returns null for 'line' (no block).
 */
export function selectScreenDetail(
  screen: string,
  mode: EscalationDetailMode,
  opts: DetailOptions = {}
): ScreenDetail | null {
  const maxLines = opts.maxLines ?? DEFAULT_DETAIL_MAX_LINES
  const maxBytes = opts.maxBytes ?? DEFAULT_DETAIL_MAX_BYTES
  let label: string
  let raw: string[]
  let extracted: boolean | undefined

  if (mode === 'line') return null
  if (mode === 'full') {
    label = 'full screen'
    raw = tidy((screen ?? '').split('\n').map(rstrip).map(compactRule))
  } else if (mode === 'prompt') {
    const region = extractPromptRegion(screen)
    if (region.found && region.lines.length > 0) {
      extracted = true
      label = region.topClipped ? 'prompt (top not on screen)' : 'prompt'
      raw = region.lines
    } else {
      extracted = false
      label = `tail ${PROMPT_FALLBACK_TAIL} (prompt block not found — fallback)`
      raw = lastNonBlank(screen, PROMPT_FALLBACK_TAIL)
    }
  } else {
    const n = parseInt(mode.slice('tail:'.length), 10) || PROMPT_FALLBACK_TAIL
    label = `tail ${n}`
    raw = lastNonBlank(screen, n)
  }

  const capped = capLines(raw, maxLines, maxBytes)
  return { label, lines: capped.lines, omitted: capped.omitted, ...(extracted !== undefined ? { extracted } : {}) }
}

const DIV = '────────'

/** Render a ScreenDetail as a bounded, clearly delimited text block. */
export function renderScreenDetail(d: ScreenDetail): string {
  const body: string[] = []
  if (d.omitted > 0) body.push(`… (${d.omitted} earlier line${d.omitted === 1 ? '' : 's'} omitted)`)
  body.push(...(d.lines.length > 0 ? d.lines : ['(screen empty)']))
  return `${DIV} screen: ${d.label} ${DIV}\n${body.join('\n')}\n${DIV}${DIV}${DIV}`
}

export interface NoticeTarget {
  type?: string
  target?: string
  truncated?: boolean
}

/** Cap for the (possibly multi-line) target echo in the header. */
const TARGET_MAX_CHARS = 4000

/** Header line echoing the parsed target (the command/path the gate judged). */
export function formatTargetLine(req: NoticeTarget | null | undefined): string | null {
  if (!req || !req.target) return null
  let t = req.target
  let cut = false
  if (t.length > TARGET_MAX_CHARS) {
    t = t.slice(0, TARGET_MAX_CHARS)
    cut = true
  }
  const flags: string[] = []
  if (req.truncated) flags.push('truncated on screen')
  if (cut) flags.push(`cut at ${TARGET_MAX_CHARS} chars`)
  const flag = flags.length > 0 ? ` [${flags.join(', ')}]` : ''
  // Indent continuation lines so a multi-line command stays visually attached.
  const body = t.includes('\n') ? t.split('\n').join('\n        ') : t
  return `target${flag}: ${body}`
}

/**
 * Build the full manager-facing escalation message:
 *   <one-line reason>
 *   target: <parsed target>   (when parsed)
 *   ──── screen: <mode> ────
 *   …
 * In 'line' mode the reason is returned unchanged (legacy).
 */
export function formatEscalationNotice(
  reasonLine: string,
  screen: string,
  mode: EscalationDetailMode,
  request?: NoticeTarget | null,
  opts: DetailOptions = {}
): string {
  if (mode === 'line') return reasonLine
  const parts = [reasonLine]
  const tl = formatTargetLine(request)
  if (tl) parts.push(tl)
  const d = selectScreenDetail(screen, mode, opts)
  if (d) parts.push(renderScreenDetail(d))
  return parts.join('\n')
}
