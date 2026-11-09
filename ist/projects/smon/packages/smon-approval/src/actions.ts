/**
 * Session approval/rejection actions
 *
 * Approval keys go through `imessenger key` (messenger-cli ≥ 0.6.0; the old
 * `approve` / `approve-key` subcommands are deprecated). Reject = `imessenger
 * key <s> Escape` (tmux Escape only when imessenger is not installed).
 *
 * Sender attribution (messenger event log): every imessenger call carries
 * env IST_MESSENGER_FROM=<from> and IST_MESSENGER_CALLER=smon-approval. NO
 * `--from` flag: messenger-cli 0.6.x accepts --from on `send` only and rejects
 * it elsewhere ("Unsupported option: --from — nothing sent", exit 1). Old CLIs
 * ignore the env, new ones read it → deploy order does not matter.
 */

import { execSync, execFileSync } from 'child_process'

import { type KeyDelivery } from './keyDelivery.js'
export { isKeyRefusal, type KeyRefusal, type KeyDelivery } from './keyDelivery.js'

/** IST_MESSENGER_CALLER value for every imessenger call made here. */
export const MESSENGER_CALLER = 'smon-approval'
/** Sender used when neither the call nor setMessengerFrom() names one. */
export const DEFAULT_MESSENGER_FROM = 'smon'

let defaultFrom = DEFAULT_MESSENGER_FROM

/**
 * Process-wide sender for imessenger calls that are not given one per call
 * (e.g. `smon:<watch>`, or `smon:<manager>` for a self-watch). Empty/undefined
 * resets to 'smon'.
 */
export function setMessengerFrom(from: string | undefined): void {
  defaultFrom = from && from.trim() ? from.trim() : DEFAULT_MESSENGER_FROM
}

export function getMessengerFrom(): string {
  return defaultFrom
}

/** Child env for an imessenger call: sender + caller set, nothing else changed. */
export function messengerEnv(from?: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    IST_MESSENGER_FROM: from && from.trim() ? from.trim() : defaultFrom,
    IST_MESSENGER_CALLER: MESSENGER_CALLER,
  }
}

/** Longest --expect text passed (a substring check; long labels may wrap on screen). */
const EXPECT_MAX = 60

function expectArg(text: string | undefined): string[] {
  const t = (text ?? '').replace(/\s+/g, ' ').trim().slice(0, EXPECT_MAX).trim()
  return t ? ['--expect', t] : []
}

/** Run `imessenger key <s> <keys...> [--expect t]`, mapping exit 7/8 to a refusal. */
function runKey(session: string, keys: string[], expectText?: string, from?: string): KeyDelivery {
  const args = ['key', session.replace(/^ist--/, ''), ...keys, ...expectArg(expectText)]
  try {
    execFileSync('imessenger', args, { encoding: 'utf-8', stdio: 'pipe', env: messengerEnv(from) })
    return true
  } catch (error: any) {
    const stderr = String(error?.stderr ?? '').trim()
    const detail = stderr || String(error?.message || error)
    if (error?.status === 7) return { refused: 'no-dialog', detail: `imessenger key: no open dialog (exit 7)${stderr ? ` — ${stderr}` : ''}` }
    if (error?.status === 8) return { refused: 'expect-mismatch', detail: `imessenger key: screen does not match "${expectText ?? ''}" (exit 8)${stderr ? ` — ${stderr}` : ''}` }
    console.error(`[actions] imessenger ${args.join(' ')} failed: ${detail}`)
    return false
  }
}

/**
 * Approve a session's permission request on a numbered menu (Claude Code):
 * `imessenger key <s> N [--expect "<label>"]`.
 *
 * Claude Code's select picks AND confirms on the digit alone, so no Enter is
 * sent (the old `approve <s> N` pasted N + Enter; the Enter landed in the empty
 * input box afterwards — same result). `expectLabel` is option N's text as
 * parsed from the screen: if the live dialog's "N." line does not contain it,
 * imessenger presses nothing (exit 8 → escalate).
 *
 * @param optionIndex 1-based option from the parsed prompt structure. Required:
 *   without it nothing is sent (no blind '1'; returns a 'no-option' refusal).
 * @param from IST_MESSENGER_FROM for this call (default: setMessengerFrom / 'smon').
 */
export function approveSession(session: string, optionIndex?: number, expectLabel?: string, from?: string): KeyDelivery {
  if (optionIndex == null || !Number.isInteger(optionIndex) || optionIndex < 1) {
    return { refused: 'no-option', detail: 'no parsed menu option to press (smon never presses a blind 1)' }
  }
  return runKey(session, [String(optionIndex)], expectLabel, from)
}

/**
 * A concrete approval keystroke to deliver (from a CLI adapter's ApprovalKey).
 */
export interface ApprovalKeystroke {
  /** Literal key(s) or a tmux key name (see `named`). */
  keys: string
  /** Append Enter after `keys`. */
  sendEnter: boolean
  /** Deliver `keys` as a tmux key NAME (e.g. 'Escape') rather than literal text. */
  named: boolean
  /** Optional on-screen option text for `imessenger key --expect`. */
  expect?: string
}

/** tmux key names `imessenger key` treats as keys (anything else is literal text). */
const TMUX_KEY_NAME = /^(Up|Down|Left|Right|Enter|Escape|Tab|BTab|BSpace|Space|Home|End|PageUp|PageDown|Delete|F([1-9]|1[0-2])|[CMS]-.+)$/i

/**
 * Approve by delivering an explicit adapter keystroke via `imessenger key`
 * (e.g. codex: raw 'y', no Enter). `named` keys are tmux key names (imessenger
 * presses them as keys); literal keys are typed as text. A literal that would
 * be read as a key name (e.g. the text "Enter") cannot be expressed → false.
 */
export function approveWithKey(session: string, key: ApprovalKeystroke, from?: string): KeyDelivery {
  if (!key.keys) return false
  if (key.named && !TMUX_KEY_NAME.test(key.keys)) {
    console.error(`[actions] approve-key ${session}: '${key.keys}' is not a tmux key name — not sent`)
    return false
  }
  if (!key.named && TMUX_KEY_NAME.test(key.keys)) {
    console.error(`[actions] approve-key ${session}: literal '${key.keys}' would be read as a key name — not sent`)
    return false
  }
  return runKey(session, key.sendEnter ? [key.keys, 'Enter'] : [key.keys], key.expect, from)
}

// ─── Responder transport (passbook design v2 §3A.5) ─────────

function tmuxTarget(session: string): string {
  return `=${session.startsWith('ist--') ? session : `ist--${session}`}:`
}

/**
 * Current screen (wrapped lines joined, 300 lines of history), or null.
 */
export function captureSession(session: string): string | null {
  try {
    return execFileSync('tmux', ['capture-pane', '-p', '-J', '-S', '-300', '-t', tmuxTarget(session)], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return null
  }
}

let intoPromptSupport: boolean | undefined

/**
 * Does the installed imessenger support `send --into-prompt` (answering a
 * session that is waiting for permission)? Probed once from `imessenger send
 * --help`. Until msg-mgr ships it, plain `send` refuses a waiting session
 * (exit 5), so the Responder escalates instead of typing (owner v3, 2026-10-09).
 */
export function imessengerSupportsIntoPrompt(): boolean {
  if (intoPromptSupport !== undefined) return intoPromptSupport
  try {
    const help = execFileSync('imessenger', ['send', '--help'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
    intoPromptSupport = /--into-prompt\b/.test(help)
  } catch (error: any) {
    const out = `${error?.stdout ?? ''}${error?.stderr ?? ''}`
    intoPromptSupport = /--into-prompt\b/.test(out)
  }
  return intoPromptSupport
}

/**
 * Deliver text to a session:
 *   mode 'prompt'  — answer an open prompt: `imessenger send --into-prompt [--no-enter] <s> <text>`
 *   mode 'message' — a normal message (e.g. the reply after cancel): `imessenger send <s> <text>`
 */
export function sendToSession(session: string, text: string, enter: boolean, mode: 'prompt' | 'message' = 'prompt'): boolean {
  const name = session.replace(/^ist--/, '')
  const args = mode === 'prompt'
    ? ['send', '--into-prompt', ...(enter ? [] : ['--no-enter']), name, text]
    : ['send', name, text]
  try {
    execFileSync('imessenger', args, { stdio: 'pipe', env: messengerEnv() })
    return true
  } catch (error: any) {
    console.error(`[actions] Failed to send to ${session}: ${error?.message || error}`)
    return false
  }
}

/** Leave the prompt (imessenger cancel = Escape, CLI-neutral entry point). */
export function cancelSession(session: string): boolean {
  try {
    execFileSync('imessenger', ['cancel', session.replace(/^ist--/, '')], { stdio: 'pipe', env: messengerEnv() })
    return true
  } catch (error: any) {
    console.error(`[actions] Failed to cancel ${session}: ${error?.message || error}`)
    return false
  }
}

/** Default Responder transport. */
export const defaultResponderTransport = {
  send: sendToSession,
  cancel: cancelSession,
  capture: captureSession,
  supportsPromptInput: imessengerSupportsIntoPrompt,
}

/**
 * Reject a session's permission request: `imessenger key <s> Escape` (logged
 * with the sender env like approvals).
 *
 * `key` (not `cancel`) on purpose: it presses Escape only while a dialog is
 * open. If the dialog is already gone (exit 7) nothing is sent and false is
 * returned — an Escape then would interrupt the session's running work.
 *
 * Failure behaviour:
 *   - exit 7 (no dialog) / other imessenger errors → false, NO tmux fallback
 *     (an unrecorded raw Escape is exactly what this change removes).
 *   - imessenger not installed (ENOENT) → legacy `tmux send-keys Escape`
 *     (unrecorded; logged), as before this change.
 */
export function rejectSession(session: string, from?: string): boolean {
  const name = session.replace(/^ist--/, '')
  try {
    execFileSync('imessenger', ['key', name, 'Escape'], { encoding: 'utf-8', stdio: 'pipe', env: messengerEnv(from) })
    return true
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      const stderr = String(error?.stderr ?? '').trim()
      const why = error?.status === 7 ? 'no open dialog (exit 7), Escape not sent' : (stderr || String(error?.message || error))
      console.error(`[actions] Failed to reject ${session}: imessenger key Escape — ${why}`)
      return false
    }
  }
  try {
    console.error(`[actions] imessenger not found — rejecting ${session} with tmux Escape (not recorded in messenger events)`)
    execSync(`tmux send-keys -t "=ist--${name}:" Escape`, {
      encoding: 'utf-8',
      stdio: 'pipe',
    })
    return true
  } catch (error: any) {
    console.error(`[actions] Failed to reject ${session}: ${error?.message || error}`)
    return false
  }
}
