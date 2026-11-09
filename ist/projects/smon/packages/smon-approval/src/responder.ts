/**
 * Responder — delivers a judge's answer to a waiting session (passbook design
 * v2 §3A.5; owner v3: transport = `imessenger send --into-prompt [--no-enter]`
 * for answers, `imessenger cancel`, plain `imessenger send` for the [B] reply;
 * when --into-prompt is not installed yet the Responder escalates). The stale
 * check for MANAGER replies lives in the `smon pass reply` wrapper (smon-cli);
 * the check here guards smon's own input. Replaces key-value approvals: the judge chose WHAT to type; the
 * responder only types it, CLI-neutrally.
 *
 *   input        [A] type `text` (+ Enter if the judge said so)
 *   cancel-reply [B] cancel the prompt, wait until the window is gone, then send
 *                    the natural-language reply (+ issue a one-use pass if `once`)
 *   escalate     nothing is typed; the caller escalates
 *
 * Stray-input guard (live bug 2026-10-09: a prompt that had already closed got
 * an approve '1'+Enter typed into the worker's normal input): right before
 * typing, the pending's window must still be the open prompt on screen
 * (windowStillOpen); otherwise nothing is sent and the abort is recorded.
 * An unreadable screen also aborts (fail-safe: never type blind).
 */
import { windowStillOpen } from './promptWindow.js'
import type { JudgeOutputLike } from './pendingMessage.js'
import type { OncePasses } from './pending.js'
import { defaultResponderTransport } from './actions.js'

export interface ResponderTransport {
  /**
   * Deliver `text`; press Enter when `enter`. mode 'prompt' answers an open
   * prompt (`imessenger send --into-prompt [--no-enter]`); 'message' is a normal
   * message (the [B] reply after cancel, `imessenger send`).
   */
  send(session: string, text: string, enter: boolean, mode?: 'prompt' | 'message'): Promise<boolean> | boolean
  /**
   * Can this transport answer an open prompt at all? (Default transport: is
   * `imessenger send --into-prompt` installed.) false → the Responder escalates
   * instead of typing. Absent = yes.
   */
  supportsPromptInput?(): boolean
  /** Leave the prompt (CLI-neutral cancel, e.g. `imessenger cancel`). */
  cancel(session: string): Promise<boolean> | boolean
  /** Current screen text, or null when it cannot be read. */
  capture(session: string): Promise<string | null> | string | null
}

export interface ResponderEvent {
  kind: 'input' | 'cancel' | 'reply' | 'aborted' | 'once' | 'escalate'
  session: string
  pending: string
  detail?: string
}

export interface ResponderOptions {
  /** Default: tmux type / imessenger cancel / tmux capture (actions.ts). */
  transport?: ResponderTransport
  /** One-use pass store (for `once`). */
  once?: OncePasses
  /** notify-only sessions never receive input. */
  isNotifyOnly?: (session: string) => boolean
  /** Ledger hook. */
  record?: (e: ResponderEvent) => void
  sleep?: (ms: number) => Promise<void>
  /** Wait for the window to disappear after cancel: polls × interval. */
  settlePolls?: number
  settleIntervalMs?: number
  /** Who answers (ledger actor / once `by`). */
  actor?: string
}

export interface RespondInput {
  session: string
  pending: string
  /** The pending's window (full text) — compared with the live screen before typing. */
  window: { text?: string; full?: string }
  output: JudgeOutputLike
  /** The waiting command (for a one-use pass). */
  command?: string
}

export type RespondResult =
  | { ok: true; action: 'input' | 'cancel-reply'; once?: boolean }
  | { ok: false; action: 'escalate'; why: string }
  | { ok: false; action: 'aborted'; why: string }

export class Responder {
  private readonly t: ResponderTransport
  private readonly opts: ResponderOptions
  private readonly sleep: (ms: number) => Promise<void>

  constructor(opts: ResponderOptions) {
    this.t = opts.transport ?? defaultResponderTransport
    this.opts = opts
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  }

  private rec(e: ResponderEvent): void {
    try { this.opts.record?.(e) } catch { /* ledger must never break delivery */ }
  }

  private abort(i: RespondInput, why: string): RespondResult {
    this.rec({ kind: 'aborted', session: i.session, pending: i.pending, detail: why })
    return { ok: false, action: 'aborted', why }
  }

  /** Is the pending's window still the open prompt? null = screen unreadable. */
  private async stillOpen(i: RespondInput): Promise<boolean | null> {
    let screen: string | null
    try { screen = await this.t.capture(i.session) } catch { screen = null }
    if (screen == null) return null
    return windowStillOpen(i.window, screen)
  }

  async respond(i: RespondInput): Promise<RespondResult> {
    const out = i.output
    if (out.mode === 'escalate') {
      this.rec({ kind: 'escalate', session: i.session, pending: i.pending, detail: out.why })
      return { ok: false, action: 'escalate', why: out.why }
    }
    if (this.opts.isNotifyOnly?.(i.session)) return this.abort(i, 'notify-only session')
    if (out.mode === 'input' && this.t.supportsPromptInput && !this.t.supportsPromptInput()) {
      // cannot answer a waiting prompt (imessenger send --into-prompt missing) → a human/manager does
      const why = 'transport cannot answer prompts (imessenger send --into-prompt not available)'
      this.rec({ kind: 'escalate', session: i.session, pending: i.pending, detail: why })
      return { ok: false, action: 'escalate', why }
    }

    const open = await this.stillOpen(i)
    if (open === null) return this.abort(i, 'screen unreadable before input')
    if (!open) return this.abort(i, 'prompt already closed (stray-input guard)')

    if (out.mode === 'input') {
      const ok = await this.t.send(i.session, out.text, out.enter, 'prompt')
      if (!ok) return this.abort(i, 'send failed')
      this.rec({ kind: 'input', session: i.session, pending: i.pending, detail: JSON.stringify({ text: out.text, enter: out.enter }) })
      return { ok: true, action: 'input' }
    }

    // [B] cancel → wait for the window to go → natural-language reply
    if (!(await this.t.cancel(i.session))) return this.abort(i, 'cancel failed')
    this.rec({ kind: 'cancel', session: i.session, pending: i.pending })
    const polls = this.opts.settlePolls ?? 10
    let gone = false
    for (let k = 0; k < polls; k++) {
      await this.sleep(this.opts.settleIntervalMs ?? 300)
      const still = await this.stillOpen(i)
      if (still === false) { gone = true; break }
    }
    if (!gone) return this.abort(i, 'prompt still open after cancel — reply not sent')
    if (!(await this.t.send(i.session, out.reply, true, 'message'))) return this.abort(i, 'reply send failed')
    this.rec({ kind: 'reply', session: i.session, pending: i.pending, detail: out.reply })
    let once = false
    if (out.once && i.command && this.opts.once) {
      once = !!this.opts.once.issue({ session: i.session, command: i.command, from: i.pending, by: this.opts.actor ?? 'smon-bot' })
      this.rec({ kind: 'once', session: i.session, pending: i.pending, detail: once ? 'issued' : 'refused (already issued for this pending)' })
    }
    return { ok: true, action: 'cancel-reply', once }
  }
}
