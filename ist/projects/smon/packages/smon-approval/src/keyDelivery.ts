/** Result of delivering approval keys via `imessenger key` (kept dependency-free so tests that mock ./actions.js still get the guard). */

/**
 * Why `imessenger key` refused to press the keys. These are NOT retried: the
 * screen is not what smon judged, so a human must look (escalate).
 *   'no-dialog'        exit 7 — no open permission/selection dialog (nothing sent)
 *   'expect-mismatch'  exit 8 — --expect text not on the focused/option line
 *                      (the confirming key was not sent)
 *   'no-option'        smon has no parsed option to press (never a blind '1')
 */
export interface KeyRefusal {
  refused: 'no-dialog' | 'expect-mismatch' | 'no-option'
  detail: string
}

/** true = keys delivered · false = transient failure (may retry) · KeyRefusal = escalate. */
export type KeyDelivery = boolean | KeyRefusal

export function isKeyRefusal(v: unknown): v is KeyRefusal {
  return typeof v === 'object' && v !== null && 'refused' in v
}
