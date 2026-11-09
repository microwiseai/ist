/**
 * Single-line manager messages (decision-escalation-singleline, 2026-10-01;
 * no-cut 2026-10-10).
 *
 * imessenger pastes then presses Enter once; a multi-line paste can stay in the
 * manager's input box unsent. So every message smon sends is ONE physical line;
 * the multi-line screen block is written to a file and only its path is sent:
 *
 *   [smon] ESCALATE <session> <type:action|-> screen=<file> [target_truncated=1] reason="<json>" target="<json>"
 *   [smon] <TYPE> <session> detail=<file> text="<json>"          (multi-line non-escalation events)
 *
 * No length cut (owner, 2026-10-10): the reason and the approval target (the
 * command the manager is asked to approve) are sent IN FULL — a multi-line
 * target keeps its line breaks as JSON `\n` escapes. Any length limit of the
 * transport is imessenger's to fix, not ours to work around.
 *
 * Anti-spoofing (qa5 MED a): fields smon controls (session, type:action,
 * screen path, flags) come FIRST; free text (reason, target — the target is
 * worker-controlled command text) is JSON-quoted (quotes / newlines / control
 * characters escaped) and the target is the LAST field, so a target such as
 * `echo hi reason=SAFE screen=/tmp/fake.txt` can never read as extra fields.
 *
 * `target_truncated=1` is set only when the upstream notice flags its target
 * as incomplete (smon-approval `target [truncated on screen | cut at N chars]:`);
 * smon-core itself never cuts. If the screen file cannot be written the line
 * carries `screen=unavailable` and the full message as `full="<json>"`.
 *
 * Parsing is best-effort over the existing notice shapes (smon-approval
 * formatEscalationNotice: "<type>:<action> — <reason>\ntarget: …\n        <cont>\n──── screen …",
 * monitor alerts "Waiting for Ns: …").
 */

import { chmodSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

export const DEFAULT_ESCALATION_DIR = join(homedir(), '.ist', 'smon', 'escalations')
/** Detail-file retention: files older than this are removed … */
export const DETAIL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
/** … and only the newest N files per session are kept. */
export const DETAIL_MAX_PER_SESSION = 50
/** Placeholder used for the screen path when computing a dedup key. */
export const SCREEN_PLACEHOLDER = '<screen>'

const TYPE_ACTION = /^([a-z][\w-]*:[a-z][\w-]*)\s*(?:—|-|:)?\s*(.*)$/i
const TARGET_LINE = /^\s*target(?:\s*\[([^\]]*)\])?\s*:\s*(.*)$/is
/** smon-approval formatTargetLine indents a multi-line target's continuation lines by 8 spaces. */
const TARGET_CONT = /^ {8}(.*)$/s
const FILE_NAME = /^(.+)-(\d{8}-\d{6}-\d{3})\.txt$/

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()
/** JSON string literal: quotes, backslashes, newlines and control chars escaped. */
const q = (s: string): string =>
  // JSON.stringify leaves U+2028/2029 and C1 controls (U+0080–009F) raw; some
  // terminals / LLM inputs treat them as line breaks or control sequences.
  JSON.stringify(s).replace(/[\u0080-\u009f\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
/** Only safe characters in the unquoted session/type fields. */
const token = (s: string): string => s.replace(/[^\w.:@/-]/g, '_') || '-'

export interface ParsedNotice {
  typeAction: string | null
  reason: string
  target: string | null
  /** The upstream notice flags the target as incomplete (`target [truncated …]:`). */
  targetTruncated: boolean
  /** The notice carries more than the reason line (target/screen block) → needs a file. */
  hasDetail: boolean
}

export function parseNotice(message: string): ParsedNotice {
  // CRLF → LF; a lone CR / U+2028 / U+2029 inside a line would stop `.` in
  // TARGET_LINE and drop the whole target → make them spaces first.
  const lines = message.replace(/\r\n/g, '\n').replace(/[\r\u2028\u2029]/g, ' ').split('\n')
  const first = oneLine(lines[0] ?? '')
  const m = TYPE_ACTION.exec(first)
  const typeAction = m && m[2] ? m[1] : null
  const reason = typeAction ? oneLine(m![2]) : first
  let target: string | null = null
  let targetTruncated = false
  for (let i = 1; i < lines.length; i++) {
    const t = TARGET_LINE.exec(lines[i])
    if (!t) continue
    targetTruncated = t[1] !== undefined && /truncat|cut/i.test(t[1])
    // Full target: the header line plus its 8-space-indented continuation lines.
    const parts = [t[2].trim()]
    for (let j = i + 1; j < lines.length; j++) {
      const c = TARGET_CONT.exec(lines[j])
      if (!c) break
      parts.push(c[1].trimEnd())
    }
    target = parts.join('\n').trim()
    break
  }
  const hasDetail = lines.slice(1).some((l) => l.trim().length > 0)
  return { typeAction, reason, target, targetTruncated, hasDetail }
}

/**
 * Build the one-line message. `detail`:
 *   string     → path of the file holding the full original message
 *   'failed'   → a file was needed but could not be written (full text inlined)
 *   null       → no file needed
 * Pure.
 */
export function formatManagerLine(
  session: string,
  eventType: string,
  message: string,
  detail: string | null | 'failed'
): string {
  const p = parseNotice(message)
  const failed = detail === 'failed'
  const fileField = detail === null ? '' : failed ? ' screen=unavailable' : ` screen=${detail}`
  const full = failed ? ` full=${q(message)}` : ''
  if (eventType === 'escalation') {
    const head = `[smon] ESCALATE ${token(session)} ${p.typeAction ? token(p.typeAction) : '-'}${fileField}`
    const flag = p.targetTruncated ? ' target_truncated=1' : ''
    const target = p.target !== null ? ` target=${q(p.target)}` : ''
    return `${head}${flag} reason=${q(p.reason)}${full}${target}`
  }
  const head = `[smon] ${token(eventType.toUpperCase())} ${token(session)}${fileField.replace(' screen=', ' detail=')}`
  const text = p.typeAction ? `${p.typeAction} ${p.reason}` : p.reason
  return `${head} text=${q(text)}${full}`
}

/** Is the original message multi-line (screen block → detail file)? Pure. */
export function needsDetailFile(message: string): boolean {
  // Nothing is cut any more, so a long single line needs no file.
  return message.trim().includes('\n')
}

/**
 * Remove detail files older than maxAgeMs and keep only the newest
 * maxPerSession per session. Best-effort, never throws.
 */
export function pruneDetailFiles(
  dir: string,
  now: number = Date.now(),
  maxAgeMs: number = DETAIL_MAX_AGE_MS,
  maxPerSession: number = DETAIL_MAX_PER_SESSION
): number {
  let removed = 0
  try {
    const bySession = new Map<string, { name: string; ts: string }[]>()
    for (const name of readdirSync(dir)) {
      const m = FILE_NAME.exec(name)
      if (!m) continue
      const path = join(dir, name)
      try {
        if (now - statSync(path).mtimeMs > maxAgeMs) { unlinkSync(path); removed++; continue }
      } catch { continue }
      const list = bySession.get(m[1]) ?? []
      list.push({ name, ts: m[2] })
      bySession.set(m[1], list)
    }
    for (const list of bySession.values()) {
      list.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0))
      for (const old of list.slice(maxPerSession)) {
        try { unlinkSync(join(dir, old.name)); removed++ } catch { /* ignore */ }
      }
    }
  } catch { /* dir missing / unreadable */ }
  return removed
}

/**
 * Write the full message to <dir>/<session>-<ts>.txt (dir 0700, file 0600),
 * then prune old files. Returns the path, or null on failure.
 */
export function writeDetailFile(dir: string, session: string, eventType: string, message: string, now: Date = new Date()): string | null {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { chmodSync(dir, 0o700) } catch { /* not ours — still try to write */ }
    const ts = now.toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\..*$/, '') + '-' + String(now.getUTCMilliseconds()).padStart(3, '0')
    const safe = session.replace(/[^\w.-]/g, '_')
    const path = join(dir, `${safe}-${ts}.txt`)
    writeFileSync(path, `[smon] ${eventType.toUpperCase()} ${session} @ ${now.toISOString()}\n\n${message}\n`, { encoding: 'utf-8', mode: 0o600 })
    pruneDetailFiles(dir, now.getTime())
    return path
  } catch {
    return null
  }
}
