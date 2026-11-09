/**
 * promptWindow — CLI-neutral prompt window extraction (passbook design v2 §3B.1-2).
 *
 * The window is NOT found by parsing any CLI's dialog layout. It is the bottom
 * region of the screen at wait start that differs from the session's last
 * non-waiting screen (the reference frame):
 *
 *   1. find the LAST point of shared history: the latest line of the current
 *      frame that ends a run of ≥ minRun consecutive (non-blank, normalized)
 *      lines also present consecutively in the reference frame (absorbs scrolling);
 *   2. everything after it, to the bottom of the screen, is the window.
 *
 * No reference / no shared run → the last `tailLines` lines (method 'tail').
 * Over `maxChars` → only the START is shortened; the end (options, reason,
 * footer) is always kept. Pure; no I/O.
 */
import { createHash } from 'crypto'

export interface PromptWindow {
  /** Window text (start-trimmed to maxChars; the end is always kept). */
  text: string
  /** Lines in the full (untrimmed) window. */
  lines: number
  /** Lines dropped from the start by the length limit. */
  omittedLines: number
  method: 'diff' | 'tail'
  /** Signature of the FULL window (same algorithm as sbot judge windowSignature). */
  hash: string
  /** The full, untrimmed window (for the ledger snapshot). */
  full: string
}

export interface ExtractWindowOptions {
  /** Default 8000. */
  maxChars?: number
  /** Fallback window size when there is no usable reference. Default 60. */
  tailLines?: number
  /** Minimum shared run (non-blank lines) that counts as history. Default 2. */
  minRun?: number
  /** Shown in the omission marker, e.g. the ledger snapshot path. */
  fullRef?: string
}

export const DEFAULT_WINDOW_MAX_CHARS = 8000

const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✻✽✶✳✢·]/g

/** Comparison form of one line: spinners/clock/durations masked, whitespace collapsed. */
export function normalizeLine(line: string): string {
  return line
    .replace(SPINNER, '')
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, '#time')
    .replace(/\b\d+(\.\d+)?s\b/g, '#dur')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Window signature. Identical to sbot `windowSignature` (judge/request.ts) so
 * both sides key caches / pendings on the same value.
 */
export function windowSignature(text: string): string {
  const norm = text
    .replace(SPINNER, '')
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, '#time')
    .replace(/\b\d+(\.\d+)?s\b/g, '#dur')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0)
    .join('\n')
  return 'sha256:' + createHash('sha256').update(norm).digest('hex')
}

/**
 * Judge answer-cache signature (owner v3, 2026-10-09). The WHOLE window
 * verbatim — option texts, their order, the CLI's reason phrase — with ONLY the
 * waiting command masked, so the same dialog for another passed command reuses
 * the judge's input, while a window whose options or wording differ misses.
 * The command is matched token by token across line wraps / box glyphs; if it
 * cannot be found the window is hashed unmasked (no cross-command reuse).
 */
export function promptCacheSignature(windowFull: string, command: string): string {
  const tokens = command.trim().split(/\s+/).filter(Boolean)
  let masked = windowFull
  if (tokens.length) {
    const re = new RegExp(tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s│┃|]+'), 'g')
    masked = windowFull.replace(re, '⟨cmd⟩')
  }
  return 'cache:sha256:' + createHash('sha256').update(masked).digest('hex')
}

function toLines(screen: string): string[] {
  const lines = screen.replace(/\r/g, '').split('\n').map((l) => l.replace(/\s+$/, ''))
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Index (in `cur`) of the last line of shared history, or -1. */
function lastSharedIndex(ref: string[], cur: string[], minRun: number): number {
  const r = ref.map(normalizeLine).map((l, i) => ({ l, i })).filter((x) => x.l)
  const c = cur.map(normalizeLine).map((l, i) => ({ l, i })).filter((x) => x.l)
  if (!r.length || !c.length) return -1
  const need = Math.min(minRun, r.length)
  // dp over non-blank lines: run[j][i] = length of the common run ending at c[j], r[i]
  let prev = new Uint16Array(r.length + 1)
  let best = -1
  for (let j = 0; j < c.length; j++) {
    const row = new Uint16Array(r.length + 1)
    let longest = 0
    for (let i = 0; i < r.length; i++) {
      if (c[j].l === r[i].l) {
        row[i + 1] = prev[i] + 1
        if (row[i + 1] > longest) longest = row[i + 1]
      }
    }
    if (longest >= need) best = c[j].i
    prev = row
  }
  return best
}

/** Keep whole lines from the end within maxChars; mark what was dropped. */
function trimStart(lines: string[], maxChars: number, fullRef?: string): { text: string; omitted: number } {
  const all = lines.join('\n')
  if (all.length <= maxChars) return { text: all, omitted: 0 }
  const kept: string[] = []
  let size = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const add = lines[i].length + 1
    if (size + add > maxChars && kept.length) break
    kept.unshift(lines[i].length > maxChars ? lines[i].slice(lines[i].length - maxChars) : lines[i])
    size += add
  }
  const omitted = lines.length - kept.length
  const marker = `[… ${omitted} lines omitted${fullRef ? ` — full: ${fullRef}` : ''}]`
  return { text: [marker, ...kept].join('\n'), omitted }
}

/**
 * Extract the prompt window from the current screen, given the session's last
 * non-waiting screen (`reference`, null when unknown).
 */
export function extractWindow(reference: string | null, current: string, opts: ExtractWindowOptions = {}): PromptWindow {
  const maxChars = opts.maxChars ?? DEFAULT_WINDOW_MAX_CHARS
  const tailLines = opts.tailLines ?? 60
  const cur = toLines(current)
  let start = -1
  let method: PromptWindow['method'] = 'tail'
  if (reference) {
    const at = lastSharedIndex(toLines(reference), cur, opts.minRun ?? 2)
    if (at >= 0 && at < cur.length - 1) {
      start = at + 1
      method = 'diff'
    }
  }
  if (start < 0) start = Math.max(0, cur.length - tailLines)
  const win = cur.slice(start)
  while (win.length && win[0].trim() === '') win.shift()
  const full = win.join('\n')
  const { text, omitted } = trimStart(win, maxChars, opts.fullRef)
  return { text, lines: win.length, omittedLines: omitted, method, hash: windowSignature(full), full }
}

/**
 * Is this window still the open prompt on `screen`? True when the window's
 * last non-blank lines (up to 40, normalized) are exactly the last non-blank
 * lines of the screen. Used right before typing anything (stray-input guard).
 */
export function windowStillOpen(window: { text?: string; full?: string }, screen: string): boolean {
  const src: string = window.full || window.text || ''
  const w = src.split('\n').map(normalizeLine).filter(Boolean)
    .filter((l: string) => !/^\[… \d+ lines omitted/.test(l))
  const s = toLines(screen).map(normalizeLine).filter(Boolean)
  if (!w.length || !s.length) return false
  const k = Math.min(40, w.length)
  if (s.length < k) return false
  for (let i = 1; i <= k; i++) if (w[w.length - i] !== s[s.length - i]) return false
  return true
}
