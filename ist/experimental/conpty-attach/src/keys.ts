/**
 * Key constants + detach-key detection.
 *
 * Detach default is Ctrl-] (0x1d, GS "group separator") — the same key telnet uses to escape to its
 * command prompt, so it's familiar and rarely consumed by interactive apps. Configurable via the
 * bridge's `detachByte` option (see R3 in the plan).
 */

/** Ctrl-] — default detach key. */
export const DETACH_CTRL_RBRACKET = 0x1d

/** Screen clear + cursor home (used to repaint on attach). */
export const VT_CLEAR_HOME = '\x1b[2J\x1b[H'

/**
 * Return true if `chunk` contains the detach byte. Raw stdin arrives as a Buffer (or string in
 * some fakes); we normalise to bytes so a multi-byte paste that happens to include the detach key
 * is still caught.
 */
export function containsDetach(chunk: Buffer | string, detachByte: number): boolean {
  const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
  return buf.includes(detachByte)
}
