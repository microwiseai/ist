/**
 * dialogCompleteness — is the WHOLE pending Bash command visible in the dialog?
 *
 * sbot's extractBashHeader (2.6.0 … 2.6.3) flags `truncated: true` when the
 * dialog body disagrees with the FIRST `● Bash(…)` header followed by
 * `⎿ Waiting…` in the captured screen. smon captures the pane plus 50 lines of
 * scrollback, and Claude Code v2.1.296 leaves stale `● Bash(…) / ⎿ Waiting…`
 * redraw artifacts there (an interrupted / re-rendered tool call). That stale
 * header becomes "the pending one", the cross-check fails, and a short command
 * fully visible in the dialog (`tmux kill-session -t lockdown-probe`) is routed
 * to a human as `truncated` (2026-10-10: 40 of 69 bash escalations).
 *
 * The dialog itself proves completeness, independent of any header:
 *
 *    Bash command                          ← title (nothing scrolled off above)
 *    <description>
 *   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌                 ← opening separator
 *    │ <command line>                      (or one un-guttered line)
 *    │ <command line>
 *   ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌                 ← closing separator
 *    This command requires approval        ← end marker (or, after a │ warning
 *                                            note, "Do you want to proceed?")
 *
 * When that frame is present and the text between the separators equals the
 * producer's target (whitespace-insensitive: wraps), the target is the whole
 * command. Anything else (no title, no closing separator, other text, a target
 * that differs) → false: the producer's flag stands. Pure; no I/O.
 */

const TITLE_RE = /^\s*Bash command(?:\s*[·•]\s*from the\s+.+?\s+agent)?(?:\s{2,}\d+ of \d+)?\s*$/i
const DASHED_RE = /^\s*╌{10,}\s*$/
// v2.1.296 puts a │ warning note (e.g. `cd` before git) after the closing
// separator and drops "This command requires approval" → "Do you want…" ends it.
const END_RE = /^\s*(?:This command requires approval\b|Do you want to proceed\?)/
/** Lines that belong to something other than this dialog's header area. */
const FOREIGN_RE = /^(?:●|\s{0,2}⎿)|^\s*─{10,}\s*$/
const GUTTER_RE = /^\s*│ ?/

/** How far a description / a note may sit between the frame parts. */
const MAX_DESCRIPTION_LINES = 6
const MAX_NOTE_LINES = 8

const squash = (s: string): string => s.replace(/\s+/g, '')

/**
 * The command text inside the LAST complete Bash dialog frame, or null when no
 * complete frame is on screen.
 */
export function dialogCommandText(screen: string): string | null {
  const lines = (screen ?? '').split('\n')
  let end = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (END_RE.test(lines[i])) { end = i; break }
  }
  if (end < 0) return null
  // closing separator: directly above, or above a short note (never crossing a title)
  let close = -1
  for (let i = end - 1; i >= 0 && i >= end - 1 - MAX_NOTE_LINES; i--) {
    if (DASHED_RE.test(lines[i])) { close = i; break }
    if (TITLE_RE.test(lines[i]) || FOREIGN_RE.test(lines[i])) return null
  }
  if (close < 0) return null
  let open = -1
  for (let i = close - 1; i >= 0; i--) {
    if (DASHED_RE.test(lines[i])) { open = i; break }
    if (TITLE_RE.test(lines[i]) || END_RE.test(lines[i]) || FOREIGN_RE.test(lines[i])) return null
  }
  if (open < 0) return null
  // title above the opening separator, only description lines in between
  let title = -1
  for (let i = open - 1; i >= 0 && i >= open - 1 - MAX_DESCRIPTION_LINES; i--) {
    if (TITLE_RE.test(lines[i])) { title = i; break }
    if (DASHED_RE.test(lines[i]) || END_RE.test(lines[i]) || FOREIGN_RE.test(lines[i])) return null
  }
  if (title < 0) return null
  const body = lines.slice(open + 1, close)
  if (!body.some((l) => l.trim() !== '')) return null
  return body.map((l) => (GUTTER_RE.test(l) ? l.replace(GUTTER_RE, '') : l.replace(/^ /, ''))).join('\n')
}

/**
 * true only when a complete dialog frame shows exactly `target` (modulo
 * whitespace, which screen wrapping changes) — i.e. nothing of the command is
 * hidden and a producer's `truncated` flag is a false positive.
 */
export function wholeCommandVisible(screen: string, target: string | undefined): boolean {
  if (!target || !target.trim()) return false
  const shown = dialogCommandText(screen)
  if (shown === null) return false
  return squash(shown) === squash(target)
}

/**
 * The approver's pre-gate step: a bash request the producer flagged
 * `truncated` whose whole command is visible in a complete dialog frame gets
 * `truncated: false`; everything else is returned unchanged.
 */
export function clearFalseTruncation<R extends { type?: string; target?: string }>(
  request: R,
  screen: string,
): { request: R; cleared: boolean } {
  const flagged = (request as R & { truncated?: boolean }).truncated === true
  if (request.type !== 'bash' || !flagged || !wholeCommandVisible(screen, request.target)) {
    return { request, cleared: false }
  }
  return { request: { ...request, truncated: false }, cleared: true }
}
