/**
 * Pre-send guard: refuse to type into a session that is waiting on a
 * permission / selection dialog. Typing there is dangerous — the trailing
 * Enter confirms the focused option (e.g. "❯ 1. Yes").
 */

/** Exit code for "target waiting for permission" (documented in --help) */
export const EXIT_REJECTED_WAITING = 5

export interface WaitingLike {
  waiting: boolean
  detail?: string
  hint?: string
  source?: string
  reason?: string
}

export type WaitingChecker = (
  tmuxSession: string,
  options?: { aliases?: string[] }
) => Promise<WaitingLike>

export interface GuardResult {
  allowed: boolean
  exitCode?: number
  messages: string[]
  /**
   * Dialog state seen by the check (for the event log): true = waiting on a
   * dialog, false = not waiting, null = not checked (--force) or the check threw.
   * Note: messenger-status reports an uncapturable pane as not-waiting, so
   * false can also mean "could not tell".
   */
  dialog: boolean | null
  /** messenger-status ≥0.4.1 detail 'ended': the tmux session no longer exists (exit 1, no-session) */
  ended?: true
  /** WaitingState.source / reason of a refusal (event log guardSource / guardReason) */
  source?: string
  reason?: string
}

/** Exit code for "session not found / ended" (same as an unknown session) */
export const EXIT_SESSION_ENDED = 1

function endedResult(target: string, state: WaitingLike, verb: string): GuardResult {
  const messages = [`Cannot ${verb}: session '${target}' no longer exists (the agent exited); nothing sent`]
  if (state.hint) messages.push(`  ${state.hint}`)
  return { allowed: false, exitCode: EXIT_SESSION_ENDED, messages, dialog: false, ended: true }
}

/**
 * @param target  name the user typed
 * @param session resolved session ({ name, tmuxSession })
 */
export async function checkSendAllowed(
  target: string,
  session: { name: string; tmuxSession: string },
  isSessionWaiting: WaitingChecker
): Promise<GuardResult> {
  // The detection server keys sessions by IST name, tmux uses the prefixed one
  const state = await isSessionWaiting(session.tmuxSession, { aliases: [session.name] })
  if (!state.waiting && state.detail === 'ended') return endedResult(target, state, 'send')
  if (!state.waiting) return { allowed: true, messages: [], dialog: false }

  const via = state.source ? ` (${state.source}${state.reason ? `: ${state.reason}` : ''})` : ''
  const messages = [state.reason === 'startup-dialog'
    ? `Cannot send: session '${target}' shows a start-up confirmation whose default ends the session${via}`
    : `Cannot send: session '${target}' is waiting for ${state.detail || 'input'}${via}`]
  if (state.hint) messages.push(`  ${state.hint}`)
  return {
    allowed: false, exitCode: EXIT_REJECTED_WAITING, messages, dialog: true,
    ...(state.source ? { source: state.source } : {}), ...(state.reason ? { reason: state.reason } : {}),
  }
}

/** Exit code for "no open dialog — approval keys not sent" (documented in --help) */
export const EXIT_NO_DIALOG = 7

/**
 * Pre-approve guard — the inverse of checkSendAllowed. `approve` / `approve-key`
 * may only press keys when a permission/selection dialog is CONFIRMED open by
 * the same detector `send` uses. Otherwise the keystroke ('1' + Enter, 'y', …)
 * would land in the normal input box as a message.
 *
 * Fail-closed: a detector error, or an undetermined state (the detector reports
 * capture failures as not-waiting), refuses.
 */
export async function checkApproveAllowed(
  target: string,
  session: { name: string; tmuxSession: string },
  isSessionWaiting: WaitingChecker,
  verb = 'approve',
  opts: { refuseStartup?: boolean } = {}
): Promise<GuardResult> {
  let state: WaitingLike
  try {
    state = await isSessionWaiting(session.tmuxSession, { aliases: [session.name] })
  } catch (e) {
    return {
      allowed: false,
      exitCode: EXIT_NO_DIALOG,
      dialog: null,
      messages: [
        `Cannot ${verb}: dialog state of session '${target}' could not be determined (${e instanceof Error ? e.message : String(e)}); no keys sent`,
        '  Use --force to send anyway',
      ],
    }
  }
  if (state.waiting && opts.refuseStartup && state.reason === 'startup-dialog') {
    // Unnumbered start-up menu whose focused default ends the session: a digit / Enter would
    // confirm that default. approve / approve-key refuse; `key ... --expect "<option>"` still works.
    const messages = [`Cannot ${verb}: session '${target}' shows a start-up confirmation whose default ends the session; no keys sent`]
    if (state.hint) messages.push(`  ${state.hint}`)
    messages.push(`  Read the options and use: imessenger key ${target} Down Enter --expect "<option text>"`)
    return { allowed: false, exitCode: EXIT_NO_DIALOG, messages, dialog: true, source: state.source, reason: 'startup-dialog' }
  }
  if (state.waiting) return { allowed: true, messages: [], dialog: true }
  if (state.detail === 'ended') return endedResult(target, state, verb)

  const via = state.source ? ` (${state.source})` : ''
  return {
    allowed: false,
    exitCode: EXIT_NO_DIALOG,
    dialog: false,
    messages: [
      `Cannot ${verb}: no open permission/selection dialog detected in session '${target}'${via}; no keys sent`,
      '  The dialog may already be closed. Use --force to send anyway',
    ],
  }
}

/**
 * Run `sendKeys` only if the approve guard allows it (or `force` is set).
 * Keys are never sent when the result is not allowed.
 */
export async function approveGuarded(
  target: string,
  session: { name: string; tmuxSession: string },
  isSessionWaiting: WaitingChecker,
  sendKeys: () => Promise<void>,
  options: { force?: boolean; verb?: string; refuseStartup?: boolean } = {}
): Promise<GuardResult> {
  const guard: GuardResult = options.force
    ? { allowed: true, messages: [], dialog: null }
    : await checkApproveAllowed(target, session, isSessionWaiting, options.verb, { refuseStartup: options.refuseStartup })
  if (guard.allowed) await sendKeys()
  return guard
}
