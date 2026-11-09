/**
 * auditedHandler — WS4 audit logging decorator over the Approver.
 *
 * smon-core and smon-approval are NOT modified. `createAuditedHandler` wraps an
 * ApprovalHandler: after the wrapped handler makes a decision, it appends a
 * structured audit record (what was read + how smon responded) and returns the
 * ORIGINAL result untouched. Extracted from watch.ts as pure functions so the
 * mapping / pass-through / exception-isolation contract is unit-testable without
 * booting the whole watch command.
 *
 * Recording is a side effect: the audit sink swallows its own I/O errors, and
 * this decorator additionally wraps the whole record path in try/catch so audit
 * can NEVER break (or alter the timing/outcome of) an approval decision.
 */

import type {
  ApprovalHandler,
  ApprovalResult,
  SessionPermissionState,
} from '@ist/smon-core'
import type { AuditEntry } from '@ist/smon-audit'
import { parseTier } from '@ist/smon-audit'
import { detectPermissionRequest } from '@ist/sbot'
import { extractCanonicalRequest } from './patternProvider.js'
import { forwardDescribeTarget } from './describeTarget.js'

/** AuditEntry decision verb. */
export type AuditAction = 'approve' | 'reject' | 'escalate' | 'skip'

/**
 * ApprovalResult.action ('approved'|'rejected'|'escalated'|'skipped') →
 * AuditEntry verb ('approve'|'reject'|'escalate'|'skip').
 */
export const ACTION_TO_AUDIT: Record<ApprovalResult['action'], AuditAction> = {
  approved: 'approve',
  rejected: 'reject',
  escalated: 'escalate',
  skipped: 'skip',
}

export interface AuditRequest {
  type: string
  target?: string
}

/**
 * Map a CLI adapter's canonical permission kind onto the legacy request `type`
 * vocabulary — a deliberate mirror of Approver.canonicalKindToRequest so the
 * audit record reflects the SAME type the Tier D gate actually judged.
 */
function canonicalKindToType(kind: string): string | null {
  switch (kind) {
    case 'exec':
      return 'bash'
    case 'apply_patch':
      return 'edit'
    default:
      return null
  }
}

/**
 * Resolve the audit `request` for a screen, mirroring the Approver's own M2a-1
 * precedence:
 *
 *   1. For a NON-Claude CLI with an adapter extractor, the adapter's canonical
 *      { kind, target } is AUTHORITATIVE and overrides the Claude-oriented
 *      parse (which can misread e.g. a codex screen). This is exactly what the
 *      Approver feeds its Tier D gate, so the audit request matches the real
 *      decision basis for codex/etc.
 *   2. Otherwise (Claude, unset cliType, or no adapter canonical) fall back to
 *      sbot's detectPermissionRequest.
 *
 * LIMITATION (Medium #2, Option B): when neither path yields a canonical target
 * — e.g. a non-Claude CLI whose adapter isn't installed, or a canonical kind
 * outside exec/apply_patch — the Claude-oriented parser is used, so
 * request.type/target MAY not exactly match the actual decision basis for that
 * CLI. The authoritative signal (reason + tier) is always accurate regardless;
 * `request` is a best-effort reconstruction because ApprovalResult does not
 * surface the Approver's internally-parsed request and smon-approval is not
 * modified here.
 */
export function resolveAuditRequest(screen: string, cliType?: string): AuditRequest {
  // 1. Non-Claude adapter canonical override (matches the Tier D decision basis).
  if (cliType && cliType !== 'claude') {
    try {
      const canonical = extractCanonicalRequest(cliType, screen)
      if (canonical) {
        const mapped = canonicalKindToType(canonical.kind)
        return { type: mapped ?? canonical.kind, target: canonical.target }
      }
    } catch {
      /* fall through to Claude-oriented parse */
    }
  }

  // 2. Claude-oriented parse (also the path for Claude / unset cliType).
  try {
    const parsed = detectPermissionRequest(screen, cliType)
    if (parsed) {
      return { type: parsed.type, target: parsed.target }
    }
  } catch {
    /* best-effort */
  }
  return { type: 'unknown' }
}

/** Minimal audit sink surface the decorator needs (record only). */
export interface AuditSink {
  record(entry: AuditEntry): void
}

/** Injected resolvers + context for building the audit record. */
export interface AuditedHandlerCtx {
  /** Manager session that owns the watched workers. */
  manager: string
  /** Resolve a session's CLI type (e.g. getSessionCliType). */
  resolveCliType: (session: string) => string | undefined
  /** Resolve the on-screen request (e.g. resolveAuditRequest). */
  resolveRequest: (screen: string, cliType?: string) => AuditRequest
  /** Injectable clock (ISO8601). Defaults to wall-clock; overridable in tests. */
  now?: () => string
  /**
   * Suppress consecutive duplicate non-acting records (default true). The
   * monitor re-polls a still-waiting prompt every few seconds, so the same
   * 'skip'/'escalate' verdict (e.g. "Already escalated") would otherwise be
   * appended on every poll. See auditDedupKey. Scope = one waiting episode:
   * the caller must call reset(session) when the episode ends (watch wires it
   * to the monitor via episodeHook), so a prompt that reappears after being
   * resolved is recorded again.
   */
  dedupe?: boolean
}

/** Actions that send keys — every one is a distinct event and always recorded. */
const ALWAYS_RECORD: ReadonlySet<AuditAction> = new Set<AuditAction>(['approve', 'reject'])

/**
 * Dedup key: session + request signature (type + target) + action + reason.
 * A record is skipped only when its key equals the PREVIOUS record's key for
 * the same session — i.e. the verdict did not change.
 */
export function auditDedupKey(
  session: string,
  request: AuditRequest,
  action: AuditAction,
  reason: string | undefined,
): string {
  return JSON.stringify([session, request.type, request.target ?? null, action, reason ?? null])
}

/**
 * Wrap an ApprovalHandler so every decision is recorded to the audit sink, then
 * returned unchanged. All record-side work is isolated in try/catch: a throwing
 * sink or resolver never affects the returned ApprovalResult.
 */
/** ApprovalHandler + dedupe control. */
export interface AuditedHandler extends ApprovalHandler {
  /**
   * Forget the last recorded verdict for `session` — call when its waiting
   * episode ends (prompt resolved / non-prompt screen). The next decision, even
   * for the very same request, is then recorded as a new event.
   */
  reset(session: string): void
  /**
   * Turn consecutive-duplicate suppression on/off at runtime. The caller turns
   * it OFF when it cannot observe episode ends (no reset hook) — recording every
   * poll is noisy but never drops a new prompt.
   */
  setDedupe(enabled: boolean): void
}

export function createAuditedHandler(
  approver: ApprovalHandler,
  audit: AuditSink,
  ctx: AuditedHandlerCtx
): AuditedHandler {
  const now = ctx.now ?? (() => new Date().toISOString())
  let dedupe = ctx.dedupe !== false
  /** Last recorded key per session (consecutive-duplicate suppression). */
  const lastKey = new Map<string, string>()
  return {
    describeTarget: forwardDescribeTarget(approver),
    reset(session: string): void {
      lastKey.delete(session)
    },
    setDedupe(enabled: boolean): void {
      dedupe = enabled
      if (!enabled) lastKey.clear()
    },
    async handlePermission(
      session: string,
      screen: string,
      state: SessionPermissionState
    ): Promise<ApprovalResult> {
      const result = await approver.handlePermission(session, screen, state)
      try {
        const cliType = ctx.resolveCliType(session)
        const request = ctx.resolveRequest(screen, cliType)
        // matchedPattern: the regex source is embedded in a 'tierD:rule:<pat>' reason.
        const matchedPattern = result.reason?.startsWith('tierD:rule:')
          ? result.reason.slice('tierD:rule:'.length)
          : undefined

        const action = ACTION_TO_AUDIT[result.action] ?? 'skip'
        const key = auditDedupKey(session, request, action, result.reason)
        if (dedupe && !ALWAYS_RECORD.has(action) && lastKey.get(session) === key) {
          return result // verdict unchanged since the last record → don't repeat it
        }
        lastKey.set(session, key)

        audit.record({
          ts: now(),
          session,
          manager: ctx.manager,
          cliType,
          request,
          decision: {
            action,
            tier: parseTier(result.reason),
            reason: result.reason,
            ...(matchedPattern ? { matchedPattern } : {}),
          },
          severity: result.severity,
        })
      } catch {
        // Never let audit mapping/recording affect the approval decision.
      }
      return result
    },
  }
}
