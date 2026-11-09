/**
 * Forward smon-core's optional ApprovalHandler.describeTarget (0.4.2+) through
 * smon-cli's handler decorators (audit, approve-only, manager guard), so the
 * live state file's judgmentTarget and the long-judgment notice show the
 * Approver's parsed target (smon-approval >= 0.6.10) instead of the raw prompt
 * block. Inner handler without the method (older smon-approval) → null (the
 * monitor then falls back to the prompt block). Never throws; no side effects.
 */
import type { ApprovalHandler } from '@ist/smon-core'

export function forwardDescribeTarget(inner: ApprovalHandler): (session: string, screen: string) => string | null {
  return (session, screen) => {
    try {
      const t = inner.describeTarget?.(session, screen)
      return typeof t === 'string' && t.trim() ? t : null
    } catch {
      return null
    }
  }
}
