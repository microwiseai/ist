/**
 * Re-check the dialog right before key/approve/approve-key press anything.
 *
 * The open-dialog guard (isSessionWaiting: detector server, then screen) can take ~1.5s. In
 * that window the dialog may close (another approver or a human answered it) — the keys then
 * land in the input box as a chat message ('1' + Enter, seen 2026-10-20) — or a DIFFERENT
 * dialog may open, which the keys would answer instead.
 *
 * So: capture the screen when the command starts (before the guard), and right before the
 * first key capture twice more (~50ms apart). Every re-capture must still show a dialog, and
 * when the start screen had a recognizable dialog, the same one (same fingerprint).
 *
 * When the start screen shows no dialog the screen patterns can't see (e.g. a codex prompt
 * the server reports as waiting), the re-check is skipped and the guard decides alone, as before.
 */

import { createHash } from 'crypto'

export interface ScreenDeps {
  capture(): Promise<string>
  detectDialog(pane: string): boolean
  sleep(ms: number): Promise<void>
}

export type RecheckResult =
  /** still a dialog, same fingerprint (or no fingerprint to compare) */
  | { result: 'same'; pane: string }
  /** no dialog any more (or the re-capture failed) */
  | { result: 'closed'; pane: string | null }
  /** a dialog, but not the one seen at the start */
  | { result: 'changed'; pane: string }
  /** start screen had no recognizable dialog: nothing to compare */
  | { result: 'skipped'; pane: null }

export const RECHECKS = 2
export const RECHECK_INTERVAL_MS = 50

const RULE_RE = /^[\s│┃]*[─━]{10,}/
const OPTION_RE = /^(?:[❯›>]\s*)?(\d+)[.)]\s+\S/
const TAIL_LINES = 40
const HEAD_MAX = 20

function clean(line: string): string {
  return line.replace(/^[\s│┃|]+/, '').replace(/[\s│┃|]+$/, '')
}

/**
 * Fingerprint of the dialog at the bottom of the pane: the lines from the last rule above the
 * question down to the question (e.g. "Bash command" / the command block / "Do you want to
 * proceed?") plus the numbered option texts, with the cursor (❯/›) removed so moving the
 * focus does not change it. 12 hex chars, or null when no numbered options are found.
 */
export function dialogFingerprint(pane: string): string | null {
  const lines = pane.replace(/\s+$/, '').split('\n').slice(-TAIL_LINES)
  const cleaned = lines.map(clean)
  const optIdx = cleaned.map((l, i) => (OPTION_RE.test(l) ? i : -1)).filter((i) => i >= 0)
  if (optIdx.length === 0) return null
  const first = optIdx[0]
  // question: the last non-empty line above the first option
  let q = first - 1
  while (q >= 0 && cleaned[q] === '') q--
  // region start: the last rule above the question (bounded)
  let start = Math.max(0, q - HEAD_MAX)
  for (let i = q - 1; i >= Math.max(0, q - HEAD_MAX); i--) {
    if (RULE_RE.test(lines[i])) { start = i + 1; break }
  }
  const head = cleaned.slice(start, q + 1).filter((l) => l !== '' && !/^[╌┄┈-]{10,}$/.test(l))
  const options = optIdx.map((i) => cleaned[i].replace(/^[❯›>]\s*/, '').replace(/\s+/g, ' '))
  const norm = [...head.map((l) => l.replace(/\s+/g, ' ')), '--', ...options].join('\n')
  return createHash('sha256').update(norm, 'utf-8').digest('hex').slice(0, 12)
}

export const STABLE_TRIES = 10
export const STABLE_INTERVAL_MS = 100

/**
 * Start screen after taking the input lock: capture until two consecutive captures are equal
 * (another actor may have just pressed keys and the TUI is redrawing), at most STABLE_TRIES
 * captures; then the last one. null if capturing fails.
 */
export async function stableCapture(deps: ScreenDeps): Promise<{ pane: string | null; captures: number }> {
  let prev: string | null = null
  let n = 0
  try {
    for (; n < STABLE_TRIES; ) {
      if (n > 0) await deps.sleep(STABLE_INTERVAL_MS)
      const pane = await deps.capture()
      n++
      if (prev !== null && pane === prev) return { pane, captures: n }
      prev = pane
    }
  } catch {
    return { pane: null, captures: n }
  }
  return { pane: prev, captures: n }
}

export type CleanupResult = 'removed' | 'skipped-mixed' | 'none'
export const CLEANUP_DELAY_MS = 300

/**
 * After pressing literal text (e.g. '1') into a dialog: if the dialog was already gone and the
 * input box now holds EXACTLY that text, delete it with BSpace × its length. If the box holds
 * the text mixed with something else (a human typing), leave it alone.
 */
export async function cleanupLeftover(
  pressed: string,
  deps: ScreenDeps & { boxText(pane: string): string | null; backspace(n: number): Promise<void> }
): Promise<CleanupResult> {
  await deps.sleep(CLEANUP_DELAY_MS)
  let pane: string
  try { pane = await deps.capture() } catch { return 'none' }
  if (deps.detectDialog(pane)) return 'none' // the key went to a dialog (or a new one is up)
  const raw = deps.boxText(pane)
  if (raw == null) return 'none'
  const box = raw.split('\n').map((l) => l.replace(/^\s*[❯›>]\s?/, '').trim()).join('\n').trim()
  if (box === pressed) {
    await deps.backspace([...pressed].length)
    return 'removed'
  }
  return box.includes(pressed) ? 'skipped-mixed' : 'none'
}

/** Re-check against the start screen (`baseline`, null if it could not be captured). */
export async function recheckDialog(baseline: string | null, deps: ScreenDeps): Promise<RecheckResult> {
  if (baseline == null || !deps.detectDialog(baseline)) return { result: 'skipped', pane: null }
  const fp0 = dialogFingerprint(baseline)
  let pane = ''
  for (let i = 0; i < RECHECKS; i++) {
    if (i > 0) await deps.sleep(RECHECK_INTERVAL_MS)
    try {
      pane = await deps.capture()
    } catch {
      return { result: 'closed', pane: null } // cannot confirm → do not press
    }
    if (!deps.detectDialog(pane)) return { result: 'closed', pane }
    if (fp0 !== null && dialogFingerprint(pane) !== fp0) return { result: 'changed', pane }
  }
  return { result: 'same', pane }
}
