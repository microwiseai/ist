/**
 * @ist/messenger-status - isSessionWaiting (server + screen guard)
 *
 * v0.4.0: fixes "send types into an open permission dialog".
 *
 * Old behaviour: getStatus() was read right after connect() resolved (on
 * WebSocket open), before the server's first `init` arrived, so the cache was
 * always empty and the check failed open ({waiting:false}) on every call.
 *
 * New behaviour:
 *  1. Server: wait (bounded) for the server's first status report, then read
 *     the cache. 'waiting' → confirmed against the screen (v0.4.1, see
 *     confirmServerWaiting): blocks unless the input box is visibly live.
 *  2. Screen: in every other case (idle/active, unknown, no status, timeout,
 *     connection failure) inspect the live bottom of the pane; an open dialog
 *     → block. Cheap, no network, no race.
 */

import { getConnectedClient, permissionHint } from './detector'
import { capturePaneRaw, detectDialogScreen } from './screen'
import { checkSessionLiveness, type SessionLiveness } from './liveness'
import type { WaitingState } from './types'

export interface WaitingCheckOptions {
  /**
   * Extra names the detection server may know the session by. The server keys
   * sessions by their IST name (e.g. "worker"), while callers usually pass the
   * tmux session (e.g. "ist--worker").
   */
  aliases?: string[]
  /** Max time to wait for the server's first status report (default 1500ms) */
  serverWaitMs?: number
  /** Max time for connect() (default 3000ms) */
  connectTimeoutMs?: number
  /** Skip the server step (screen check only) */
  skipServer?: boolean
  /**
   * Injected pane capture (tests). v0.5.0-beta.2: may return the raw `-e`
   * capture (ANSI kept) or plain text; both are judged by detectDialogScreen.
   */
  capture?: (tmuxSession: string) => Promise<string>
  /** Injected tmux liveness check (tests) */
  sessionCheck?: (tmuxSession: string) => Promise<SessionLiveness>
}

const DEFAULT_SERVER_WAIT_MS = 1500
const DEFAULT_CONNECT_TIMEOUT_MS = 3000
const POLL_MS = 50

/** v0.5.0: hint for reason 'startup-dialog' (Enter would confirm a default that ends the session) */
export const STARTUP_DIALOG_HINT =
  'A start-up confirmation is open and its default ends the session — answer it on screen; nothing was sent'
const hintFor = (session: string, reason?: string) =>
  reason === 'startup-dialog' ? STARTUP_DIALOG_HINT : permissionHint(session)

/** WaitingState.reason when the screen overrode a server 'waiting' (v0.4.1) */
export const SERVER_OVERRIDDEN = 'server-waiting-overridden'

/** WaitingState.reason when the tmux session no longer exists (v0.4.1-beta.1) */
export const SESSION_ENDED = 'session-ended'

const ENDED: WaitingState = {
  waiting: false,
  detail: 'ended',
  source: 'tmux',
  reason: SESSION_ENDED,
  hint: 'The tmux session no longer exists (the agent exited); start it again before sending',
}

type ServerAnswer = 'waiting' | 'not-waiting' | 'no-status' | 'error'

/**
 * Check if session is waiting for user input (permission / selection dialog).
 *
 * @param sessionName tmux session name (also used for the screen check)
 */
export async function isSessionWaiting(
  sessionName: string,
  options: WaitingCheckOptions = {}
): Promise<WaitingState> {
  const names = [sessionName, ...(options.aliases ?? [])].filter(
    (n, i, a) => !!n && a.indexOf(n) === i
  )
  // The hint names the session as the sender knows it: the first alias is its IST name ("worker")
  const shownName = options.aliases?.[0] || sessionName

  let server: ServerAnswer = 'error'
  const capture = options.capture ?? ((s: string) => capturePaneRaw(s))
  const sessionCheck = options.sessionCheck ?? ((s: string) => checkSessionLiveness(s))
  if (!options.skipServer) {
    server = await askServer(names, options)
    if (server === 'waiting') return confirmServerWaiting(sessionName, shownName, capture, sessionCheck)
  }

  // Fallback (no-status / error) and double guard (not-waiting)
  try {
    const text = await capture(sessionName)
    const det = detectDialogScreen(text, { session: sessionName })
    if (det.dialog) {
      return {
        waiting: true,
        detail: 'permission',
        hint: hintFor(shownName, det.reason),
        source: 'screen',
        reason: det.reason,
        ...(det.dimDisagree ? { dimDisagree: true as const } : {}),
      }
    }
  } catch {
    // Pane not capturable. A gone session is reported as ended; otherwise do
    // not block here — the send itself will fail on the same tmux target.
    if ((await sessionCheck(sessionName)) === 'missing') return { ...ENDED }
  }
  return { waiting: false, source: server === 'not-waiting' ? 'server' : 'screen' }
}

/**
 * v0.4.1: the server can report 'waiting' for a session that is idle or
 * working (it misreads input-box text as a dialog, or lags after a dialog was
 * answered). The live screen decides:
 *  - open dialog            → block
 *  - Claude's input box at the live bottom, no dialog → allow (a dialog
 *    replaces the input box, so none can be open)
 *  - capture failure and the tmux session is gone → not waiting, detail
 *    'ended' (v0.4.1-beta.1: the server keeps a stale 'waiting' for a dead
 *    session). A has-session timeout / tmux error is NOT ended → block.
 *  - anything else (unrecognised screen, capture failure) → block (fail closed)
 */
async function confirmServerWaiting(
  sessionName: string,
  shownName: string,
  capture: (s: string) => Promise<string>,
  sessionCheck: (s: string) => Promise<SessionLiveness>
): Promise<WaitingState> {
  const blocked: WaitingState = {
    waiting: true,
    detail: 'permission',
    hint: permissionHint(shownName),
    source: 'server',
  }
  let det
  try {
    det = detectDialogScreen(await capture(sessionName), { session: sessionName })
  } catch {
    // A dead session cannot be captured: check before failing closed
    if ((await sessionCheck(sessionName)) === 'missing') return { ...ENDED }
    return blocked
  }
  if (det.dialog) {
    return {
      ...blocked,
      reason: det.reason,
      hint: hintFor(shownName, det.reason),
      ...(det.dimDisagree ? { dimDisagree: true as const } : {}),
    }
  }
  if (det.inputBox) return { waiting: false, source: 'screen', reason: SERVER_OVERRIDDEN }
  return blocked
}

async function askServer(names: string[], options: WaitingCheckOptions): Promise<ServerAnswer> {
  const serverWaitMs = options.serverWaitMs ?? DEFAULT_SERVER_WAIT_MS
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  try {
    const c = await withTimeout(getConnectedClient(), connectTimeoutMs)
    if (!c) return 'error'

    const lookup = () => {
      for (const n of names) {
        const st = c.getStatus(n)
        if (st) return st
      }
      return undefined
    }
    const cacheSize = (): number => {
      try {
        return typeof c.getAllStatuses === 'function' ? c.getAllStatuses().size : 0
      } catch {
        return 0
      }
    }

    // Wait for the first status report: either our session shows up, or the
    // server's initial snapshot (`init`) has filled the cache without it.
    const deadline = Date.now() + serverWaitMs
    let status = lookup()
    while (!status && cacheSize() === 0 && Date.now() < deadline) {
      await sleep(POLL_MS)
      status = lookup()
    }

    if (!status || !status.primary || status.primary === 'unknown') return 'no-status'
    return status.primary === 'waiting' ? 'waiting' : 'not-waiting'
  } catch {
    return 'error'
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      }
    )
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
