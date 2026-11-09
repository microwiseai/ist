/**
 * @ist/messenger-status - shared terminal backend for READ calls (v0.5.0)
 *
 * messenger/basic tmux convention: no prefix, exact match, `-t =<name>`.
 * tmux keeps prefix '' (Linux argv unchanged): callers pass the full tmux
 * session name ("ist--m1"). ConPTY uses the backend default prefix 'ist--':
 * resolveName maps "m1" → "ist--m1" and leaves "ist--m1" as is, so either
 * form works (same as send-retry).
 *
 * M10 (win-integration, owner decision 11/04 (가)): status only READS, so on
 * ConPTY it never boots a supervisor (autoStartDaemon: false). One production
 * supervisor pipe (IST_SUPERVISOR_PIPE or the default) — no per-session pipe
 * lookup. "Daemon not reachable" means: no sessions.
 */

import type { ITerminalBackend } from '@ist/terminal-backend'

/** Time limit for one backend call (same as send-retry TMUX_CALL_TIMEOUT_MS) */
export const BACKEND_CALL_TIMEOUT_MS = 2000

let backendP: Promise<ITerminalBackend> | undefined

export function readBackend(): Promise<ITerminalBackend> {
  if (!backendP) {
    const p = import('@ist/terminal-backend').then(({ pickBackend }) =>
      pickBackend({
        tmux: {
          prefix: '',
          exactMatch: true,
          quoteTarget: false,
          hasSessionRedirect: false,
          timeoutMs: BACKEND_CALL_TIMEOUT_MS,
        },
        conpty: { prefix: 'ist--', autoStartDaemon: false },
      })
    )
    backendP = p
    // cache only a successful load
    p.catch(() => {
      if (backendP === p) backendP = undefined
    })
  }
  return backendP
}

/**
 * ConPtyBackend caches its (failed) daemon connection for the life of the
 * instance, so after a "daemon not reachable" error the cached backend is
 * dropped — a supervisor started later is then seen (send-retry dropBackend).
 * Only drops `b` if it is still the cached one.
 */
export function dropReadBackend(b: ITerminalBackend): void {
  const cur = backendP
  void cur?.then(
    (x) => {
      if (x === b && backendP === cur) backendP = undefined
    },
    () => {}
  )
}

/**
 * M10: the ConPTY supervisor is not running / not reachable on the pipe
 * (the ConPTY equivalent of tmux "no server running") → no sessions.
 * Same text the backend itself matches (ConPtyBackend NO_DAEMON_RE, 0.5.1).
 */
export function isDaemonUnreachable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /ConPTY daemon (not reachable|did not become reachable)/.test(msg)
}
