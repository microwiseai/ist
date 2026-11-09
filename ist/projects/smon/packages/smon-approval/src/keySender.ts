/**
 * KeySender — the SINGLE path through which the Approver delivers keystrokes to
 * a watched session (menu approve, adapter approve-key, reject/Escape, rich
 * structured responses). It owns the notify-only guard at the lowest layer: when
 * the policy says a session is notify-only, NOTHING is sent — the call is
 * logged and reported as not delivered.
 *
 * The Approver additionally short-circuits notify-only sessions before any
 * decision logic (so no bot runs and the manager gets a notice); this guard is
 * the belt-and-braces backstop that holds even if a future code path forgets.
 */

import {
  approveSession as realApproveSession,
  approveWithKey as realApproveWithKey,
  rejectSession as realRejectSession,
  type ApprovalKeystroke,
} from './actions.js'
import type { KeyDelivery } from './keyDelivery.js'
import type { StructuredResponse } from '@ist/smon-responder'

export type KeyOp = 'approve' | 'approve-key' | 'reject' | 'structured'

/** Returns true when keys must NOT be sent to `session` (notify-only). */
export type NotifyOnlyPolicy = (session: string) => boolean

export type StructuredFire = (
  session: string,
  response: StructuredResponse,
  cliType?: string
) => Promise<{ ok: boolean; ops: string[] }>

export interface KeyActions {
  approveSession: (session: string, optionIndex?: number, expectLabel?: string, from?: string) => KeyDelivery
  approveWithKey: (session: string, key: ApprovalKeystroke, from?: string) => KeyDelivery
  rejectSession: (session: string, from?: string) => boolean
}

export interface KeySenderOptions {
  /**
   * Sender for imessenger's event log (env IST_MESSENGER_FROM), e.g.
   * `smon:<watch>` or `smon:<manager>` for a self-watch. Omitted → the
   * process default (setMessengerFrom, else 'smon').
   */
  messengerFrom?: string
  isNotifyOnly?: NotifyOnlyPolicy
  log?: (msg: string) => void
  /** Injected for tests; defaults to the real imessenger/tmux actions. */
  actions?: KeyActions
  structuredResponder?: StructuredFire
}

export class KeySender {
  private readonly isNotifyOnly?: NotifyOnlyPolicy
  private readonly log: (msg: string) => void
  private readonly actions?: KeyActions
  private readonly structuredResponder?: StructuredFire
  private readonly from?: string
  /** Count of blocked deliveries (observability/tests). */
  blocked = 0

  constructor(opts: KeySenderOptions = {}) {
    this.from = opts.messengerFrom && opts.messengerFrom.trim() ? opts.messengerFrom.trim() : undefined
    this.isNotifyOnly = opts.isNotifyOnly
    this.log = opts.log ?? (() => {})
    // Real actions are resolved at CALL time (not captured here) so module
    // mocks that stub only some actions keep working.
    this.actions = opts.actions
    this.structuredResponder = opts.structuredResponder
  }

  get hasStructuredResponder(): boolean {
    return !!this.structuredResponder
  }

  /**
   * Guard check. A throwing policy FAILS CLOSED (keys blocked): this is the last
   * line of defence, so uncertainty must never turn into a keystroke. (Marker
   * read failures are handled inside the policy itself — it falls back to the
   * configured mode and logs — so this only catches unexpected bugs.)
   */
  notifyOnly(session: string): boolean {
    if (!this.isNotifyOnly) return false
    try {
      return this.isNotifyOnly(session) === true
    } catch (err) {
      this.log(`[NOTIFY-ONLY] ${session}: policy threw (${err instanceof Error ? err.message : String(err)}) — failing closed, keys blocked`)
      return true
    }
  }

  private allow(session: string, op: KeyOp, detail: string): boolean {
    if (!this.notifyOnly(session)) return true
    this.blocked++
    this.log(`[NOTIFY-ONLY] ${session}: BLOCKED ${op}${detail ? ' ' + detail : ''} — no keys sent`)
    return false
  }

  /**
   * true = delivered · false = not delivered (blocked / transient) ·
   * KeyRefusal = imessenger refused (no dialog / --expect mismatch / no option) → escalate.
   */
  approve(session: string, optionIndex?: number, expectLabel?: string): KeyDelivery {
    if (!this.allow(session, 'approve', optionIndex != null ? `option ${optionIndex}` : '')) return false
    // The sender is appended only when configured, so callers/mocks that
    // compare exact argument lists keep their old shape.
    const from = this.from
    if (this.actions) {
      if (from !== undefined) return this.actions.approveSession(session, optionIndex, expectLabel, from)
      return expectLabel !== undefined
        ? this.actions.approveSession(session, optionIndex, expectLabel)
        : this.actions.approveSession(session, optionIndex)
    }
    return from !== undefined
      ? realApproveSession(session, optionIndex, expectLabel, from)
      : realApproveSession(session, optionIndex, expectLabel)
  }

  approveKey(session: string, key: ApprovalKeystroke): KeyDelivery {
    if (!this.allow(session, 'approve-key', `'${key.keys}'`)) return false
    const fn = this.actions ? this.actions.approveWithKey : realApproveWithKey
    return this.from !== undefined ? fn(session, key, this.from) : fn(session, key)
  }

  reject(session: string): boolean {
    if (!this.allow(session, 'reject', '')) return false
    const fn = this.actions ? this.actions.rejectSession : realRejectSession
    return this.from !== undefined ? fn(session, this.from) : fn(session)
  }

  async structured(
    session: string,
    response: StructuredResponse,
    cliType?: string
  ): Promise<{ ok: boolean; ops: string[] }> {
    if (!this.allow(session, 'structured', response.kind)) return { ok: false, ops: [] }
    if (!this.structuredResponder) return { ok: false, ops: [] }
    return this.structuredResponder(session, response, cliType)
  }
}
