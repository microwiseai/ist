/**
 * approve-only ApprovalHandler decorator (session role `approve`).
 *
 * Passes an 'approved' result through unchanged. Every other outcome
 * (escalated / skipped / rejected-not-possible-without-bot) becomes a silent
 * 'skipped' with NO notice, so the monitor never emits an escalation for it.
 * The inner Approver must be built gate-only (no bot), so it can only fire the
 * approval key on a deterministic MATCH.
 */
import type { ApprovalHandler, ApprovalResult, SessionPermissionState } from '@ist/smon-core'
import { forwardDescribeTarget } from './describeTarget.js'

export const APPROVE_ONLY_PREFIX = 'approve-only'

/** Startup warning for daemons with approve-only sessions (QA MED-7). */
export function approveOnlyStartupWarning(sessions: string[]): string {
  return `[WARN] role approve [${sessions.join(', ')}]: escalations, circuit-breaker trips, stuck (safety-net) alerts and session-ended notices are NOT sent to anyone — daemon log only. Prompts it cannot approve stay on screen.`
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type NotifyFn = (session: string, type: any, message: string, dedup?: boolean) => void

/**
 * Make the (dry-run) notifier of an approve-only pipeline loud in the daemon
 * log: every notice it swallows (escalation, circuit trip, safety net,
 * 'stopped', warnings) is first logged as `[WARN] [APPROVE-ONLY not sent] …`.
 * The notifier keeps its own behaviour afterwards (log + DRY RUN, no send).
 */
export function warnUnsentNotices<T extends { notify: NotifyFn }>(notifier: T, log: (msg: string) => void): T {
  if (!notifier || typeof notifier.notify !== 'function') return notifier
  const original = notifier.notify.bind(notifier)
  notifier.notify = ((session: string, type: string, message: string, dedup?: boolean) => {
    const head = String(message).split('\n')[0]
    log(`[WARN] [APPROVE-ONLY not sent] ${String(type).toUpperCase()} ${session}: ${head}`)
    original(session, type, message, dedup)
  }) as NotifyFn
  return notifier
}

export function createApproveOnlyHandler(
  inner: ApprovalHandler,
  log: (msg: string) => void = () => {},
  /**
   * Self-watch only (B2, 2026-10-24): called with every non-approved result so a
   * guard BLOCK / undecidable / escalation reaches a human (selfWatchEscalation.ts).
   * Unset (worker approve-only) → silent, as before.
   */
  escalate?: (session: string, screen: string, r: ApprovalResult) => void,
): ApprovalHandler {
  return {
    describeTarget: forwardDescribeTarget(inner),
    async handlePermission(sessionName: string, screen: string, state: SessionPermissionState): Promise<ApprovalResult> {
      const r = await inner.handlePermission(sessionName, screen, state)
      if (r.action === 'approved') return r
      if (escalate) {
        log(`[WARN] [APPROVE-ONLY] ${sessionName}: ${r.action} (${r.reason}) → no action, prompt left on screen; self-watch escalation`)
        try { escalate(sessionName, screen, r) } catch (e) { log(`[WARN] [APPROVE-ONLY] ${sessionName}: escalation failed: ${(e as Error)?.message ?? e}`) }
      } else {
        log(`[WARN] [APPROVE-ONLY] ${sessionName}: ${r.action} (${r.reason}) → no action, nobody notified, prompt left on screen`)
      }
      return {
        action: 'skipped',
        reason: `${APPROVE_ONLY_PREFIX}:${r.action}:${r.reason}`,
        consecutiveApproves: r.consecutiveApproves,
      }
    },
  }
}
