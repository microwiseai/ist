/**
 * @ist/messenger-status - Session liveness (v0.4.1-beta.1)
 *
 * The detection server can keep reporting 'waiting' for a session whose tmux
 * session is gone (e.g. Enter confirmed "No, exit" in the folder-trust dialog
 * and Claude quit). isSessionWaiting cross-checks with tmux through
 * @ist/terminal-backend so a dead session is reported as ended, not waiting.
 *
 * A timeout or any tmux failure other than "not there" is NOT "ended":
 *   has-session true                    → 'exists'
 *   has-session false, list-sessions OK → name listed ? 'exists' : 'missing'
 *     (list-sessions with throwOnError: "no server running" → [] → 'missing')
 *   list-sessions throws (timeout, permission denied, no tmux …) → 'unknown'
 *   ConPTY: supervisor not reachable (not auto-started, M10) → 'missing'
 * has-session alone cannot tell (the backend maps every failure, incl. a
 * timeout, to false — cf. send-retry checkSession).
 */

import type { ITerminalBackend } from '@ist/terminal-backend'
import { readBackend, dropReadBackend, isDaemonUnreachable, BACKEND_CALL_TIMEOUT_MS } from './backend'

export type SessionLiveness = 'exists' | 'missing' | 'unknown'

/** Time limit for one tmux call (same as send-retry TMUX_CALL_TIMEOUT_MS) */
export const LIVENESS_TMUX_TIMEOUT_MS = BACKEND_CALL_TIMEOUT_MS

/** Does the tmux session `name` (exact) still exist? */
export async function checkSessionLiveness(
  name: string,
  getBackend: () => Promise<ITerminalBackend> = readBackend
): Promise<SessionLiveness> {
  let b: ITerminalBackend | undefined
  try {
    b = await getBackend()
    if (await b.hasSession({ session: name })) return 'exists'
    const sessions = await b.listSessions({ throwOnError: true })
    return sessions.some((s) => s.name === name) ? 'exists' : 'missing'
  } catch (err) {
    // M10: ConPTY supervisor not reachable (never auto-started for a read) = no sessions
    if (!isDaemonUnreachable(err)) return 'unknown'
    if (b) dropReadBackend(b)
    return 'missing'
  }
}
