/**
 * `imessenger key <S> <key...> [--expect "<text>"] [--force]` — which dialog
 * option would these keys choose on S's screen, and is that choice one a bot
 * may make? Pure (the caller captures S's screen).
 *
 * Owner principle: never assume what an option NUMBER means ("2 = Yes +
 * remember" is not a fact). The option is resolved from S's current screen
 * (and --expect, which imessenger enforces on the focused/option line), and
 * its TEXT decides:
 *
 *   - persistent grant ("don't ask again", "always", "remember", "allow all …
 *     this session", 기억 …)  → 'persistent' (human)
 *   - ends the session ("exit", "quit", "No, exit", 종료 …)  → 'exit' (human)
 *   - cannot be resolved (no screen, no dialog, arrows without --expect,
 *     multi-key sequences, unknown option …)  → 'undecidable' (human, fail-safe)
 *   - otherwise  → 'ok' (normal judgement continues)
 */
import { extractPromptRegion, PROMPT_FALLBACK_TAIL } from '@ist/smon-approval'

export interface KeyCommand {
  target: string
  keys: string[]
  expect?: string
  force: boolean
}

export type KeyVerdictKind = 'ok' | 'persistent' | 'exit' | 'undecidable'
export interface KeyVerdict {
  kind: KeyVerdictKind
  detail: string
}

/** Persistent / broad grants — never a bot's choice. */
export const PERSISTENT_RE =
  /don'?t ask again|do not ask again|never ask|\balways\b|\bremember|\bpermanent|allow all|for (?:this|the rest of (?:the|this)) session|during this session|auto-?accept|bypass|기억|다시 묻지|항상|영구/i
/** Choices that end / leave the session. */
export const EXIT_RE = /\bexit\b|\bquit\b|종료|나가기/i

/** Danger class of an option text, or null. */
export function classifyOption(text: string): 'persistent' | 'exit' | null {
  const t = String(text ?? '').replace(/\s+/g, ' ')
  if (PERSISTENT_RE.test(t)) return 'persistent'
  if (EXIT_RE.test(t)) return 'exit'
  return null
}

const SESSION_RE = /^[\w.@:-]+$/

/**
 * Shell redirection word: optional fd (digits) or `&`, the operator, and an
 * optional attached target. `2>&1`, `>&2`, `>/dev/null`, `2>/tmp/e`, `&>/dev/null`,
 * `>>log`, `<in`; a bare operator (`>`, `2>`, `>>`, `&>`, `<`) takes the next word as target.
 */
const REDIRECT_RE = /^(?:\d+|&)?(>>|>&|>\||&>>|>|<&|<>|<)(.*)$/

/** Is the word at `idx` in `raw` outside quotes? (even count of unescaped ' and " before it). Pure. */
function unquotedIn(raw: string, word: string, from: number): number {
  let i = raw.indexOf(word, from)
  while (i !== -1) {
    let sq = false
    let dq = false
    for (let j = 0; j < i; j++) {
      const c = raw[j]
      if (c === '\\' && !sq) { j++; continue }
      if (c === "'" && !dq) sq = !sq
      else if (c === '"' && !sq) dq = !dq
    }
    if (!sq && !dq) return i
    i = raw.indexOf(word, i + 1)
  }
  return -1
}

/**
 * Drop shell redirections from the words after `key` (B3, 2026-10-24): `2>&1`,
 * `>/dev/null`, `> out.txt` … are the shell's, never keys imessenger receives.
 * `raw` = the segment's source text: a word is dropped only when it appears there
 * UNQUOTED (a quoted ">" is a real argument and stays). Here-docs (`<<`) and a
 * bare operator without a target are undecidable. Pipes are already separate
 * segments (segmentCommand). Pure.
 */
export function stripRedirections(args: string[], raw?: string): string[] | { undecidable: string } {
  const out: string[] = []
  let pos = 0
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('<<') || /^(?:\d+|&)?<</.test(a)) return { undecidable: `here-document (${a})` }
    const m = REDIRECT_RE.exec(a)
    const at = raw === undefined ? pos : unquotedIn(raw, a, pos)
    if (!m || (raw !== undefined && at === -1)) {
      out.push(a)
      if (raw !== undefined) { const k = raw.indexOf(a, pos); if (k !== -1) pos = k + a.length }
      continue
    }
    if (raw !== undefined) pos = at + a.length
    if (m[2] === '') {
      // bare operator → the next word is its target (fd for >& / <&)
      if (i + 1 >= args.length) return { undecidable: `redirection without target (${a})` }
      i++
      if (raw !== undefined) { const k = raw.indexOf(args[i], pos); if (k !== -1) pos = k + args[i].length }
    }
  }
  return out
}

/** Words after `key` → KeyCommand, or the reason it cannot be read. Pure. */
export function parseKeyArgs(args: string[]): KeyCommand | { undecidable: string } {
  const pos: string[] = []
  let expect: string | undefined
  let force = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--force') { force = true; continue }
    if (a === '--expect') {
      if (i + 1 >= args.length) return { undecidable: '--expect without text' }
      expect = args[++i]
      continue
    }
    if (a.startsWith('--expect=')) { expect = a.slice('--expect='.length); continue }
    if (a.startsWith('--')) return { undecidable: `unknown option ${a}` }
    pos.push(a)
  }
  const [target, ...keys] = pos
  if (!target || !SESSION_RE.test(target)) return { undecidable: `target not literal (${target ?? 'missing'})` }
  if (keys.length === 0) return { undecidable: 'no keys' }
  if (keys.some((k) => /[$`]/.test(k))) return { undecidable: 'keys not literal' }
  return { target, keys, expect, force }
}

interface DialogLine {
  text: string
  focused: boolean
  num?: number
  shortcut?: string
}

const FOCUS_RE = /^\s*[❯›>]\s+/
const NUM_RE = /^(\d+)[.)]\s+/
const SHORTCUT_RE = /\(([a-z])\)\s*$/i

/** S's dialog region → lines with focus / number / shortcut. Pure. */
export function dialogLines(screen: string): DialogLine[] {
  let lines: string[]
  try {
    const r = extractPromptRegion(screen)
    lines = r.found && r.lines.length > 0 ? r.lines : String(screen).split('\n').slice(-PROMPT_FALLBACK_TAIL)
  } catch {
    lines = String(screen).split('\n').slice(-PROMPT_FALLBACK_TAIL)
  }
  const out: DialogLine[] = []
  for (const raw of lines) {
    if (!raw.trim()) { out.push({ text: '', focused: false }); continue }
    const focused = FOCUS_RE.test(raw)
    const body = raw.replace(FOCUS_RE, '').trim()
    const m = NUM_RE.exec(body)
    const sc = SHORTCUT_RE.exec(body)
    out.push({ text: body, focused, num: m ? Number(m[1]) : undefined, shortcut: sc ? sc[1].toLowerCase() : undefined })
  }
  // Wrapped numbered options: fold continuation lines (indented, not an option) into the option text.
  for (let i = 0; i < out.length; i++) {
    if (out[i].num === undefined) continue
    for (let j = i + 1; j < out.length; j++) {
      const n = out[j]
      if (!n.text || n.focused || n.num !== undefined) break
      out[i].text += ' ' + n.text
    }
  }
  return out
}

/** Focus moves only (Tab/BTab excluded: Claude's Tab = amend). */
const ARROWS = new Set(['up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown'])

/**
 * Which option(s) the keys choose → verdict. `screen` null = capture failed.
 * Several candidates (e.g. --expect matching several lines) → the most
 * dangerous one counts. Pure.
 */
export function judgeKeySelection(cmd: KeyCommand, screen: string | null): KeyVerdict {
  if (cmd.force) return { kind: 'undecidable', detail: '--force (no dialog check)' }
  const keys = cmd.keys.map((k) => k.toLowerCase())
  const expect = cmd.expect?.toLowerCase()
  if (expect !== undefined) {
    const c = classifyOption(cmd.expect ?? '')
    if (c) return { kind: c, detail: `--expect "${cmd.expect}"` }
  }
  if (keys.length === 1 && keys[0] === 'escape') return { kind: 'ok', detail: 'Escape (closes the dialog)' }
  if (keys.every((k) => ARROWS.has(k))) return { kind: 'ok', detail: 'navigation only (nothing chosen)' }
  if (screen == null) return { kind: 'undecidable', detail: `screen of ${cmd.target} not captured` }
  const lines = dialogLines(screen)
  const options = lines.filter((l) => l.num !== undefined || l.focused)
  if (options.length === 0) return { kind: 'undecidable', detail: `no dialog options on ${cmd.target}` }

  let cands: DialogLine[]
  let how: string
  const last = keys[keys.length - 1]
  if (/^\d+$/.test(keys[0]) && (keys.length === 1 || (keys.length === 2 && keys[1] === 'enter'))) {
    const n = Number(keys[0])
    cands = lines.filter((l) => l.num === n)
    how = `option ${n}`
  } else if (keys.length === 1 && keys[0] === 'enter') {
    cands = lines.filter((l) => l.focused)
    how = 'focused option'
  } else if (keys.length === 1 && /^[a-z]$/.test(keys[0])) {
    cands = lines.filter((l) => l.shortcut === keys[0])
    how = `shortcut (${keys[0]})`
  } else if (keys.length >= 2 && last === 'enter' && keys.slice(0, -1).every((k) => ARROWS.has(k))) {
    if (expect === undefined) return { kind: 'undecidable', detail: 'arrow navigation without --expect' }
    // imessenger checks the focused line contains --expect before Enter → the
    // chosen line is one of the dialog lines containing it.
    cands = lines.filter((l) => l.text && l.text.toLowerCase().includes(expect))
    how = `line matching --expect "${cmd.expect}"`
  } else {
    return { kind: 'undecidable', detail: `key sequence not judged: ${cmd.keys.join(' ')}` }
  }
  if (expect !== undefined) cands = cands.filter((l) => l.text.toLowerCase().includes(expect))
  if (cands.length === 0) return { kind: 'undecidable', detail: `${how} not found on ${cmd.target}${expect !== undefined ? ` (--expect "${cmd.expect}")` : ''}` }
  let worst: KeyVerdict | null = null
  for (const c of cands) {
    const cls = classifyOption(c.text)
    if (cls === 'persistent') return { kind: 'persistent', detail: `${how}: "${c.text}"` }
    if (cls === 'exit') worst = { kind: 'exit', detail: `${how}: "${c.text}"` }
  }
  return worst ?? { kind: 'ok', detail: `${how}: "${cands[0].text}"` }
}
