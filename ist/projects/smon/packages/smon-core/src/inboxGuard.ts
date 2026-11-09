/**
 * Inbox delivery guard.
 *
 * @ist/messenger-inbox's InboxProcessor auto-delivers queued messages to ANY
 * session with a pending inbox by pasting the text + Enter into its pane. Two
 * hazards, both fixed here (the message is HELD — kept queued, retried on the
 * next poll — never dropped):
 *
 *  1. Prompt on screen (ALL sessions). Pasting into a permission dialog or a
 *     selection menu ANSWERS it: the trailing Enter picks the highlighted
 *     option (observed live: an inbox message approved a `touch` permission
 *     prompt). Right before each delivery the target pane is captured; if a
 *     prompt/menu is showing — or the capture/detection fails (fail-closed) —
 *     delivery is held.
 *  2. Notify-only sessions receive no keys from smon at all. The manager is told
 *     once when such a hold starts (per session hold episode).
 *
 * Manager-bound notifications do not use the inbox and are unaffected.
 */
import { execSync } from 'child_process'
import { InboxProcessor } from '@ist/messenger-inbox'
import { isPromptScreen as defaultIsPromptScreen } from './promptSignal.js'
import { normalizeSessionName } from './sessionName.js'

type ProcessorOptions = ConstructorParameters<typeof InboxProcessor>[0]
type ProcessResult = Awaited<ReturnType<InboxProcessor['processSession']>>
type Message = Parameters<InboxProcessor['deliverMessage']>[0]
type DeliverResult = Awaited<ReturnType<InboxProcessor['deliverMessage']>>

export interface InboxGuardOptions {
  /** Notify-only policy (true ⇒ never deliver to that session). */
  isNotifyOnly?: (session: string) => boolean
  /** Prompt detector for the captured target pane. Default: promptSignal.isPromptScreen. */
  isPromptScreen?: (screen: string) => boolean
  /** Capture the target pane (null/throw ⇒ unknown ⇒ hold). Default: tmux capture-pane. */
  captureScreen?: (session: string) => string | null
  log?: (msg: string) => void
  /** Called ONCE when a notify-only hold episode starts for a session. */
  onNotifyOnlyHold?: (session: string, queued: number, first: Message) => void
}

/**
 * tmux session for an inbox target. The inbox dir name is whatever the sender
 * typed ('worker', 'ist--worker', '=ist--worker:' …); all resolve to the same
 * pane, so the guard always works on the normalized name.
 */
export function inboxTmuxTarget(session: string): string {
  return `ist--${normalizeSessionName(session)}`
}

function defaultCapture(session: string): string | null {
  return execSync(`tmux capture-pane -p -t "=${inboxTmuxTarget(session)}:"`, {
    encoding: 'utf-8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

export class GuardedInboxProcessor extends InboxProcessor {
  private readonly g: Required<Omit<InboxGuardOptions, 'isNotifyOnly' | 'onNotifyOnlyHold'>> &
    Pick<InboxGuardOptions, 'isNotifyOnly' | 'onNotifyOnlyHold'>
  /** `<messageId>:<reason>` already logged (log once per held message+reason). */
  private readonly heldLogged = new Set<string>()
  /**
   * CANONICAL sessions in a notify-only hold episode (manager already told).
   * One episode spans every inbox alias dir of the session ('x', 'ist--x', …).
   */
  private readonly notifyOnlyHolding = new Set<string>()
  /** Canonical sessions seen held during the current processAll pass. */
  private heldThisPass: Set<string> | null = null

  constructor(options: ProcessorOptions, guard: InboxGuardOptions = {}) {
    super(options)
    this.g = {
      isNotifyOnly: guard.isNotifyOnly,
      onNotifyOnlyHold: guard.onNotifyOnlyHold,
      isPromptScreen: guard.isPromptScreen ?? defaultIsPromptScreen,
      captureScreen: guard.captureScreen ?? defaultCapture,
      log: guard.log ?? (() => {}),
    }
  }

  /** Fails CLOSED: an unexpected policy error counts as notify-only. */
  private notifyOnly(session: string): boolean {
    if (!this.g.isNotifyOnly) return false
    try {
      return this.g.isNotifyOnly(normalizeSessionName(session)) === true
    } catch (err) {
      this.g.log(`[NOTIFY-ONLY] ${session}: policy threw (${err instanceof Error ? err.message : String(err)}) — holding inbox delivery`)
      return true
    }
  }

  /**
   * Returns a hold reason when pasting into `session` now could answer a
   * prompt; null when the pane is safe. Fails CLOSED on capture/detector error.
   */
  private promptHoldReason(session: string): string | null {
    let screen: string | null
    try {
      screen = this.g.captureScreen(session)
    } catch (err) {
      return `screen capture failed (${err instanceof Error ? err.message.split('\n')[0] : String(err)})`
    }
    if (screen == null) return 'screen capture unavailable'
    try {
      return this.g.isPromptScreen(screen) ? 'prompt/menu on screen' : null
    } catch (err) {
      return `prompt detection failed (${err instanceof Error ? err.message : String(err)})`
    }
  }

  private logHeld(session: string, reason: string, message: Message): void {
    const key = `${message.id}:${reason}`
    if (this.heldLogged.has(key)) return
    if (this.heldLogged.size > 5000) this.heldLogged.clear() // bounded memory
    this.heldLogged.add(key)
    this.g.log(`[INBOX-HOLD] ${session}: ${reason} — message ${message.id} from ${message.from} stays queued (retry next poll)`)
  }

  /** Messages queued for `canonical` across all of its inbox alias dirs. */
  private queuedFor(canonical: string): number {
    try {
      return this.manager
        .listSessions()
        .filter((d) => normalizeSessionName(d) === canonical)
        .reduce((n, d) => n + this.manager.count(d), 0)
    } catch {
      return 0
    }
  }

  /**
   * One pass over all inboxes. A notify-only hold episode ends when a pass no
   * longer holds anything for that session (released or emptied), so the next
   * hold notifies the manager again.
   */
  override async processAll(): Promise<Awaited<ReturnType<InboxProcessor['processAll']>>> {
    this.heldThisPass = new Set()
    try {
      return await super.processAll()
    } finally {
      for (const s of [...this.notifyOnlyHolding]) {
        if (!this.heldThisPass.has(s)) this.notifyOnlyHolding.delete(s)
      }
      this.heldThisPass = null
    }
  }

  override async processSession(session: string): Promise<ProcessResult> {
    // `session` is the inbox dir name (sender-typed alias); decide on the
    // canonical name so every alias of one pane shares one decision/episode.
    const canonical = normalizeSessionName(session)
    const pending = this.manager.peek(session)
    if (!pending) return null
    if (this.notifyOnly(canonical)) {
      this.logHeld(canonical, 'notify-only (no keys sent)', pending)
      this.heldThisPass?.add(canonical)
      if (!this.notifyOnlyHolding.has(canonical)) {
        this.notifyOnlyHolding.add(canonical)
        try {
          this.g.onNotifyOnlyHold?.(canonical, this.queuedFor(canonical), pending)
        } catch {
          /* a notification failure must never affect the guard */
        }
      }
      return null
    }
    return super.processSession(session)
  }

  /**
   * Final gate right before the paste+Enter (also covers the public
   * deliverMessage entry point). A held message is NOT counted as a failed
   * delivery, so it is retried on the next poll instead of being dropped.
   */
  override async deliverMessage(message: Message): Promise<DeliverResult> {
    const canonical = normalizeSessionName(message.to)
    if (this.notifyOnly(canonical)) {
      this.logHeld(canonical, 'notify-only (no keys sent)', message)
      return { delivered: false, messageId: message.id, error: 'held: notify-only' }
    }
    const reason = this.promptHoldReason(canonical)
    if (reason) {
      this.logHeld(canonical, reason, message)
      return { delivered: false, messageId: message.id, error: `held: ${reason}` }
    }
    return super.deliverMessage(message)
  }
}
