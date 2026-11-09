/**
 * Screen-text rules. Matching is done on PLAIN text (tmux-style: spaces are spaces).
 * io.capture should already return plain text (terminal-backend `.text`); normalizeScreen is a
 * defensive pass so a stray ANSI capture cannot break space-containing patterns.
 */

/**
 * A numbered selection line with a cursor marker: `❯ 1. Yes`, `› 2) No`, and Windows claude's
 * `> 1. Yes` (often `>` + NBSP). Position-limited to just before a number + `.`/`)` so a user
 * line echoed as `> ...` in the conversation, or a survey like `1: Bad 2: Fine`, does not count.
 */
export const SELECTION_LINE = /^\s*[❯›>]\s*\d+[.)]\s/m

/** True when the (normalized) screen shows a numbered selection with a cursor marker. */
export function hasNumberedSelection(screen: string): boolean {
  return SELECTION_LINE.test(normalizeScreen(screen))
}

const ESC = '\u001b'
// CSI n C (cursor forward) → n spaces, which is what the cells look like on screen.
const CURSOR_FORWARD = new RegExp(`${ESC}\\[(\\d*)C`, 'g')
// Remaining CSI sequences, OSC sequences (BEL or ST terminated), and 2-char escapes.
const OTHER_ESCAPES = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^\u0007${ESC}]*(?:\u0007|${ESC}\\\\)|${ESC}[@-Z\\\\-_]`,
  'g'
)

/** Plain-text form used for matching: ANSI removed (ESC[nC → n spaces), NBSP → space, CRLF → LF. */
export function normalizeScreen(screen: string): string {
  return screen
    .replace(CURSOR_FORWARD, (_m, n: string) => ' '.repeat(n === '' ? 1 : Number(n)))
    .replace(OTHER_ESCAPES, '')
    .replace(/ /g, ' ')
    .replace(/\r\n?/g, '\n')
}
