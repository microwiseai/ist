/**
 * THE session-name normalizer for safety decisions (notify-only policy, marker
 * lookup, watch matching, inbox guard). Every alias that reaches the same tmux
 * pane must map to one canonical name, or a marker set for `worker` could be
 * bypassed by addressing `ist--worker` (basic-messenger resolves both to the
 * same pane).
 *
 *   'worker'              → 'worker'
 *   'ist--worker'         → 'worker'
 *   'logsession-worker'   → 'worker'
 *   '=ist--worker:'       → 'worker'   (tmux exact-match target)
 *   '=ist--worker:0.1'    → 'worker'   (window/pane suffix)
 *   '  ist--worker  '     → 'worker'
 */
const PREFIXES = ['ist--', 'logsession-']

export function normalizeSessionName(name: string): string {
  let s = String(name ?? '').trim()
  if (s.startsWith('=')) s = s.slice(1)
  const colon = s.indexOf(':')
  if (colon >= 0) s = s.slice(0, colon)
  // Strip ONE prefix: 'ist--ist--x' is the pane of a session literally named
  // 'ist--x', which is a different session from 'x'.
  for (const p of PREFIXES) {
    if (s.startsWith(p) && s.length > p.length) {
      s = s.slice(p.length)
      break
    }
  }
  return s
}
