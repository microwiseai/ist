/**
 * promptCapture — CLI-agnostic collection of "waiting" question screens.
 *
 * Purpose: gather the real-world question/approval prompt patterns that the
 * responder must handle (claude / codex / gemini / agy / copilot / aider / …).
 * The capture point is the smon-core monitor's waiting path, which is common to
 * every CLI — no CLI-specific parser is involved.
 *
 * Layers (all pure except the store):
 *   - extractPromptBlock()   generic block heuristic (separator → box → tail)
 *   - rawTailOf()            last N non-blank lines (stored only with rawTail=true)
 *   - redactSensitive()      regex-free whole-line removal of anything secret-
 *                            looking ('[line removed: sensitive]'), input capped
 *                            at 2,000 chars/line and 12KB, before anything is stored
 *   - promptSkeleton()/promptSignature()  normalized structural fingerprint
 *   - PromptCaptureStore     async, serialized, never-throw JSONL appender with
 *                            retention (30d) + per-day size cap (20MB)
 *   - PromptCapturer         per-session episode dedup + decision follow-ups
 *
 * Storage: ~/.ist/smon/prompts/YYYY-MM-DD.jsonl (same root as ~/.ist/smon/audit).
 */

import { createHash, randomUUID } from 'crypto'
import { promises as fsp, readFileSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { hasPromptSignal, type WaitingScreenKind } from './noise.js'

// ────────────────────────────────────────────────────────────────────────────
// Block extraction
// ────────────────────────────────────────────────────────────────────────────

export type PromptBlockMethod = 'separator' | 'box' | 'tail'

export interface PromptBlock {
  method: PromptBlockMethod
  block: string
}

/** Solid horizontal rule (Claude/others draw these around dialogs / input box). */
const SOLID_SEPARATOR = /^\s*[─━═]{8,}\s*$/
/** Numbered option line, optionally with a cursor glyph. */
const OPTION_LINE = /^[\s│┃║❯›▸>●○◉◯☐☑✔]{0,16}\d{1,3}[.)] {1,4}\S/
/** Extra affordances on top of noise.ts PROMPT_SIGNALS (anywhere in a region). */
const EXTRA_AFFORDANCES: RegExp[] = [
  /\bDo you want\b/i,
  /\besc to cancel\b/i,
  /\bAllow\b/,
  /\bApprove\b/i,
  /\(y\/n\)|\[y\/n\]|\(Y\/n\)|\[Y\/n\]|\(y\/N\)|\[y\/N\]/,
  /\(Y\)es\/\(N\)o/i, // aider
  /\?\s*$/m,
]
const MAX_BLOCK_LINES = 80
const TAIL_FALLBACK_LINES = 30
const RAW_TAIL_LINES = 60

/** Does this text carry a question / approval affordance? Pure. */
export function hasAffordance(text: string): boolean {
  if (!text) return false
  // hasPromptSignal only looks at the last 25 lines; regions are short, but be
  // explicit for long ones by testing the whole region with the extras too.
  if (hasPromptSignal(text)) return true
  if (text.split('\n').some((l) => OPTION_LINE.test(l))) return true
  return EXTRA_AFFORDANCES.some((re) => re.test(text))
}

/** Strong affordance (excludes the loose trailing-"?" heuristic). */
function hasStrongAffordance(text: string): boolean {
  if (hasPromptSignal(text)) return true
  if (text.split('\n').some((l) => OPTION_LINE.test(l))) return true
  return EXTRA_AFFORDANCES.slice(0, -1).some((re) => re.test(text))
}

function hasOptions(text: string): boolean {
  return text.split('\n').some((l) => OPTION_LINE.test(l))
}

function trimBlank(lines: string[]): string[] {
  let s = 0
  let e = lines.length
  while (s < e && !lines[s].trim()) s++
  while (e > s && !lines[e - 1].trim()) e--
  return lines.slice(s, e)
}

function capBlock(lines: string[]): string {
  // Full-width rules inside a dialog carry no content → shorten them.
  const t = trimBlank(lines).map((l) => (SOLID_SEPARATOR.test(l) ? '────' : l))
  return (t.length > MAX_BLOCK_LINES ? t.slice(-MAX_BLOCK_LINES) : t).join('\n')
}

function bySeparator(lines: string[]): string | null {
  const seps: number[] = []
  lines.forEach((l, i) => { if (SOLID_SEPARATOR.test(l)) seps.push(i) })
  if (seps.length === 0) return null

  // Regions bottom-up: [lastSep+1, end), then between consecutive separators.
  const regions: Array<[number, number]> = []
  regions.push([seps[seps.length - 1] + 1, lines.length])
  for (let k = seps.length - 1; k > 0; k--) regions.push([seps[k - 1] + 1, seps[k]])
  // Region above the first separator is considered only as a merge target.
  const above: [number, number] = [0, seps[0]]

  for (let r = 0; r < regions.length; r++) {
    const [s, e] = regions[r]
    const text = lines.slice(s, e).join('\n')
    if (!text.trim() || !hasStrongAffordance(text)) continue
    // Merge upward while the preceding region still belongs to the same dialog
    // (numbered options / affordances), e.g. AskUserQuestion menus that draw a
    // separator between option 3 and "4. Chat about this".
    let start = s
    for (let q = r + 1; q <= regions.length; q++) {
      const [ps, pe] = q < regions.length ? regions[q] : above
      const prev = lines.slice(ps, pe).join('\n')
      if (prev.trim() && (hasOptions(prev) || hasStrongAffordance(prev))) {
        start = ps
      } else {
        break
      }
    }
    return capBlock(lines.slice(start, e))
  }
  return null
}

function byBox(lines: string[]): string | null {
  // (1) Rounded / square boxes: ╭…╰ or ┌…└ — pick the last one with an affordance.
  let best: string | null = null
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*[╭┌]/.test(lines[i])) continue
    const open = lines[i].trimStart()[0]
    const closeRe = open === '╭' ? /^\s*╰/ : /^\s*└/
    let j = i + 1
    while (j < lines.length && !closeRe.test(lines[j])) j++
    if (j >= lines.length) j = lines.length - 1 // unterminated box (cut off) → to end
    const seg = lines.slice(i, j + 1)
    if (hasStrongAffordance(seg.join('\n'))) best = capBlock(seg)
    i = j
  }
  if (best) return best

  // (2) Gutter boxes: maximal runs of lines starting with │ ┃ ║ (copilot-style).
  let s = -1
  for (let i = 0; i <= lines.length; i++) {
    const inRun = i < lines.length && /^\s*[│┃║]/.test(lines[i])
    if (inRun && s < 0) s = i
    if (!inRun && s >= 0) {
      const seg = lines.slice(s, i)
      if (hasStrongAffordance(seg.join('\n'))) best = capBlock(seg)
      s = -1
    }
  }
  return best
}

/**
 * Extract the question/prompt block from a waiting screen. Pure, never throws.
 * Priority: (a) solid-separator region with an affordance, (b) box with an
 * affordance, (c) fallback: last 30 non-trailing lines.
 */
export function extractPromptBlock(screen: string): PromptBlock {
  try {
    const lines = trimBlank((screen ?? '').split('\n').map((l) => l.trimEnd()))
    const sep = bySeparator(lines)
    if (sep) return { method: 'separator', block: sep }
    const box = byBox(lines)
    if (box) return { method: 'box', block: box }
    return { method: 'tail', block: lines.slice(-TAIL_FALLBACK_LINES).join('\n') }
  } catch {
    return { method: 'tail', block: String(screen ?? '').split('\n').slice(-TAIL_FALLBACK_LINES).join('\n') }
  }
}

/** Last `n` non-blank lines of the screen (right-trimmed). Pure. */
export function rawTailOf(screen: string, n: number = RAW_TAIL_LINES): string {
  return (screen ?? '')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .slice(-n)
    .join('\n')
}

// ────────────────────────────────────────────────────────────────────────────
// Sensitive-line removal (simple, regex-free)
//
// Consumers need only the prompt STRUCTURE (type, option labels, choice form),
// never secret values. So instead of partial masking with complex regexes, any
// line that looks sensitive is replaced WHOLESALE by REMOVED_LINE. All checks are
// substring / linear-loop based → no backtracking, O(n) per line.
// ────────────────────────────────────────────────────────────────────────────

export const REMOVED_LINE = '[line removed: sensitive]'
export const MAX_LINE_CHARS = 2000
export const MAX_TEXT_BYTES = 12 * 1024

const SENSITIVE_WORDS = [
  'password', 'passwd', 'passphrase', 'pass=', 'pass:', '_pass', 'secret', 'token',
  // pwd / pw: assignment forms only (bare 'pwd' would delete every `cd $(pwd)`)
  'pwd=', 'pwd:', '_pwd', ' pw=', ' pw:',
  // auth: header / key forms only (bare 'auth' hits author / oauth / authentication)
  'x-auth', 'auth:', 'auth=', '"auth"', "'auth'", 'auth_', '_auth', 'authtoken', 'auth-token',
  'api_key', 'apikey', 'api-key', 'access_key', 'private key', 'private_key',
  'authorization', 'bearer', 'cookie', 'credential', 'x-amz-signature',
  '-----begin', '-----end',
]
const SENSITIVE_PREFIXES = [
  'ghp_', 'gho_', 'ghs_', 'ghu_', 'ghr_', 'github_pat_', 'glpat-',
  'sk_live', 'sk_test', 'rk_live', 'sk-ant-', 'sk-proj-', 'npm_', 'hf_', 'akia',
  'xox', // xoxb- xoxp- xoxs- xoxa- xoxr- xoxe-
  'hooks.slack.com', 'discord.com/api/webhooks',
]
/**
 * Tool → flags that take a password value (`-p x` or attached `-px`). Scoped
 * per tool: `docker run -p 8080:80` is a port, only `docker login -p` is a password.
 */
const PASSWORD_FLAG_RULES: Array<[string, string[]]> = [
  ['docker login', [' -p']],
  ['redis-cli', [' -a']],
  ['openssl', [' -k', ' -pass']],
  ['htpasswd', [' -b']],
]
/** Words that mark an affordance / question line (LOW-2 filename exemption). */
const AFFORDANCE_WORDS = ['do you want', 'would you like', 'allow ', 'proceed?', 'approve', 'run this command']

function isB64Char(c: number): boolean {
  return (
    (c >= 48 && c <= 57) || // 0-9
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    c === 43 || c === 47 || c === 61 || c === 95 || c === 45 // + / = _ -
  )
}

/** Contains a run of ≥ `min` base64/hex-ish chars without whitespace. Linear loop. */
export function hasLongOpaqueRun(line: string, min = 40): boolean {
  let run = 0
  for (let i = 0; i < line.length; i++) {
    if (isB64Char(line.charCodeAt(i))) {
      if (++run >= min) return true
    } else {
      run = 0
    }
  }
  return false
}

/** A line made only of base64 chars (PEM/PGP body). */
function isBase64BodyLine(line: string): boolean {
  const t = line.trim()
  if (t.startsWith('=') && t.length >= 3 && t.length <= 8) return true // PGP checksum
  if (t.length < 16) return false
  for (let i = 0; i < t.length; i++) if (!isB64Char(t.charCodeAt(i))) return false
  return true
}

/**
 * scheme://userinfo@host — simple indexOf scan. Any non-empty userinfo counts
 * (user:pass@ and token-as-username https://TOKEN@github.com), except the
 * conventional ssh user `git@`.
 */
function hasUrlUserinfo(line: string): boolean {
  let from = 0
  for (;;) {
    const i = line.indexOf('://', from)
    if (i < 0) return false
    const at = line.indexOf('@', i + 3)
    if (at < 0) return false
    const seg = line.slice(i + 3, at)
    if (seg.length > 0 && !seg.includes('/') && !seg.includes(' ') && seg !== 'git') return true
    from = i + 3
  }
}

/** Does `flag` (e.g. ' -p') appear immediately followed by a value (mysql -pSecret, curl -uX:Y)? */
function hasAttachedFlag(lower: string, flag: string): boolean {
  let from = 0
  for (;;) {
    const i = lower.indexOf(flag, from)
    if (i < 0) return false
    const next = lower.charAt(i + flag.length)
    if (next && next !== ' ' && next !== '\t') return true
    from = i + flag.length
  }
}

/** Does `flag` appear as a standalone option followed by a value (`-p hunter2`) or attached (`-phunter2`)? */
function hasFlagWithValue(lower: string, flag: string): boolean {
  if (hasAttachedFlag(lower, flag)) return true
  let from = 0
  for (;;) {
    const i = lower.indexOf(flag + ' ', from)
    if (i < 0) return false
    const rest = lower.slice(i + flag.length + 1).trimStart()
    if (rest && rest[0] !== '-') return true
    from = i + flag.length
  }
}

/** Is this single line sensitive? Pure, regex-free. */
export function isSensitiveLine(line: string): boolean {
  if (!line) return false
  const lower = line.toLowerCase()
  const spaced = ' ' + lower // so ' pw=' also matches at line start
  for (const w of SENSITIVE_WORDS) if (spaced.includes(w)) return true
  for (const p of SENSITIVE_PREFIXES) if (lower.includes(p)) return true
  if (lower.includes('curl') && (lower.includes(' -u ') || lower.includes('--user') || hasAttachedFlag(lower, ' -u'))) return true
  if ((lower.includes('mysql') || lower.includes('psql')) && hasAttachedFlag(lower, ' -p')) return true
  for (const [tool, flags] of PASSWORD_FLAG_RULES) {
    if (lower.includes(tool) && flags.some((f) => hasFlagWithValue(lower, f))) return true
  }
  if (lower.includes('sshpass')) return true
  if (line.includes('sudo -S')) return true // echo <pw> | sudo -S
  if (hasUrlUserinfo(line)) return true
  // NOTE: ≥40-char opaque runs are NOT a line-deletion rule — see replaceLongTokens().
  return false
}

/** Token looks like a file name / path (contains '/' or ends in .ext). Loop-based. */
function isFileToken(tok: string): boolean {
  let t = tok
  while (t.length && '?,:;!)"\'`'.includes(t[t.length - 1])) t = t.slice(0, -1)
  while (t.length && '("\'`'.includes(t[0])) t = t.slice(1)
  if (!t) return false
  if (t.includes('/')) return true
  const dot = t.lastIndexOf('.')
  if (dot <= 0 || dot === t.length - 1) return false
  const ext = t.slice(dot + 1)
  if (ext.length > 5) return false
  for (const ch of ext) if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9'))) return false
  return true
}

/**
 * LOW-2: an affordance/title line ("Do you want to make this edit to
 * src/tokenizer.ts?") whose ONLY sensitive hit is inside a file name is kept.
 */
function sensitiveOnlyInFileNames(line: string): boolean {
  const lower = line.toLowerCase()
  if (!AFFORDANCE_WORDS.some((w) => lower.includes(w))) return false
  const stripped = line.split(' ').filter((tok) => !isFileToken(tok)).join(' ')
  return !isSensitiveLine(stripped)
}

/** Remove a leading box gutter / indentation (for joining wrapped lines). */
function stripGutter(line: string): string {
  let i = 0
  while (i < line.length && ' \t│┃║'.includes(line[i])) i++
  return line.slice(i)
}

export const LONG_TOKEN = '[long-token]'

/**
 * Replace each whitespace-delimited token that contains a ≥40-char opaque run
 * ([A-Za-z0-9+/=_-]) with LONG_TOKEN, keeping the rest of the line (command
 * structure, other arguments, whitespace). No regex: a single char loop.
 */
export function replaceLongTokens(line: string): { text: string; replaced: number } {
  if (!hasLongOpaqueRun(line)) return { text: line, replaced: 0 }
  let out = ''
  let tok = ''
  let replaced = 0
  const flush = () => {
    if (!tok) return
    if (hasLongOpaqueRun(tok)) { out += LONG_TOKEN; replaced++ } else out += tok
    tok = ''
  }
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === ' ' || ch === '\t') { flush(); out += ch } else tok += ch
  }
  flush()
  return { text: out, replaced }
}

/** Cap each line at MAX_LINE_CHARS and the whole text at MAX_TEXT_BYTES (keeps the bottom). */
export function capText(text: string): string {
  let lines = (text ?? '').split('\n').map((l) => (l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) + ' …[line truncated]' : l))
  let out = lines.join('\n')
  if (Buffer.byteLength(out) > MAX_TEXT_BYTES) {
    const kept: string[] = []
    let bytes = 0
    for (let i = lines.length - 1; i >= 0; i--) {
      const b = Buffer.byteLength(lines[i]) + 1
      if (bytes + b > MAX_TEXT_BYTES - 64) break
      kept.unshift(lines[i])
      bytes += b
    }
    lines = ['…[truncated above]', ...kept]
    out = lines.join('\n')
  }
  return out
}

export interface RedactResult {
  text: string
  /** Number of lines replaced by REMOVED_LINE. */
  removed: number
  /** Number of tokens replaced by LONG_TOKEN (line kept). */
  longTokens: number
}

/**
 * Which lines of a screen / text are sensitive (true = must not be stored as
 * is): sensitive lines, PEM/PGP armor, and the MED-1 context propagation
 * (value on the next line, terminal-wrapped continuations). No capping — the
 * caller decides how to replace a flagged line. Pure, linear.
 */
export function sensitiveLineMask(lines: string[]): boolean[] {
  const drop = new Array<boolean>(lines.length).fill(false)
  let inArmor = false
  for (let i = 0; i < lines.length; i++) {
    const lower = lines[i].toLowerCase()
    if (lower.includes('-----begin')) inArmor = true
    if (inArmor) drop[i] = true
    if (lower.includes('-----end')) {
      drop[i] = true
      if (!inArmor) {
        for (let j = i - 1; j >= 0 && isBase64BodyLine(lines[j]); j--) drop[j] = true
      }
      inArmor = false
    }
    if (!drop[i] && isSensitiveLine(lines[i]) && !sensitiveOnlyInFileNames(lines[i])) drop[i] = true
  }

  // Context propagation (MED-1):
  //  - a deleted line ending in ':' or '|' introduces a value on the next line
  //    (YAML `password: |`, "Password:" prompts) → delete the next line too;
  //  - terminal-wrapped lines (length == widest line, ≥ 60) are joined with the
  //    next line and re-checked, so 'LONG_VAR_PASSW' + 'ORD=hunter2' is caught,
  //    and a deleted wrapped line takes its continuation with it.
  //  Propagation starts only from lines that were sensitive themselves (no chains).
  //  Wrapping is assumed only when ≥ 2 lines share the max width (a single
  //  widest line is just a long line).
  let width = 0
  let atWidth = 0
  for (const l of lines) {
    if (l.length > width) { width = l.length; atWidth = 1 } else if (l.length === width) atWidth++
  }
  const wrapScreen = width >= 60 && atWidth >= 2
  const origin = drop.slice()
  for (let i = 0; i + 1 < lines.length; i++) {
    const wrapped = wrapScreen && lines[i].length === width
    if (origin[i]) {
      const end = lines[i].trimEnd()
      if (end.endsWith(':') || end.endsWith('|') || wrapped) drop[i + 1] = true
    } else if (wrapped && !drop[i + 1]) {
      if (isSensitiveLine(lines[i] + stripGutter(lines[i + 1]))) {
        drop[i] = true
        drop[i + 1] = true
      }
    }
  }

  return drop
}

/**
 * Replace every sensitive line with REMOVED_LINE (no partial substitution).
 * PEM/PGP: everything between -----BEGIN and -----END is removed; an -----END
 * whose BEGIN scrolled away also removes the contiguous base64 lines above it.
 * Input is capped first (2,000 chars/line, 12KB total). Pure, linear.
 */
export function redactSensitive(text: string): RedactResult {
  if (!text) return { text: text ?? '', removed: 0, longTokens: 0 }
  const lines = capText(text).split('\n')
  const drop = sensitiveLineMask(lines)
  let removed = 0
  let longTokens = 0
  const out = lines.map((l, i) => {
    if (drop[i]) {
      removed++
      return REMOVED_LINE
    }
    const r = replaceLongTokens(l)
    longTokens += r.replaced
    return r.text
  })
  return { text: out.join('\n'), removed, longTokens }
}

/** Back-compat alias: text with sensitive lines removed. */
export function maskSecrets(text: string): string {
  return redactSensitive(text).text
}

// ────────────────────────────────────────────────────────────────────────────
// Signature
// ────────────────────────────────────────────────────────────────────────────

/** Replace variable parts of a line with placeholders. Pure. */
export function normalizePromptLine(line: string, session?: string): string {
  let s = line
  // Box-drawing / gutter glyphs + cursor glyphs (cursor position varies)
  s = s.replace(/[│┃║╭╮╰╯┌┐└┘├┤─━═╌┄┈]/g, ' ')
  s = s.replace(/^[\s❯›▸>●○◉◯]{1,16}/, '')
  if (session && session.length >= 3) {
    const esc = session.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    s = s.replace(new RegExp(`(?<![\\w-])${esc}(?![\\w-])`, 'g'), '<sess>')
  }
  // Bounded quantifiers only (inputs are capped at 2,000 chars/line anyway).
  s = s.replace(/\bist--[\w.-]{1,80}/g, '<sess>')
  s = s.replace(/\b[a-z][a-z0-9+.-]{0,15}:\/\/[^\s]{1,500}/gi, '<url>')
  s = s.replace(/"[^"\n]{0,500}"|'[^'\n]{0,500}'|`[^`\n]{0,500}`|“[^”\n]{0,500}”/g, '<str>')
  s = s.replace(/(?<![^\s"'(=:])(?:~|\.{1,2})?\/[\w.@~+-][^\s)\]}>,;:]{0,500}/g, '<path>')
  s = s.replace(/\b[\w-]{1,80}(?:\.[\w-]{1,40}){0,3}\.[a-z]{1,5}\b(?=\s|$|[?),:])/gi, (m) => (/^\d/.test(m) ? m : '<file>'))
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<hash>')
  s = s.replace(/\b[0-9a-f]{7,64}\b/gi, '<hash>')
  s = s.replace(/\d{1,20}(?:[.,]\d{1,20}){0,4}/g, '<n>')
  s = s.replace(/[’‘]/g, "'")
  // "don't ask again for <cmd> commands" / "for: <cmd>" → command varies
  s = s.replace(/(\bask again for):?\s.*$/i, '$1 <cmd>')
  s = s.replace(/(\bfor {1,4})(?:<str>|[^\s]{1,200}(?: {1,4}[^\s]{1,200})?)( {1,4}commands?\b)/gi, '$1<cmd>$2')
  s = s.replace(/\s+/g, ' ').trim()
  return s
}

const AFFORDANCE_LINE: RegExp[] = [
  /\bDo you (?:want|trust)\b/i,
  /\bWould you like\b/i,
  /\besc to cancel\b/i,
  /\bEnter to (?:select|confirm)\b/i,
  /\bPress enter\b/i,
  /\bAllow\b|\bApprove\b|\bDeny\b|\bReject\b/i,
  /\bRun this command\?/i,
  /\bRequesting permission\b/i,
  /\(y\/n\)|\[y\/n\]|\[Y\]es|\byes\/no\b|\(Y\)es\/\(N\)o/i,
  /\?\s*$/,
]

/**
 * Structural skeleton of a prompt block: title line + option labels +
 * affordance lines, each normalized. Command bodies / previews are dropped.
 * Pure.
 */
export function promptSkeleton(block: string, session?: string): string {
  const lines = (block ?? '').split('\n').filter((l) => l.trim())
  const out: string[] = []
  const push = (kind: string, l: string) => {
    const n = normalizePromptLine(l, session)
    if (n) out.push(`${kind}:${n}`)
  }
  // Title: first line with letters, preferring lines that are not gutter /
  // deeply-indented command bodies (e.g. "   │ echo …" previews).
  const hasLetters = (l: string) => normalizePromptLine(l, session).replace(/[^\p{L}]/gu, '').length > 0
  let titleIdx = lines.findIndex((l) => hasLetters(l) && !/^\s*[│┃║]/.test(l) && !/^\s{3,}/.test(l))
  if (titleIdx < 0) titleIdx = lines.findIndex(hasLetters)
  if (titleIdx >= 0) push('T', lines[titleIdx])
  lines.forEach((l, i) => {
    if (i === titleIdx) return
    if (OPTION_LINE.test(l)) push('O', l)
    else if (AFFORDANCE_LINE.some((re) => re.test(l))) push('A', l)
  })
  if (out.length <= 1) {
    // No structure found (e.g. tail fallback): use the last 3 lines as the shape.
    const start = Math.max(lines.length - 3, titleIdx + 1)
    lines.slice(start).forEach((l) => push('L', l))
  }
  return out.join('\n')
}

/** Short stable hash of the normalized skeleton. Pure. */
export function promptSignature(block: string, session?: string): string {
  return createHash('sha1').update(promptSkeleton(block, session)).digest('hex').slice(0, 12)
}

/** Churn-insensitive hash of the full block (for per-episode dedup). Pure. */
export function blockHash(block: string): string {
  // Normalize ONLY churn: spinner glyphs, clocks, elapsed durations, token
  // counters, percentages. Ordinary numbers stay (file1 vs file2 differ).
  const stable = (block ?? '')
    .split('\n')
    .map((l) =>
      l
        .replace(/[⠀-⣿✢✳✶✷✸✹✺✻✼✽✾✿❀*·•◐◓◑◒◴◵◶◷⏺]/g, '')
        // not after ':' / letter / '.' / '/' → file:line:col (a.ts:10:20) is kept
        .replace(/(?<![:\w./])\d{1,2}:\d{2}(?::\d{2})?(?: ?[AP]M)?\b/gi, '<clock>')
        .replace(/\b\d{1,6}(?:\.\d{1,3})?(?:ms|[smh])\b(?: \d{1,3}(?:\.\d{1,3})?[smh]\b){0,2}/g, '<dur>')
        .replace(/[↑↓] ?\d{1,9}(?:\.\d{1,3})?k?/g, '<tok>')
        .replace(/\b\d{1,9}(?:\.\d{1,3})?k? tokens?\b/gi, '<tok>')
        .replace(/\b\d{1,3}(?:\.\d{1,2})?%/g, '<pct>')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean)
    .join('\n')
  return createHash('sha1').update(stable).digest('hex').slice(0, 16)
}

// ────────────────────────────────────────────────────────────────────────────
// Records
// ────────────────────────────────────────────────────────────────────────────

export interface PromptCaptureRecord {
  kind: 'capture'
  ts: string
  captureId: string
  session: string
  manager?: string
  cliType?: string
  profile?: string
  /** Producer: 'watch' (approval daemon) | 'collector' (read-only collector). */
  source?: string
  screenClass: WaitingScreenKind
  method: PromptBlockMethod
  signature: string
  /** Churn-insensitive block hash (cross-process dedup key with session). */
  blockHash?: string
  skeleton: string
  block: string
  /** Raw screen tail — only when promptCapture.rawTail=true (default off). */
  rawTail?: string
  /** Lines replaced by '[line removed: sensitive]' in block. */
  redactedLines?: number
  /** Tokens replaced by '[long-token]' in block (line kept). */
  redactedTokens?: number
  requestType?: string
  target?: string
}

export interface PromptDecisionRecord {
  kind: 'decision'
  ts: string
  captureId: string
  session: string
  signature: string
  action: string
  reason: string
  severity?: string
  requestType?: string
  target?: string
}

export type PromptRecord = PromptCaptureRecord | PromptDecisionRecord

export function defaultPromptCaptureDir(): string {
  return join(homedir(), '.ist', 'smon', 'prompts')
}

function dateBucket(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// ────────────────────────────────────────────────────────────────────────────
// Store — async, serialized, never-throw
// ────────────────────────────────────────────────────────────────────────────

export interface PromptCaptureStoreOptions {
  dir?: string
  /**
   * Cross-process dedup window (ms) for the same session+blockHash (e.g. a
   * watch daemon and the collector seeing the same prompt). 0 disables.
   * Default 120s.
   */
  dedupTtlMs?: number
  retentionDays?: number
  maxFileBytes?: number
  /** Max queued (unwritten) records; extra are dropped. Default 200. */
  maxPending?: number
  /** Prune expired day files when the store is created. Default true. */
  pruneOnStart?: boolean
  now?: () => Date
  log?: (msg: string) => void
}

export const PROMPT_RETENTION_DAYS = 30
export const PROMPT_MAX_FILE_BYTES = 20 * 1024 * 1024
/** Max records waiting in the in-memory write queue; beyond this they are dropped. */
export const PROMPT_MAX_PENDING = 200
export const PROMPT_DEDUP_TTL_MS = 120_000
const DEDUP_DIR = '.recent'

/**
 * Create `dir` with 0700 if (and only if) it does not exist yet. Existing
 * directories keep their permissions (never chmod something we didn't create).
 */
async function ensurePrivateDir(dir: string): Promise<void> {
  if (existsSync(dir)) return
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  await fsp.chmod(dir, 0o700).catch(() => {}) // umask may have narrowed it
}

export class PromptCaptureStore {
  readonly dir: string
  private retentionDays: number
  private maxFileBytes: number
  private now: () => Date
  private log: (msg: string) => void
  private queue: Promise<void> = Promise.resolve()
  private lastPruneDay: string | null = null
  private fullDay: string | null = null
  private pending = 0
  private maxPending: number
  private dropWarned = false
  /** Records dropped because the queue was full (observability/tests). */
  dropped = 0
  private dedupTtlMs: number
  /** local captureId → captureId of the record that won the cross-process dedup. */
  private alias = new Map<string, string>()
  /** Distinguishes producers sharing the dir (pid + random, stable per store). */
  private ownerId = `${process.pid}.${randomUUID().slice(0, 6)}`

  constructor(opts: PromptCaptureStoreOptions = {}) {
    this.dir = opts.dir ?? defaultPromptCaptureDir()
    this.retentionDays = opts.retentionDays ?? PROMPT_RETENTION_DAYS
    this.maxFileBytes = opts.maxFileBytes ?? PROMPT_MAX_FILE_BYTES
    this.now = opts.now ?? (() => new Date())
    this.log = opts.log ?? (() => {})
    this.maxPending = opts.maxPending ?? PROMPT_MAX_PENDING
    this.dedupTtlMs = opts.dedupTtlMs ?? PROMPT_DEDUP_TTL_MS
    if (opts.pruneOnStart !== false) {
      this.queue = this.queue
        .then(async () => {
          if (!existsSync(this.dir)) return
          const day = dateBucket(this.now())
          this.lastPruneDay = day
          await this.prune(day)
        })
        .catch(() => {})
    }
  }

  /** Fire-and-forget append. Never throws, never rejects. Drops when the queue is full. */
  append(record: PromptRecord): void {
    if (this.pending >= this.maxPending) {
      this.dropped++
      if (!this.dropWarned) {
        this.dropWarned = true
        this.log(`[prompt-capture] write queue full (${this.maxPending}); dropping records`)
      }
      return
    }
    this.pending++
    this.queue = this.queue
      .then(() => this.write(record))
      .catch(() => {})
      .finally(() => { this.pending-- })
  }

  private deferred = new Set<Promise<void>>()

  /** Track work that will append later (e.g. async enrichment) so flush() waits for it. */
  defer(p: Promise<void>): void {
    const t = p.catch(() => {}).finally(() => this.deferred.delete(t))
    this.deferred.add(t)
  }

  /** Resolves once all deferred work and queued writes have settled (tests / shutdown). */
  async flush(): Promise<void> {
    while (this.deferred.size) await Promise.all([...this.deferred])
    return this.queue
  }

  private async write(record: PromptRecord): Promise<void> {
    try {
      const day = dateBucket(this.now())
      if (this.fullDay === day) return
      await ensurePrivateDir(this.dir)
      if (this.lastPruneDay !== day) {
        this.lastPruneDay = day
        await this.prune(day)
      }
      if (record.kind === 'decision') {
        const winner = this.alias.get(record.captureId)
        if (winner) record = { ...record, captureId: winner }
      } else if (record.blockHash && this.dedupTtlMs > 0) {
        const winner = await this.claim(record.session, record.blockHash, record.captureId)
        if (winner && winner !== record.captureId) {
          this.alias.set(record.captureId, winner)
          return // another producer stored this session+block within the TTL
        }
      }
      const file = join(this.dir, `${day}.jsonl`)
      const line = JSON.stringify(record) + '\n'
      let size = 0
      try { size = (await fsp.stat(file)).size } catch { /* new file */ }
      if (size + Buffer.byteLength(line) > this.maxFileBytes) {
        this.fullDay = day
        this.log(`[prompt-capture] daily cap ${this.maxFileBytes}B reached for ${day}; capture paused until tomorrow`)
        return
      }
      await fsp.appendFile(file, line, { encoding: 'utf-8', mode: 0o600 })
      if (size === 0) await fsp.chmod(file, 0o600).catch(() => {})
    } catch (e) {
      this.log(`[prompt-capture] write failed (ignored): ${(e as Error)?.message ?? e}`)
    }
  }

  /**
   * Atomically claim session+blockHash across processes (O_EXCL marker file).
   * Returns the winning captureId (ours when we claimed it). Fail-open: on any
   * I/O problem the record is written (a duplicate beats a lost capture).
   */
  private async claim(session: string, hash: string, captureId: string): Promise<string | null> {
    try {
      const dir = join(this.dir, DEDUP_DIR)
      await ensurePrivateDir(dir)
      const key = createHash('sha1').update(`${session}\0${hash}`).digest('hex').slice(0, 24)
      const file = join(dir, key)
      const mine = `${this.ownerId}:${captureId}`
      try {
        await fsp.writeFile(file, mine, { flag: 'wx', mode: 0o600 })
        return captureId
      } catch (e: any) {
        if (e?.code !== 'EEXIST') return null
      }
      const st = await fsp.stat(file)
      const [owner, winner] = (await fsp.readFile(file, 'utf-8')).trim().split(':')
      // Same producer → in-process episode dedup already decided; only another
      // producer's fresh marker suppresses this record.
      if (owner !== this.ownerId && winner && Date.now() - st.mtimeMs < this.dedupTtlMs) {
        return winner
      }
      await fsp.writeFile(file, mine, { mode: 0o600 })
      return captureId
    } catch {
      return null
    }
  }

  private async prune(today: string): Promise<void> {
    try {
      // Dedup markers older than a day are useless.
      const ddir = join(this.dir, DEDUP_DIR)
      const dayAgo = Date.now() - 86_400_000
      for (const f of await fsp.readdir(ddir).catch(() => [] as string[])) {
        const fp = join(ddir, f)
        const st = await fsp.stat(fp).catch(() => null)
        if (st && st.mtimeMs < dayAgo) await fsp.unlink(fp).catch(() => {})
      }
    } catch {
      /* ignore */
    }
    try {
      const cutoff = new Date(`${today}T00:00:00`)
      cutoff.setDate(cutoff.getDate() - this.retentionDays)
      const cut = dateBucket(cutoff)
      for (const f of await fsp.readdir(this.dir)) {
        const m = /^(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)
        if (m && m[1] < cut) await fsp.unlink(join(this.dir, f)).catch(() => {})
      }
    } catch {
      /* ignore */
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Capturer — per-session waiting-episode dedup + decision follow-ups
// ────────────────────────────────────────────────────────────────────────────

export interface PromptCaptureContext {
  cliType?: string
  profile?: string
  requestType?: string
  target?: string
}

export interface PromptCapturerOptions {
  store?: PromptCaptureStore
  dir?: string
  manager?: string
  /** Resolve per-session context (cliType/profile/request). Errors are swallowed. */
  /**
   * Resolve per-session context. MUST be async (return a Promise) and must not
   * do synchronous I/O: it runs off the approver path (setImmediate) but a sync
   * blocking call would still stall the event loop. Errors are swallowed.
   */
  enrich?: (session: string, screen: string) => Promise<PromptCaptureContext | undefined>
  /** Store the (redacted) raw screen tail too. Default false. */
  rawTail?: boolean
  /** Max wait for enrich before the record is written without it. Default 3000ms. */
  enrichTimeoutMs?: number
  now?: () => Date
  idGen?: () => string
  log?: (msg: string) => void
  /** Max 'unknown' captures per waiting episode (flood guard). Default 5. */
  maxUnknownPerEpisode?: number
  /** Max DISTINCT prompt blocks (blockHash) per waiting episode; same block is stored once. Default 20. */
  maxPromptPerEpisode?: number
  /** Max tracked sessions (oldest episode evicted beyond this). Default 500. */
  maxSessions?: number
  /** Producer tag stored on each capture ('watch' | 'collector' | …). */
  source?: string
}

interface EpisodeEntry {
  captureId: string
  signature: string
  ctx?: PromptCaptureContext
  /** Resolves once the (enriched) capture record has been queued. */
  ready: Promise<void>
}

interface Episode {
  byBlock: Map<string, EpisodeEntry>
  decided: Set<string>
  unknownCount: number
  promptCount: number
  lastUnknownHash: string | null
}

export interface DecisionLike {
  action: string
  reason: string
  severity?: string
}

export class PromptCapturer {
  readonly store: PromptCaptureStore
  private manager?: string
  private enrich?: PromptCapturerOptions['enrich']
  private enrichTimeoutMs: number
  private keepRawTail: boolean
  private now: () => Date
  private idGen: () => string
  private log: (msg: string) => void
  private maxUnknown: number
  private maxPrompt: number
  private maxSessions: number
  private source?: string
  private episodes = new Map<string, Episode>()

  constructor(opts: PromptCapturerOptions = {}) {
    this.store = opts.store ?? new PromptCaptureStore({ dir: opts.dir, now: opts.now, log: opts.log })
    this.manager = opts.manager
    this.enrich = opts.enrich
    this.enrichTimeoutMs = opts.enrichTimeoutMs ?? 3000
    this.keepRawTail = opts.rawTail ?? false
    this.now = opts.now ?? (() => new Date())
    this.idGen = opts.idGen ?? (() => randomUUID().slice(0, 8))
    this.log = opts.log ?? (() => {})
    this.maxUnknown = opts.maxUnknownPerEpisode ?? 5
    this.maxPrompt = opts.maxPromptPerEpisode ?? 20
    this.maxSessions = opts.maxSessions ?? 500
    this.source = opts.source
  }

  /**
   * Record a waiting screen. Returns the captureId for this block (existing one
   * when already captured this episode), or null when not captured. Never throws.
   *   - 'active' screens are never stored.
   *   - 'unknown' screens must be seen on two consecutive polls with the same
   *     block (stable) and are capped per episode.
   */
  onWaiting(session: string, screen: string, screenClass: WaitingScreenKind): string | null {
    try {
      if (screenClass === 'active' || !screen) return null
      const ep = this.episode(session)
      const capped = capText(screen)
      const { method, block } = extractPromptBlock(capped)
      const red = redactSensitive(block)
      const masked = red.text
      const h = blockHash(masked)
      const seen = ep.byBlock.get(h)
      if (seen) return seen.captureId

      if (screenClass === 'unknown') {
        const stable = ep.lastUnknownHash === h
        ep.lastUnknownHash = h
        if (!stable || ep.unknownCount >= this.maxUnknown) return null
        ep.unknownCount++
      } else {
        // A 'prompt' screen whose block keeps changing (clock / counter churn
        // the normalizer missed) must not flood the day file.
        if (ep.promptCount >= this.maxPrompt) return null
        ep.promptCount++
      }

      // Everything below is pure CPU; enrichment (may do I/O) is deferred to
      // setImmediate so the caller (monitor → approver) never waits on it.
      const signature = promptSignature(masked, session)
      const captureId = this.idGen()
      const base: PromptCaptureRecord = {
        kind: 'capture',
        ts: this.now().toISOString(),
        captureId,
        session,
        ...(this.manager ? { manager: this.manager } : {}),
        ...(this.source ? { source: this.source } : {}),
        screenClass,
        method,
        signature,
        blockHash: h,
        skeleton: promptSkeleton(masked, session),
        block: masked,
        ...(this.keepRawTail ? { rawTail: maskSecrets(rawTailOf(capped)) } : {}),
        ...(red.removed ? { redactedLines: red.removed } : {}),
        ...(red.longTokens ? { redactedTokens: red.longTokens } : {}),
      }
      const entry: EpisodeEntry = { captureId, signature, ready: Promise.resolve() }
      entry.ready = new Promise<void>((resolve) => {
        setImmediate(async () => {
          try {
            const ctx = await this.runEnrich(session, screen)
            entry.ctx = ctx
            this.store.append({
              ...base,
              ...(ctx?.cliType ? { cliType: ctx.cliType } : {}),
              ...(ctx?.profile ? { profile: ctx.profile } : {}),
              ...(ctx?.requestType ? { requestType: ctx.requestType } : {}),
              ...(ctx?.target ? { target: maskSecrets(ctx.target) } : {}),
            })
          } catch {
            /* never throw */
          } finally {
            resolve()
          }
        })
      })
      this.store.defer(entry.ready)
      ep.byBlock.set(h, entry)
      return captureId
    } catch (e) {
      this.log(`[prompt-capture] capture failed (ignored): ${(e as Error)?.message ?? e}`)
      return null
    }
  }

  /** Attach an approver decision to a capture (once per action+reason). Never throws. */
  onDecision(session: string, captureId: string | null, result: DecisionLike): void {
    try {
      if (!captureId) return
      const ep = this.episodes.get(session)
      if (!ep) return
      const key = `${captureId}|${result.action}|${result.reason}`
      if (ep.decided.has(key)) return
      ep.decided.add(key)
      let entry: EpisodeEntry | undefined
      for (const v of ep.byBlock.values()) if (v.captureId === captureId) entry = v
      if (!entry) return
      const e = entry
      const ts = this.now().toISOString()
      // Written after the capture record (keeps order + enrichment for request fields).
      this.store.defer(
        e.ready.then(() => {
          this.store.append({
            kind: 'decision',
            ts,
            captureId,
            session,
            signature: e.signature,
            action: result.action,
            reason: maskSecrets(String(result.reason ?? '')),
            ...(result.severity ? { severity: result.severity } : {}),
            ...(e.ctx?.requestType ? { requestType: e.ctx.requestType } : {}),
            ...(e.ctx?.target ? { target: maskSecrets(e.ctx.target) } : {}),
          })
        })
      )
    } catch {
      /* never throw */
    }
  }

  private async runEnrich(session: string, screen: string): Promise<PromptCaptureContext | undefined> {
    if (!this.enrich) return undefined
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        Promise.resolve().then(() => this.enrich!(session, screen)),
        new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), this.enrichTimeoutMs) }),
      ])
    } catch {
      return undefined
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** Waiting episode ended (prompt resolved / session left waiting). */
  resetEpisode(session: string): void {
    this.episodes.delete(session)
  }

  /** Session removed from monitoring → drop all its state. */
  forgetSession(session: string): void {
    this.episodes.delete(session)
  }

  /** Number of sessions with live episode state (tests / observability). */
  get trackedSessions(): number {
    return this.episodes.size
  }

  private episode(session: string): Episode {
    let ep = this.episodes.get(session)
    if (!ep) {
      ep = { byBlock: new Map(), decided: new Set(), unknownCount: 0, promptCount: 0, lastUnknownHash: null }
      if (this.episodes.size >= this.maxSessions) {
        const oldest = this.episodes.keys().next().value
        if (oldest !== undefined) this.episodes.delete(oldest)
      }
      this.episodes.set(session, ep)
    }
    return ep
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Reading + aggregation (used by `smon prompts stats|show`)
// ────────────────────────────────────────────────────────────────────────────

/** Read records from day files with date >= sinceDay (YYYY-MM-DD). Never throws. */
export function readPromptRecords(dir: string = defaultPromptCaptureDir(), sinceDay?: string): PromptRecord[] {
  const out: PromptRecord[] = []
  try {
    if (!existsSync(dir)) return out
    const files = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort()
    for (const f of files) {
      if (sinceDay && f.slice(0, 10) < sinceDay) continue
      let content = ''
      try { content = readFileSync(join(dir, f), 'utf-8') } catch { continue }
      for (const line of content.split('\n')) {
        if (!line.trim()) continue
        try { out.push(JSON.parse(line)) } catch { /* skip corrupt line */ }
      }
    }
  } catch {
    /* ignore */
  }
  return out
}

export interface PromptSignatureStats {
  signature: string
  count: number
  cliTypes: Record<string, number>
  screenClasses: Record<string, number>
  methods: Record<string, number>
  actions: Record<string, number>
  sessions: number
  firstTs: string
  lastTs: string
  skeleton: string
  lastBlock: string
}

export interface PromptStats {
  total: number
  cliTypes: Record<string, number>
  signatures: PromptSignatureStats[]
}

const inc = (m: Record<string, number>, k: string | undefined) => { const key = k || 'unknown'; m[key] = (m[key] ?? 0) + 1 }

/** Aggregate capture records by signature (most frequent first). Pure. */
export function aggregatePromptStats(
  records: PromptRecord[],
  filter: { cliType?: string; sinceTs?: string } = {}
): PromptStats {
  const captures = records.filter(
    (r): r is PromptCaptureRecord =>
      r.kind === 'capture' &&
      (!filter.cliType || (r.cliType ?? 'unknown') === filter.cliType) &&
      (!filter.sinceTs || r.ts >= filter.sinceTs)
  )
  const byCapture = new Map<string, PromptCaptureRecord>()
  const bySig = new Map<string, PromptSignatureStats & { _sessions: Set<string> }>()
  const cliTypes: Record<string, number> = {}
  for (const c of captures) {
    byCapture.set(c.captureId, c)
    inc(cliTypes, c.cliType)
    let s = bySig.get(c.signature)
    if (!s) {
      s = {
        signature: c.signature, count: 0, cliTypes: {}, screenClasses: {}, methods: {}, actions: {},
        sessions: 0, firstTs: c.ts, lastTs: c.ts, skeleton: c.skeleton, lastBlock: c.block, _sessions: new Set(),
      }
      bySig.set(c.signature, s)
    }
    s.count++
    inc(s.cliTypes, c.cliType)
    inc(s.screenClasses, c.screenClass)
    inc(s.methods, c.method)
    s._sessions.add(c.session)
    if (c.ts < s.firstTs) s.firstTs = c.ts
    if (c.ts >= s.lastTs) { s.lastTs = c.ts; s.lastBlock = c.block; s.skeleton = c.skeleton }
  }
  for (const r of records) {
    if (r.kind !== 'decision' || !byCapture.has(r.captureId)) continue
    const s = bySig.get(byCapture.get(r.captureId)!.signature)
    if (s) inc(s.actions, r.action)
  }
  const signatures = [...bySig.values()]
    .map(({ _sessions, ...s }) => ({ ...s, sessions: _sessions.size }))
    .sort((a, b) => b.count - a.count || (a.lastTs < b.lastTs ? 1 : -1))
  return { total: captures.length, cliTypes, signatures }
}
