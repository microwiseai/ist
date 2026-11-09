/**
 * Terminal-side auth pre-check for `detector-agent start|restart` (S4).
 *
 * Mirrors MultiSessionAgent's startup gate (login uid present, token present and
 * not expired, token uid == login uid) so the user sees the re-login message in
 * the terminal instead of only in the daemon log. Returns the error lines to
 * print, or null when the daemon may be launched.
 */

import { getLoggedInUserId, getToken } from './config.js'
import { resolveAuth, authFatalMessage, tokenSource } from './auth.js'

export function preflightAuth(): string[] | null {
  const loginUid = getLoggedInUserId()
  if (!loginUid) return authFatalMessage('missing', tokenSource(), 'not-started')
  const state = resolveAuth(getToken)
  if (!state.ok) return authFatalMessage(state.reason, state.source, 'not-started')
  if (state.uid && state.uid !== loginUid) return authFatalMessage('mismatch', state.source, 'not-started')
  return null
}
