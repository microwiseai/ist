/**
 * Approver - Permission request approval logic
 *
 * Two-tier decision model + human escalation:
 *   Tier D (deterministicGate) — deterministic gate, no LLM. MATCH → approve,
 *                                DENY → escalate, NO_MATCH → hand off to Tier B.
 *   Tier B (botStrategy)       — bot (LLM) judgment for ambiguous cases only.
 *   Tier H                     — human escalation.
 *
 * All firing still funnels through the single performApproval() path, which
 * carries the runaway-prevention safety gates (Layer A' / B circuit / C).
 */

import {
  ApprovalStrategy,
  ApprovalContext,
  ApprovalResult as BotDecision,
  detectPermissionRequest,
  PermissionRequest,
  type StructuredDecision,
} from '@ist/sbot'
// Type-only: the rich response shape the responder fires. smon-approval does NOT
// import any responder VALUE — the actual firing is an injected callback
// (structuredResponder), so there is no runtime coupling to @ist/smon-responder.
import type { StructuredResponse } from '@ist/smon-responder'

// Re-export EventType for compatibility (actual type from smon-core)
// Note: This should match smon-core's EventType definition
export type EventType = 'idle' | 'escalation' | 'error' | 'stopped'
// Every keystroke goes through KeySender (single notify-only gate).
import { KeySender, type NotifyOnlyPolicy } from './keySender.js'
import { evaluateTierD, type TierDOptions } from './deterministicGate.js'
import type { SessionContext } from './sessionPaths.js'
import type { PassbookView, PassEntry, SessionIdentity } from './passbook.js'
// RETIRED from the approval decision (M2c). shouldAutoApprove is consulted ONLY
// to surface a one-time migration hint when a request that a profile's
// allowedTools would have auto-approved now falls through to NO_MATCH.
import { shouldAutoApprove } from './allowedTools.js'
import { AutoApproveRules } from './autoApproveRules.js'
import { resolveApprovalOption, resolveBotSelect } from './promptSelection.js'
import { isKeyRefusal } from './keyDelivery.js'
import { canFireApproval, promptOnlyInToolOutput, idleInputBoxAtBottom } from './screenState.js'
import { ApprovalBreaker, DEFAULT_BREAKER } from './breaker.js'
import { normalizeLine } from './promptWindow.js'
import { unwrapCommand, acceptUnwrap } from './commandUnwrap.js'
import { clearFalseTruncation } from './dialogCompleteness.js'
import { promptContextFingerprint } from './promptContext.js'

/**
 * Stray-input guard comparison: is the prompt seen at detection time still the
 * bottom of the live screen? Whitespace-insensitive (the detection screen may
 * come from the detection server or a capture without -J, so soft-wrapped
 * lines differ only in newlines/indent) and spinner/clock-masked: the
 * detection tail (last 12 non-blank lines) must END the live tail.
 */
function sameBottom(detected: string, live: string): boolean {
  const squash = (s: string, n: number) => s.replace(/\r/g, '').split('\n')
    .filter((l) => l.trim()).slice(-n).map(normalizeLine).join('').replace(/\s+/g, '')
  const want = squash(detected, 12)
  if (!want) return true // nothing to compare: legacy behaviour
  return squash(live, 40).endsWith(want)
}
import * as actions from './actions.js'
import {
  DEFAULT_ESCALATION_DETAIL,
  formatEscalationNotice,
  type EscalationDetailMode,
} from './escalationDetail.js'

/**
 * Interface for notification sender (decoupled from Notifier implementation)
 */
export interface NotificationSender {
  notify(session: string, type: EventType, message: string): void
  log(msg: string): void
}

export interface SessionPermissionState {
  consecutiveApproves: number
}

/**
 * Build a compact, human-readable snippet of what is currently on screen so an
 * escalation notification can show the operator the *actual* prompt text — not
 * just "unparseable". Takes the last few meaningful (non-blank) lines, trims each
 * to a sane width, and wraps them in divider lines so the snippet stays visually
 * bounded even when the surrounding message is long. The full, untruncated
 * prompt is always available via `ilogsession screen <session>`.
 */
export function buildScreenSnippet(
  screen: string,
  sessionName: string,
  maxLines = 5,
  maxLineWidth = 120
): string {
  const meaningful = screen
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim().length > 0)
  const tail = meaningful.slice(-maxLines).map((l) =>
    l.length > maxLineWidth ? l.slice(0, maxLineWidth - 1) + '…' : l
  )
  const divider = '────────'
  const body = tail.length > 0 ? tail.join('\n') : '(screen empty)'
  return (
    `${divider} screen ${divider}\n` +
    `${body}\n` +
    `${divider}────────${divider}\n` +
    `Full prompt: run 'ilogsession screen ${sessionName}'`
  )
}

/**
 * WS3 — 3-level entry tier. Controls WHEN (and whether) the Tier B bot is
 * consulted relative to the Tier D deterministic gate. The safety denylist
 * (Tier D DENY / evaluateSafety reject) and the circuit breaker are hard-guards
 * that run BEFORE the bot at every level.
 *   'gate-only'     — L1: Tier D only. NO_MATCH → human (Tier H). Bot never runs.
 *   'gate-then-bot' — L2 (recommended default): Tier D first; MATCH auto-approve,
 *                     DENY escalate, only NO_MATCH hands off to the bot.
 *   'bot-first'     — L3: after the denylist hard-guard, route the bot FIRST
 *                     (even for otherwise-SAFE commands). On bot abstain, fall
 *                     back to the Tier D outcome (MATCH → approve, else human).
 */
export type EntryLevel = 'gate-only' | 'gate-then-bot' | 'bot-first'

/**
 * WS4 Track3 — injected rich-response firer. The Approver stays decoupled from
 * @ist/smon-responder and @ist/basic-messenger: the runtime (smon-cli watch.ts)
 * wires this callback as `(s, r, cli) => respond(s, r, getKeymapFor(cli), driver)`.
 * Returns whether every keystroke delivered, plus a trace. NEVER throws (the
 * responder swallows errors into `{ ok:false }`), but the Approver also guards
 * against a thrown callback.
 */
export type StructuredResponder = (
  session: string,
  response: StructuredResponse,
  cliType?: string
) => Promise<{ ok: boolean; ops: string[] }>

/**
 * Bridge sbot's `StructuredDecision` (bot output) onto @ist/smon-responder's
 * `StructuredResponse` (responder input). Returns null for the NON-rich kinds
 * (approve/reject/escalate/abstain) — those are handled by the legacy `decision`
 * switch and must NOT be routed to the responder. The two type SSOTs are kept in
 * sync by contract; this is the single place that maps between them.
 */
export function bridgeStructured(
  sd: StructuredDecision,
  reason?: string
): StructuredResponse | null {
  switch (sd.kind) {
    case 'select':
      return { kind: 'select', index: sd.index, ...(reason ? { reason } : {}) }
    case 'multiSelect':
      return { kind: 'multiSelect', indices: sd.indices, ...(reason ? { reason } : {}) }
    case 'text':
      return { kind: 'text', text: sd.text, ...(reason ? { reason } : {}) }
    case 'selectThenText':
      return { kind: 'selectThenText', index: sd.index, text: sd.text, ...(reason ? { reason } : {}) }
    // NON-rich: handled by the legacy decision path, never fired via responder.
    case 'approve':
    case 'reject':
    case 'escalate':
    case 'abstain':
      return null
  }
}

export interface ApproverOptions {
  /**
   * Sender recorded in imessenger's event log for this Approver's keystrokes
   * (env IST_MESSENGER_FROM on every imessenger call; never a --from flag).
   * smon-cli passes `smon:<watch>` (self-watch: `smon:<manager>`).
   * Omitted → process default (setMessengerFrom), else 'smon'.
   */
  messengerFrom?: string
  /**
   * Tier B (bot) strategy for ambiguous cases (Tier D NO_MATCH). Optional:
   * when omitted, the Approver runs in deterministic-only mode and NO_MATCH
   * escalates straight to a human (Tier H).
   */
  botStrategy?: ApprovalStrategy
  /**
   * WS3 entry level (see EntryLevel). Default: 'gate-then-bot' (L2). When set to
   * 'gate-only' the bot is never consulted even if `botStrategy` is provided;
   * when set to 'bot-first' the bot is routed ahead of the Tier D MATCH/SAFE
   * evaluation (denylist still pre-blocks). Backward compatible: unset ⇒ L2.
   */
  entryLevel?: EntryLevel
  /** Tier D runtime regex allow-rules (auto-approve). Optional. */
  autoApproveRules?: AutoApproveRules
  /** Project path passed to the Tier D safety evaluation (optional). */
  projectPath?: string
  notifier: NotificationSender
  dryRun?: boolean
  verbose?: boolean
  /**
   * Circuit breaker (redesigned, passbook design v2 §12 — see breaker.ts):
   * approvals of the SAME request signature allowed within `circuitWindowMs`
   * before that signature trips OPEN. Different commands are not counted
   * against each other. Default: 3.
   */
  circuitThreshold?: number
  /** Window (ms) for the same-signature count. Default: 120_000. */
  circuitWindowMs?: number
  /**
   * Initial OPEN time before a half-open probe; doubles on a re-trip (≤ 10 min).
   * Default: 60_000.
   */
  circuitCooldownMs?: number
  /** Rate ceiling: approvals (any signature) per `circuitRateWindowMs`. Default: 40. */
  circuitRateLimit?: number
  /** Default: 60_000. */
  circuitRateWindowMs?: number
  /**
   * Re-read the session's screen right before firing a key (stray-input guard,
   * live bug 2026-10-09: a prompt that closed while the bot was deciding got
   * '1'+Enter typed into normal input). Returns null when unreadable (→ the
   * detection-time screen is used, legacy behaviour).
   */
  captureScreen?: (sessionName: string) => string | null
  /**
   * Require a visible selection menu (and empty input box) before firing an
   * approval key (Layer A'). Default: true. Disable only for tests/special CLIs.
   */
  requireVisibleMenu?: boolean
  /**
   * Resolve a session's CLI type (e.g. 'claude', 'codex') so detection can
   * dispatch to the matching adapter pattern provider (de-Claude provider
   * wiring, milestone 1). Optional: when omitted, detection uses sbot's default
   * provider / built-in fallback patterns (legacy behaviour).
   */
  cliTypeResolver?: (sessionName: string) => string | undefined
  /**
   * Extract a CLI-neutral canonical permission request ({ kind, target }) from
   * a session's CLI adapter when sbot's Claude-oriented extraction cannot parse
   * the prompt (i.e. returns type:'unknown'). This gives the Tier D gate a
   * matchable `target` for non-Claude CLIs (codex etc.) — milestone 2a. When
   * omitted, unparseable prompts escalate as before (backward compatible).
   */
  permissionExtractor?: (
    cliType: string,
    screen: string
  ) => { kind: string; target: string } | null
  /**
   * Resolve the 'yes' approval keystroke for a non-Claude session from its CLI
   * adapter (gated by the adapter's canFire mis-fire guard) — milestone 2a-3.
   * When it returns a key, a Tier D MATCH is fired via `imessenger key`
   * (raw key, honoring sendEnter/named) instead of the Claude number-menu path.
   * When omitted or it returns null, the legacy Claude approval path is used.
   */
  approvalKeyResolver?: (
    cliType: string,
    screen: string
  ) => { keys: string; sendEnter: boolean; named: boolean } | null
  /**
   * WS4 Track3 — injected rich-response firer (see StructuredResponder). When a
   * bot returns a RICH structured decision (select/multiSelect/text/
   * selectThenText), the Approver fires it through this callback AFTER the same
   * Layer A'/circuit hard-guards as the legacy key path. When omitted, a rich
   * decision safely escalates to a human (no silent drop).
   */
  structuredResponder?: StructuredResponder
  /**
   * How much of the worker's screen rides along with every escalation/rejection
   * notice (see escalationDetail.ts). Default: 'prompt' (the whole question
   * block, tail fallback). 'line' = legacy one-line notices.
   */
  escalationDetail?: EscalationDetailMode
  /**
   * Notify-only policy: returns true for sessions that must NEVER receive keys
   * from smon. For such sessions every waiting prompt short-circuits to a
   * manager notice (reference verdict only — no bot, no approve/reject/rich
   * response), and the KeySender blocks any keystroke as a backstop.
   */
  notifyOnly?: NotifyOnlyPolicy
  /**
   * Uncached variant of `notifyOnly` consulted by the KeySender right before a
   * keystroke (QA LOW-4: a marker set moments ago must stop an in-flight bot
   * decision / retry). Falls back to `notifyOnly`. The policy is expected to
   * normalize session aliases ('ist--x', '=ist--x:' → 'x') itself.
   */
  notifyOnlyAtFire?: NotifyOnlyPolicy
  /**
   * Tier D routing of what the gate cannot read (see unparseablePolicy.ts).
   * Default: 'policy' (owner direction 2026-10-09) when a bot is wired and the
   * entry level is not 'gate-only'; otherwise 'human' (legacy).
   */
  unparseableRouting?: 'human' | 'policy'
  /**
   * Resolves a session's own workspace / scratchpad (owner decision B). Use
   * createSessionContextResolver() from sessionContext.ts. Omitted → the
   * scratchpad exception and bot-route write-target allowance are off.
   */
  sessionContextResolver?: (sessionName: string) => SessionContext | undefined
  /**
   * Per-session passbook (smon-cli): the view / entries and the identity used
   * to scope them, merged into this session's Tier D options. Omitted or
   * returning undefined → no passbook (behaviour unchanged). A throwing
   * resolver is treated as undefined.
   */
  passbookFor?: (sessionName: string) => { passbook?: PassbookView | PassEntry[]; identity?: SessionIdentity } | undefined
  /**
   * Re-notification backoff for the SAME pending request (same session +
   * request signature) after it was escalated: the n-th repeat waits
   * repeatBackoffMs[min(n-1, len-1)]. Reset when the request stops being seen
   * for REPEAT_EPISODE_GAP_MS (the prompt went away). Default [5m, 15m, 30m]
   * (was a flat 60s: 2 weeks of audit = 537 DENY notices, max 31 per request).
   */
  repeatBackoffMs?: number[]
}

/** See ApproverOptions.repeatBackoffMs. */
export const DEFAULT_REPEAT_BACKOFF_MS = [300_000, 900_000, 1_800_000]
/** A request not seen for this long is a new episode (polls run every ~6s while waiting). */
export const REPEAT_EPISODE_GAP_MS = 120_000

/**
 * Escalation severity (mirrors smon-core's EscalationSeverity). The Approver
 * CLASSIFIES; the monitor is the single EMITTER and applies the noise gates.
 *   'critical' → dangerous DENY / tripped safety circuit: bypass all gates.
 *   'manual'   → genuinely needs a human; subject to grace/coalesce.
 *   'routine'  → demoted (read/install/cd-redirect …): logged, not sent.
 */
export type EscalationSeverity = 'critical' | 'manual' | 'routine'

export interface ApprovalResult {
  action: 'approved' | 'rejected' | 'escalated' | 'skipped'
  reason: string
  consecutiveApproves: number
  /** Severity of an escalation/rejection notice (if any). */
  severity?: EscalationSeverity
  /** Manager-facing escalation/rejection text for the monitor to emit. */
  notice?: { message: string }
}

export class Approver {
  private botStrategy?: ApprovalStrategy
  private entryLevel: EntryLevel
  private autoApproveRules?: AutoApproveRules
  private projectPath?: string
  private notifier: NotificationSender
  private dryRun: boolean
  private verbose: boolean
  private cliTypeResolver?: (sessionName: string) => string | undefined
  private permissionExtractor?: (
    cliType: string,
    screen: string
  ) => { kind: string; target: string } | null
  private approvalKeyResolver?: (
    cliType: string,
    screen: string
  ) => { keys: string; sendEnter: boolean; named: boolean } | null
  private escalationDetail: EscalationDetailMode
  private keys: KeySender
  /** Cached policy view for the per-poll decision (KeySender re-checks fresh at fire time). */
  private decisionGate: KeySender

  // Tier D→B transition counter per session (auditability; not for gating).
  private tierTransitions: Map<string, number> = new Map()
  // Map: signature -> timestamp (for TTL-based cleanup)
  private processedRequests: Map<string, number> = new Map()
  // Map: signature -> timestamp (for escalated requests - longer TTL)
  private escalatedRequests: Map<string, number> = new Map()
  // Map: session -> timestamp (for session-level cooldown after approval)
  private sessionCooldowns: Map<string, number> = new Map()

  // ── Layer B: circuit breaker (repeat / effect / rate — breaker.ts) ──
  private readonly breaker: ApprovalBreaker
  private readonly captureScreen?: (sessionName: string) => string | null

  // ── Layer A: parse-failure escalation throttle (escalate at most once / TTL) ──
  // Map: session -> timestamp we last escalated an unparseable/unknown prompt
  private parseFailureEscalated: Map<string, number> = new Map()

  // ── M2c: one-time-per-session migration hint for the RETIRED profile
  // allowedTools auto-approval path (avoid log spam) ──
  private legacyAllowedToolsHinted: Set<string> = new Set()

  // ── Layer C: session-level effectiveness tracking (not requestSig - survives churn) ──
  // Map: session -> { affordance, approvedAt, retryCount }
  private sessionEffect: Map<string, { affordance: string; approvedAt: number; retryCount: number; contextFp: string }> = new Map()
  /** requestSig → prompt-context fingerprint of an `approval-ineffective` escalation. */
  private ineffectiveContext: Map<string, string> = new Map()

  // TTL for processed signatures (10 seconds)
  private readonly SIGNATURE_TTL = 10000
  // TTL for escalated requests (60 seconds - retry escalation if still waiting)
  private readonly ESCALATION_TTL = 60000
  // Cooldown after sending approval to a session (prevents rapid-fire approvals)
  private readonly SESSION_COOLDOWN = 5000
  // Time to wait before treating an approval as "not taking effect"
  private readonly APPROVAL_RETRY_DELAY = 15000
  // Max ineffective retries (per session) before escalating instead of re-approving
  private readonly MAX_APPROVAL_RETRIES = 3

  // ── Circuit breaker config (Layer B) ──
  private readonly unparseableRouting: 'human' | 'policy'
  private readonly sessionContextResolver?: (sessionName: string) => SessionContext | undefined
  private readonly passbookFor?: ApproverOptions['passbookFor']
  private readonly repeatBackoffMs: number[]
  // Map: signature -> { count of notices sent, last notice, last time the sig was seen }
  private repeatState: Map<string, { count: number; lastNotice: number; lastSeen: number }> = new Map()
  private readonly requireVisibleMenu: boolean

  constructor(options: ApproverOptions) {
    this.botStrategy = options.botStrategy
    this.entryLevel = options.entryLevel ?? 'gate-then-bot'
    this.autoApproveRules = options.autoApproveRules
    this.projectPath = options.projectPath
    this.notifier = options.notifier
    this.dryRun = options.dryRun ?? false
    this.verbose = options.verbose ?? false
    this.breaker = new ApprovalBreaker({
      repeat: { n: options.circuitThreshold ?? DEFAULT_BREAKER.repeat.n, windowMs: options.circuitWindowMs ?? DEFAULT_BREAKER.repeat.windowMs },
      rate: { n: options.circuitRateLimit ?? DEFAULT_BREAKER.rate.n, windowMs: options.circuitRateWindowMs ?? DEFAULT_BREAKER.rate.windowMs },
      halfOpenMs: options.circuitCooldownMs ?? DEFAULT_BREAKER.halfOpenMs,
    })
    // Default ON: the live tmux screen (null when unreadable → legacy check).
    //   (Read through the module namespace: test mocks of actions.js may omit it.)
    let capture: ((s: string) => string | null) | undefined
    try { capture = (actions as { captureSession?: (s: string) => string | null }).captureSession } catch { capture = undefined }
    this.captureScreen = options.captureScreen ?? (typeof capture === 'function' ? capture : undefined)
    this.requireVisibleMenu = options.requireVisibleMenu ?? true
    this.cliTypeResolver = options.cliTypeResolver
    this.permissionExtractor = options.permissionExtractor
    this.approvalKeyResolver = options.approvalKeyResolver
    this.keys = new KeySender({
      messengerFrom: options.messengerFrom,
      isNotifyOnly: options.notifyOnlyAtFire ?? options.notifyOnly,
      log: (m) => this.notifier.log(m),
      structuredResponder: options.structuredResponder,
    })
    // Decision-time view (cached policy); shares KeySender's fail-closed check.
    this.decisionGate = new KeySender({ isNotifyOnly: options.notifyOnly, log: (m) => this.notifier.log(m) })
    this.escalationDetail = options.escalationDetail ?? DEFAULT_ESCALATION_DETAIL
    // Owner 2026-10-09 ("sbot by default"): with a bot that is consulted, what
    // the gate cannot read goes to the bot unless dangerous / uninterpretable;
    // gate-only (or no bot) keeps the legacy human-only routing.
    this.unparseableRouting = options.unparseableRouting ??
      (options.botStrategy && this.entryLevel !== 'gate-only' ? 'policy' : 'human')
    this.sessionContextResolver = options.sessionContextResolver
    this.passbookFor = options.passbookFor
    this.repeatBackoffMs = options.repeatBackoffMs ?? DEFAULT_REPEAT_BACKOFF_MS
  }

  /** Record that `sig` was escalated (a notice went out) at `now`. */
  private markEscalated(sig: string, now: number): void {
    this.escalatedRequests.set(sig, now)
    const rs = this.repeatState.get(sig)
    if (rs) { rs.count++; rs.lastNotice = now; rs.lastSeen = now }
    else this.repeatState.set(sig, { count: 1, lastNotice: now, lastSeen: now })
  }

  /** How long a repeat of `sig` stays suppressed after its last notice. */
  private repeatTtl(sig: string): number {
    const n = this.repeatState.get(sig)?.count ?? 0
    if (n < 1 || !this.repeatBackoffMs.length) return this.ESCALATION_TTL
    return Math.max(this.ESCALATION_TTL, this.repeatBackoffMs[Math.min(n - 1, this.repeatBackoffMs.length - 1)])
  }

  /** Tier D options for one session (session context resolved lazily, cached by the resolver). */
  private tierDOptions(sessionName: string): TierDOptions {
    let session: SessionContext | undefined
    try { session = this.sessionContextResolver?.(sessionName) } catch { session = undefined }
    let pb: { passbook?: PassbookView | PassEntry[]; identity?: SessionIdentity } | undefined
    try { pb = this.passbookFor?.(sessionName) } catch { pb = undefined }
    return {
      autoApproveRules: this.autoApproveRules,
      projectPath: this.projectPath,
      unparseableRouting: this.unparseableRouting,
      ...(session ? { session } : {}),
      ...(pb?.passbook ? { passbook: pb.passbook } : {}),
      ...(pb?.identity ? { identity: pb.identity } : {}),
    }
  }

  /** Current escalation-detail mode (for logging/wiring checks). */
  get escalationDetailMode(): EscalationDetailMode {
    return this.escalationDetail
  }

  /**
   * Build a manager-facing notice: the one-line reason, then (per the
   * escalationDetail mode) the parsed target and the screen block. Single place
   * every escalation/rejection path goes through so formats stay identical.
   */
  private buildNotice(
    reasonLine: string,
    screen: string,
    request?: PermissionRequest | null
  ): { message: string } {
    const req = request
      ? { type: request.type, target: request.target, truncated: (request as PermissionRequest & { truncated?: boolean }).truncated === true }
      : null
    return { message: formatEscalationNotice(reasonLine, screen, this.escalationDetail, req) }
  }

  /**
   * Map a CLI adapter's canonical permission kind onto the legacy sbot
   * PermissionRequest {type, action} vocabulary that the Tier D gate and safety
   * evaluation understand. Unknown kinds stay 'unknown' (→ still escalate).
   */
  private canonicalKindToRequest(
    kind: string,
    target: string
  ): PermissionRequest | null {
    let type: PermissionRequest['type']
    let action: string
    switch (kind) {
      case 'exec':
        type = 'bash'
        action = 'execute'
        break
      case 'apply_patch':
        type = 'edit'
        action = 'edit'
        break
      default:
        return null
    }
    return { type, action, target, fullMatch: target, isQuestion: true }
  }

  /**
   * Parse the pending prompt exactly as the gate judges it: CLI-adapter
   * override, false-truncation clearing, screen-wrap unwrapping. `request` is
   * null when the prompt is unparseable/unknown. Pure apart from logging.
   */
  private parsePending(
    sessionName: string,
    screen: string,
    cliType: string | undefined,
    verbose: boolean
  ): { parsed: PermissionRequest | null; request: PermissionRequest | null } {
    const log = (m: string): void => { if (verbose) this.notifier.log(m) }
    let parsed = detectPermissionRequest(screen, cliType)

    // ── M2a-1: canonical target extraction for non-Claude CLIs ──
    // For a non-Claude CLI, the session ADAPTER's structured extraction is
    // AUTHORITATIVE. sbot's Claude-oriented heuristic parser can mis-read a
    // non-Claude screen and return a *bogus, non-'unknown'* request (e.g. it
    // grabs "Environment: local" as a bash command from a codex prompt) — which
    // would silently defeat the deterministic gate. So whenever the session has
    // a CLI adapter extractor (cliType is a real, non-'claude' CLI), we take the
    // adapter's canonical { kind, target } and OVERRIDE the Claude parse. Only
    // when the adapter yields nothing do we keep the Claude-path result.
    // Claude sessions (and unset cliType) keep the original path untouched.
    if (cliType && cliType !== 'claude' && this.permissionExtractor) {
      const canonical = this.permissionExtractor(cliType, screen)
      if (canonical) {
        const rebuilt = this.canonicalKindToRequest(canonical.kind, canonical.target)
        if (rebuilt) {
          log(
            `[DEBUG] ${sessionName}: canonical extract (${cliType}) ${rebuilt.type}:${rebuilt.action} → ${rebuilt.target} (override Claude parse)`
          )
          parsed = rebuilt
        }
      }
    }

    if (!parsed || parsed.type === 'unknown') return { parsed, request: null }
    let request: PermissionRequest = parsed
    // sbot's header/body cross-check flags a fully visible command as truncated
    // when a stale `● Bash(…) ⎿ Waiting…` redraw sits in the captured scrollback
    // (2026-10-10). A complete dialog frame showing exactly this target proves
    // nothing is hidden → clear the flag. Real truncation (no frame / other
    // text) keeps it and stays human-only.
    const tc = clearFalseTruncation(request, screen)
    if (tc.cleared) {
      log(`[DEBUG] ${sessionName}: producer 'truncated' cleared — the whole command is visible in the dialog`)
      request = tc.request
    }
    // Undo the dialog's screen-width wrapping in the command (commandUnwrap.ts):
    // a wrapped tail like `…errors.ts\nsrc/index.ts` must not be judged as a
    // separate command. Real newlines (the CLI would not have wrapped there) stay.
    // A joined tail that is a command of its own (judged alone: MATCH or DENY)
    // means the break may be a real newline → keep the raw target.
    if (request.type === 'bash' && request.target && request.target.includes('\n')) {
      const u = unwrapCommand(request.target, screen)
      const opts = this.tierDOptions(sessionName)
      const base = request
      if (acceptUnwrap(u, (tail) => evaluateTierD(sessionName, { ...base, target: tail, fullMatch: tail }, opts).outcome)) {
        log(`[DEBUG] ${sessionName}: unwrapped ${u.joined} screen wrap(s) in the command (${u.kept} real newline(s) kept)`)
        request = { ...request, target: u.text, fullMatch: u.text }
      } else if (u.joined) {
        log(`[DEBUG] ${sessionName}: ${u.joined} possible wrap(s) not joined — a tail is a command of its own`)
      }
    }
    return { parsed, request }
  }

  /**
   * smon-core ApprovalHandler.describeTarget (0.4.2+): the full target of the
   * pending prompt — the command the gate judges (same parse, never shortened),
   * the URL for a Fetch dialog (sbot ≥2.6.5) — for the live state file and the long-judgment
   * notice. null when no prompt / unparseable (smon-core then shows the prompt
   * block). No side effects: no state, no logging.
   */
  describeTarget(sessionName: string, screen: string): string | null {
    try {
      if (promptOnlyInToolOutput(screen) || idleInputBoxAtBottom(screen)) return null
      const { request } = this.parsePending(sessionName, screen, this.cliTypeResolver?.(sessionName), false)
      return request?.target && request.target.trim() ? request.target : null
    } catch {
      return null
    }
  }

  /**
   * Handle a permission request
   */
  async handlePermission(
    sessionName: string,
    screen: string,
    state: SessionPermissionState
  ): Promise<ApprovalResult> {
    const now = Date.now()

    // ════════════════════════════════════════════════════════════════════
    // LAYER A — Pre-action cross-check (HIGHEST PRIORITY)
    // If the screen cannot be parsed into a concrete permission request (null
    // or type==='unknown'), we MUST NOT auto-approve. Previously this path
    // synthesized a fake "unknown" request and fed it straight to approval —
    // the origin of the runaway. Instead: escalate at most once per session
    // (TTL-throttled) and NEVER call approveSession.
    // ════════════════════════════════════════════════════════════════════
    // Dispatch detection to the session's CLI adapter provider (de-Claude
    // provider wiring). Unknown cliType / no resolver → sbot's default provider
    // or built-in fallback patterns (S3 isolation).
    const cliType = this.cliTypeResolver?.(sessionName)
    // Prompt text that only exists inside tool OUTPUT (a `⎿` block — e.g. a
    // manager's esc.sh printing a worker's dialog) is not this session's prompt:
    // nothing is typed, nothing is escalated (a key would land in the input box).
    if (promptOnlyInToolOutput(screen)) {
      this.notifier.log(`[INFO] ${sessionName}: prompt text only inside tool output — not a pending prompt, skipped`)
      return { action: 'skipped', reason: 'prompt-text-in-tool-output', consecutiveApproves: state.consecutiveApproves }
    }
    // An empty input box at the bottom = no permission dialog is open (the
    // dialog replaces it), whatever prompt text / table borders are above.
    if (idleInputBoxAtBottom(screen)) {
      this.notifier.log(`[INFO] ${sessionName}: empty input box at the bottom — no permission dialog open, skipped`)
      return { action: 'skipped', reason: 'no-dialog-input-box-idle', consecutiveApproves: state.consecutiveApproves }
    }

    const { parsed, request: pending } = this.parsePending(sessionName, screen, cliType, true)

    if (!pending) {
      const lastEsc = this.parseFailureEscalated.get(sessionName)
      if (lastEsc && now - lastEsc < this.ESCALATION_TTL) {
        return {
          action: 'skipped',
          reason: 'unparseable-permission (already escalated)',
          consecutiveApproves: state.consecutiveApproves,
        }
      }
      this.parseFailureEscalated.set(sessionName, now)
      return {
        action: 'escalated',
        reason: 'unparseable-permission',
        consecutiveApproves: state.consecutiveApproves,
        // A screen that reached here has already passed the monitor's dwell (it
        // was stable & non-active for stabilizeMs), so a still-unparseable prompt
        // genuinely needs a human — but it is graced/coalesced, not immediate.
        severity: 'manual',
        notice:
          this.escalationDetail === 'line'
            ? {
                // Legacy 'line' mode keeps the historical short snippet (last 10
                // lines, 120-char cap) so an unparseable prompt is never blind.
                message:
                  `Unparseable/unknown permission prompt — smon will NOT auto-approve. Manual check needed.\n` +
                  buildScreenSnippet(screen, sessionName, 10),
              }
            : this.buildNotice(
                `${this.decisionNotifyOnly(sessionName) ? 'NOTIFY-ONLY: ' : ''}Unparseable/unknown permission prompt — smon will NOT auto-approve. Manual check needed.`,
                screen,
                parsed && parsed.target ? parsed : null
              ),
      }
    }
    const request: PermissionRequest = pending

    // Create unique signature using type + target (not fullMatch which can vary)
    const requestSig = `${sessionName}:${request.type}:${request.action}:${request.target ?? 'unknown'}`
    // Session-scoped affordance (no session prefix) for Layer C effectiveness check
    const affordance = `${request.type}:${request.action}:${request.target ?? 'unknown'}`

    this.notifier.log(`[DEBUG] ${sessionName}: requestSig=${requestSig}`)

    // ════════════════════════════════════════════════════════════════════
    // NOTIFY-ONLY — the session must never receive keys from smon. Skip every
    // decision/firing path (bot, approve, reject, rich response, retries) and
    // just tell the manager, with the deterministic verdict as a reference.
    // ════════════════════════════════════════════════════════════════════
    if (this.decisionNotifyOnly(sessionName)) {
      return this.notifyOnlyNotice(sessionName, screen, request, requestSig, now, state)
    }

    // ════════════════════════════════════════════════════════════════════
    // LAYER B — Circuit breaker OPEN check (breaker.ts, design v2 §12)
    // OPEN for this signature (repeat) or the whole session (rate/effect):
    // do NOT auto-approve until the half-open probe. The trip itself was
    // escalated once (checkFireGuards); repeats while open are skipped.
    // Other signatures keep flowing under a signature-scoped trip.
    // ════════════════════════════════════════════════════════════════════
    const open = this.breaker.peek(sessionName, affordance, now)
    if (open) {
      this.notifier.log(`[DEBUG] ${sessionName}: circuit OPEN (${open.kind}/${open.scope}, ${Math.round(open.retryInMs / 1000)}s left)`)
      return {
        action: 'skipped',
        reason: 'circuit-open',
        consecutiveApproves: state.consecutiveApproves,
      }
    }

    // Session-level cooldown: skip if we recently sent approval to this session
    const lastApproved = this.sessionCooldowns.get(sessionName)
    if (lastApproved && now - lastApproved < this.SESSION_COOLDOWN) {
      this.notifier.log(`[DEBUG] ${sessionName}: Session cooldown active (${now - lastApproved}ms < ${this.SESSION_COOLDOWN}ms)`)
      return {
        action: 'skipped',
        reason: 'Session cooldown',
        consecutiveApproves: state.consecutiveApproves,
      }
    }

    // ════════════════════════════════════════════════════════════════════
    // LAYER C — Session-level effectiveness check
    // Bound to the SESSION (not requestSig) so screen churn that mutates the
    // signature cannot defeat it. If we already approved and the SAME affordance
    // is still waiting past the retry delay beyond MAX retries, the approval is
    // ineffective → escalate instead of re-approving (no runaway).
    // ════════════════════════════════════════════════════════════════════
    const contextFp = promptContextFingerprint(screen)
    const effect = this.sessionEffect.get(sessionName)
    if (effect) {
      if (effect.affordance === affordance && effect.contextFp !== contextFp) {
        // Same command, but the transcript above the dialog moved on: the prior
        // prompt was answered and this is a NEW prompt (a manager re-running
        // `imessenger approve … 1`) → judge it afresh, not as a retry.
        this.notifier.log(`[DEBUG] ${sessionName}: same ${request.type}:${request.action} but a new prompt (context changed) — effectiveness reset`)
        this.sessionEffect.delete(sessionName)
        this.processedRequests.delete(requestSig)
      } else if (effect.affordance !== affordance) {
        // Affordance changed → progress was made; reset effectiveness tracking
        this.sessionEffect.delete(sessionName)
      } else {
        const elapsed = now - effect.approvedAt
        if (elapsed < this.APPROVAL_RETRY_DELAY) {
          // Still within retry window - give the prior approval time to take effect
          this.notifier.log(`[DEBUG] ${sessionName}: approved ${Math.round(elapsed / 1000)}s ago, waiting for effect (retry ${effect.retryCount}/${this.MAX_APPROVAL_RETRIES})`)
          return {
            action: 'skipped',
            reason: 'Already approved (waiting for state change)',
            consecutiveApproves: state.consecutiveApproves,
          }
        }
        if (effect.retryCount >= this.MAX_APPROVAL_RETRIES) {
          // Approval had no effect after MAX retries → escalate, do NOT re-approve
          this.sessionEffect.delete(sessionName)
          this.markEscalated(requestSig, now)
          this.ineffectiveContext.set(requestSig, contextFp)
          return {
            action: 'escalated',
            reason: 'approval-ineffective',
            consecutiveApproves: 0,
            severity: 'manual',
            notice: this.buildNotice(
              `Approval had no effect after ${this.MAX_APPROVAL_RETRIES} retries (same ${request.type}:${request.action} still waiting) — manual check needed.`,
              screen,
              request
            ),
          }
        }
        // else: allow one more retry (retryCount is bumped in performApproval)
        this.notifier.log(`[INFO] ${sessionName}: retrying approval (attempt ${effect.retryCount + 1}/${this.MAX_APPROVAL_RETRIES})`)
      }
    }

    // Already escalated and not expired. Repeats of the SAME pending request
    // back off (repeatBackoffMs); a request unseen for REPEAT_EPISODE_GAP_MS is
    // a new episode (the prompt went away and came back) → notify again.
    // An `approval-ineffective` escalation covers only the prompt it was raised
    // for: once the transcript above the dialog changed, this is a new prompt.
    const ineff = this.ineffectiveContext.get(requestSig)
    if (ineff !== undefined && ineff !== contextFp) {
      this.ineffectiveContext.delete(requestSig)
      this.repeatState.delete(requestSig)
      this.escalatedRequests.delete(requestSig)
      this.processedRequests.delete(requestSig)
    }
    const rs = this.repeatState.get(requestSig)
    if (rs && now - rs.lastSeen > REPEAT_EPISODE_GAP_MS) {
      this.repeatState.delete(requestSig)
      this.escalatedRequests.delete(requestSig)
    } else if (rs) {
      rs.lastSeen = now
    }
    const escalatedAt = this.escalatedRequests.get(requestSig)
    const ttl = this.repeatTtl(requestSig)
    if (escalatedAt && now - escalatedAt < ttl) {
      return {
        action: 'skipped',
        reason: ttl > this.ESCALATION_TTL
          ? `Already escalated (repeat suppressed: next notice in ${Math.ceil((ttl - (now - escalatedAt)) / 1000)}s)`
          : 'Already escalated (waiting for manual handling)',
        consecutiveApproves: state.consecutiveApproves,
      }
    }

    // Already processed and not expired (TTL-based, short-window dedup)
    const processedAt = this.processedRequests.get(requestSig)
    if (processedAt && now - processedAt < this.SIGNATURE_TTL) {
      return {
        action: 'skipped',
        reason: 'Already processed',
        consecutiveApproves: state.consecutiveApproves,
      }
    }
    this.processedRequests.set(requestSig, now)
    this.cleanupExpired(now)

    if (this.verbose) {
      this.notifier.log(`[${sessionName}] Permission: ${request.type}:${request.action} - ${request.target || 'N/A'}`)
    }

    // ════════════════════════════════════════════════════════════════════
    // TIER D — Deterministic Gate (no LLM). Single home for deterministic
    // judgment: safety denylist (DENY) + autoApproveRules + allowedTools + SAFE.
    //   MATCH    → auto-approve (funnels through performApproval safety gates)
    //   DENY     → dangerous; always escalate (never approve, never bot)
    //   NO_MATCH → ambiguous; hand off to Tier B (bot)
    // ════════════════════════════════════════════════════════════════════
    const verdict = evaluateTierD(sessionName, request, this.tierDOptions(sessionName))

    // ════════════════════════════════════════════════════════════════════
    // DENY (safety denylist) — UNIVERSAL hard-guard (WS3).
    // Evaluated BEFORE any MATCH auto-approve AND before the bot at every entry
    // level (L1 gate-only / L2 gate-then-bot / L3 bot-first). A denylisted
    // command is never approved and never reaches the bot — it escalates as
    // CRITICAL immediately. This keeps "denylist pre-blocks the bot" true even
    // for L3, whose bot would otherwise be routed first.
    // ════════════════════════════════════════════════════════════════════
    if (verdict.outcome === 'DENY') {
      this.markEscalated(requestSig, now)
      // Dangerous → CRITICAL: bypass every noise gate, notify the manager now.
      return {
        action: 'escalated',
        reason: verdict.reason,
        consecutiveApproves: 0,
        severity: 'critical',
        notice: this.buildNotice(`${request.type}:${request.action} — DENY (safety): ${verdict.reason}`, screen, request),
      }
    }

    // ── humanOnly NO_MATCH (e.g. sensitive-path operand) — every entry level ──
    // The gate says a human must look: never auto-approve, never ask the bot
    // (L2 hand-off and L3 bot-first alike). Escalates as 'manual', not critical.
    if (verdict.outcome === 'NO_MATCH' && verdict.humanOnly) {
      this.markEscalated(requestSig, now)
      return {
        action: 'escalated',
        reason: `${verdict.reason} (human only)`,
        consecutiveApproves: 0,
        severity: 'manual',
        notice: this.buildNotice(`${request.type}:${request.action} — human review required (bot not consulted): ${verdict.reason}`, screen, request),
      }
    }

    // ════════════════════════════════════════════════════════════════════
    // WS3 L3 — bot-first entry. The denylist hard-guard above has already
    // pre-blocked dangerous commands, so route the bot AHEAD of the Tier D
    // MATCH/SAFE evaluation. On bot abstain, fall back to the Tier D outcome
    // (the bot is NOT invoked a second time). The circuit breaker + visible-menu
    // guards still apply at the firing stage (performApproval), so a bot
    // 'approve' is a request to fire, not an unconditional keystroke.
    //
    // ⚠️ PRODUCTION-ENABLEMENT GATE — do NOT flip bot-first on in real ops yet:
    //   1. e2e-plan §0 (10s busy-wait / stale-decision matching) must be fixed
    //      first — L3 hits those hot-path risks on EVERY permission, not just
    //      the ambiguous ones, so cost/latency and stale-match exposure spike.
    //   2. M1 bot-fault fail-safe (runBot try/catch → human escalate) is now in
    //      place; keep it in place. Without it, a bot throw/timeout under L3
    //      would tear down handlePermission for every request.
    // Until §0 is fixed, gate-then-bot (L2) stays the recommended default.
    // ════════════════════════════════════════════════════════════════════
    if (this.entryLevel === 'bot-first' && this.botStrategy) {
      this.recordTierTransition(sessionName, affordance, 'bot-first')
      const result = await this.runBot(sessionName, screen, request)
      if (result.decision === 'abstain') {
        // Bot declined → fall back to the deterministic outcome.
        if (verdict.outcome === 'MATCH') {
          if (this.verbose) {
            this.notifier.log(`[${sessionName}] bot-first abstain → Tier D MATCH fallback: ${verdict.reason}`)
          }
          return this.fireDeterministicApproval(sessionName, screen, requestSig, affordance, now, state, verdict.reason, request, cliType)
        }
        // NO_MATCH and the bot already abstained → human (no second bot pass).
        this.markEscalated(requestSig, now)
        return {
          action: 'escalated',
          reason: 'bot-first:abstain+tierD:no-match',
          consecutiveApproves: 0,
          severity: 'manual',
          notice: this.buildNotice(`${request.type}:${request.action} — bot abstained and no deterministic match; manual check needed.`, screen, request),
        }
      }
      return this.executeBotDecision(result, sessionName, screen, requestSig, affordance, now, state, request, cliType)
    }

    // ── L1/L2 — Tier D MATCH → deterministic auto-approve ──
    if (verdict.outcome === 'MATCH') {
      if (this.verbose) {
        this.notifier.log(`[${sessionName}] Tier D MATCH: ${verdict.reason}`)
      }
      return this.fireDeterministicApproval(sessionName, screen, requestSig, affordance, now, state, verdict.reason, request, cliType)
    }

    // ── M2c migration hint (one-time per session, NOT silent) ──
    // The profile `allowedTools` auto-approval path has been retired. If THIS
    // request would previously have been auto-approved by the session profile's
    // allowedTools, surface a visible hint so the operator migrates the rule to
    // the regex SSOT (`smon allow add …`). Emitted only on NO_MATCH (i.e. regex
    // + SAFE did not already approve).
    if (!this.legacyAllowedToolsHinted.has(sessionName)) {
      try {
        if (shouldAutoApprove(sessionName, request).approved) {
          this.legacyAllowedToolsHinted.add(sessionName)
          this.notifier.log(
            `[MIGRATE] ${sessionName}: profile allowedTools auto-approval is RETIRED — ` +
            `'${request.type}:${request.target ?? ''}' would previously have auto-approved. ` +
            `Add a regex rule instead: smon allow add '<pattern>'`
          )
        }
      } catch {
        /* profile read failure → no hint, never blocks */
      }
    }

    // ── NO_MATCH → explicit, auditable Tier D→B transition ──
    this.recordTierTransition(sessionName, affordance, 'no-match')

    // L1 gate-only (or no bot configured) → escalate to human (Tier H). The
    // explicit entryLevel check makes L1/L2 a configuration decision, not an
    // implicit "is botStrategy set?" side effect.
    if (!this.botStrategy || this.entryLevel === 'gate-only') {
      this.markEscalated(requestSig, now)
      const why = this.entryLevel === 'gate-only' ? 'gate-only' : 'no bot'
      return {
        action: 'escalated',
        reason: `tierD:no-match (${why})`,
        consecutiveApproves: 0,
        severity: 'manual',
        notice: this.buildNotice(`${request.type}:${request.action} — no deterministic match (entry level: ${this.entryLevel}); manual check needed.`, screen, request),
      }
    }

    // ════════════════════════════════════════════════════════════════════
    // TIER B — Bot Judgment (L2 gate-then-bot). Ambiguous cases only.
    // ════════════════════════════════════════════════════════════════════
    const result = await this.runBot(sessionName, screen, request)
    return this.executeBotDecision(result, sessionName, screen, requestSig, affordance, now, state, request, cliType)
  }

  /**
   * Notify-only notice for a parsed prompt. Deduped per request signature for
   * ESCALATION_TTL (repeat polls answer 'Already escalated', exactly like the
   * normal escalation path, so the monitor's safety net behaves the same).
   * The Tier D verdict is computed for REFERENCE only (pure, no keys, no bot).
   */
  private notifyOnlyNotice(
    sessionName: string,
    screen: string,
    request: PermissionRequest,
    requestSig: string,
    now: number,
    state: SessionPermissionState
  ): ApprovalResult {
    const escalatedAt = this.escalatedRequests.get(requestSig)
    if (escalatedAt && now - escalatedAt < this.ESCALATION_TTL) {
      return {
        action: 'skipped',
        reason: 'Already escalated (notify-only)',
        consecutiveApproves: state.consecutiveApproves,
      }
    }
    this.markEscalated(requestSig, now)
    this.cleanupExpired(now)

    let hint: string
    let severity: EscalationSeverity = 'manual'
    try {
      const v = evaluateTierD(sessionName, request, this.tierDOptions(sessionName))
      if (v.outcome === 'DENY') {
        hint = `would escalate as DENY: ${v.reason}`
        severity = 'critical'
      } else if (v.outcome === 'NO_MATCH' && v.humanOnly) {
        hint = `would escalate to a human (bot not consulted): ${v.reason}`
      } else if (this.botStrategy && this.entryLevel === 'bot-first') {
        hint = `would ask the bot first (tierD: ${v.reason})`
      } else if (v.outcome === 'MATCH') {
        hint = `would auto-approve: ${v.reason}`
      } else if (this.botStrategy && this.entryLevel === 'gate-then-bot') {
        hint = `would ask the bot: ${v.reason}`
      } else {
        hint = `would escalate to a human: ${v.reason}`
      }
    } catch (err) {
      hint = `reference verdict unavailable (${err instanceof Error ? err.message : String(err)})`
    }
    this.notifier.log(`[NOTIFY-ONLY] ${sessionName}: prompt waiting — notice only, no keys (${hint})`)
    return {
      action: 'escalated',
      reason: 'notify-only',
      consecutiveApproves: state.consecutiveApproves,
      severity,
      notice: this.buildNotice(
        `${request.type}:${request.action} — NOTIFY-ONLY: prompt waiting, no keys sent (${hint})`,
        screen,
        request
      ),
    }
  }

  /** Decision-time notify-only check (cached policy; fails closed on error). */
  private decisionNotifyOnly(session: string): boolean {
    return this.decisionGate.notifyOnly(session)
  }

  /** Whether this Approver treats `session` as notify-only (for wiring/logging). */
  isNotifyOnly(session: string): boolean {
    return this.decisionNotifyOnly(session)
  }

  /**
   * Increment (and, when verbose, log) the auditable Tier D→B transition
   * counter for a session. `kind` distinguishes the L2 NO_MATCH hand-off from
   * the L3 bot-first pre-route.
   */
  private recordTierTransition(
    sessionName: string,
    affordance: string,
    kind: 'no-match' | 'bot-first'
  ): void {
    const transitions = (this.tierTransitions.get(sessionName) ?? 0) + 1
    this.tierTransitions.set(sessionName, transitions)
    if (this.verbose) {
      const label = kind === 'bot-first'
        ? 'D→B (bot-first pre-route)'
        : 'D→B (no deterministic match)'
      this.notifier.log(`[TIER-TRANSITION] ${sessionName}: ${label} affordance=${affordance} count=${transitions}`)
    }
  }

  /**
   * Run the Tier B bot on a request and return its raw decision. Callers own
   * how the decision is acted upon (L2 vs L3 abstain semantics differ). Assumes
   * `this.botStrategy` is defined (guarded by the caller).
   *
   * FAIL-SAFE (M1): `botStrategy.decide()` can throw or time out (LLM/session
   * errors). This is awaited on the hot path of handlePermission, so an
   * unhandled rejection would tear down the whole permission decision. We catch
   * it and degrade to a deterministic 'escalate' — i.e. hand the request to a
   * HUMAN. We deliberately do NOT return 'abstain' here: under L3 bot-first,
   * abstain triggers the Tier D fallback (which could auto-approve a SAFE
   * command), and a bot that crashed must never be treated as a silent green
   * light. The underlying error is logged (cause preserved) for diagnosis.
   * L2 (NO_MATCH-only) sees the same escalate fallback, so its behaviour is
   * unchanged for the error path (still Tier H).
   */
  private async runBot(
    sessionName: string,
    screen: string,
    request: PermissionRequest
  ): Promise<BotDecision> {
    if (this.verbose) {
      this.notifier.log(`[${sessionName}] Tier B (bot): ${this.botStrategy!.name}`)
    }
    const context: ApprovalContext = {
      targetSession: sessionName,
      content: screen,
      request,
    }
    try {
      const result = await this.botStrategy!.decide(context)
      if (this.verbose) {
        this.notifier.log(`[${sessionName}] Tier B decision: ${result.decision} (${result.reason})`)
      }
      return result
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err)
      // Always logged (not verbose-gated): a bot fault is operationally relevant.
      this.notifier.log(
        `[ERROR] ${sessionName}: Tier B bot (${this.botStrategy!.name}) threw/timed out — failing safe to human escalate: ${cause}`
      )
      return { decision: 'escalate', reason: `bot-error: ${cause}`, riskLevel: 'dangerous' }
    }
  }

  /**
   * Execute a Tier B bot decision (approve/reject/escalate/abstain). Shared by
   * the L2 NO_MATCH hand-off and the L3 bot-first non-abstain path so both fire
   * through the identical safety-gated approval / escalation logic.
   *
   * NOTE: 'abstain' here maps to escalate (Tier H). The L3 caller intercepts
   * abstain BEFORE calling this to apply its Tier D fallback instead.
   */
  private async executeBotDecision(
    result: BotDecision,
    sessionName: string,
    screen: string,
    requestSig: string,
    affordance: string,
    now: number,
    state: SessionPermissionState,
    request: PermissionRequest,
    cliType?: string
  ): Promise<ApprovalResult> {
    // sbot >= 2.6.4: the prompt being judged closed or changed before the bot
    // answered → the (fail-safe 'escalate') decision belongs to a prompt that
    // is gone. No key, no notice; forget the request so the next poll judges
    // whatever prompt is on screen now.
    if ((result as BotDecision & { discarded?: boolean }).discarded === true) {
      this.notifier.log(`[INFO] ${sessionName}: bot decision discarded (prompt closed/changed while judging: ${result.reason}) — no action, re-judge on next poll`)
      this.processedRequests.delete(requestSig)
      return { action: 'skipped', reason: 'bot-decision-discarded', consecutiveApproves: state.consecutiveApproves }
    }
    switch (result.decision) {
      case 'approve': {
        // WS4 Track3: a RICH structured decision (select/multiSelect/text/
        // selectThenText) fires through the responder; a plain approve (or no
        // structured field) keeps the legacy single-key path. Both funnel through
        // the same Layer A'/circuit hard-guards (checkFireGuards).
        const richResponse = result.structured ? bridgeStructured(result.structured, result.reason) : null
        if (richResponse) {
          return this.performStructuredApproval(
            sessionName, screen, requestSig, affordance, now, state, `tierB:${result.reason}`, richResponse, cliType
          )
        }
        return this.approveWithOption(sessionName, screen, requestSig, affordance, now, state, `tierB:${result.reason}`, request)
      }

      case 'reject': {
        if (this.dryRun) {
          this.notifier.log(`[${sessionName}] DRY RUN: Would reject`)
          return { action: 'skipped', reason: 'dry-run', consecutiveApproves: state.consecutiveApproves }
        }
        const rejected = this.keys.reject(sessionName)
        if (!rejected) {
          this.processedRequests.delete(requestSig)
          return { action: 'skipped', reason: 'reject-failed', consecutiveApproves: state.consecutiveApproves }
        }
        return {
          action: 'rejected',
          reason: result.reason,
          consecutiveApproves: 0,
          severity: 'manual',
          notice: this.buildNotice(`${request.type}:${request.action} rejected — ${result.reason}`, screen, request),
        }
      }

      // 'abstain' = bot deliberately declines (ambiguous) → Tier H, same as escalate.
      case 'escalate':
      case 'abstain': {
        this.markEscalated(requestSig, now)
        const label = result.decision === 'abstain' ? 'ABSTAIN' : 'escalate'
        return {
          action: 'escalated',
          reason: result.reason,
          consecutiveApproves: 0,
          severity: 'manual',
          notice: this.buildNotice(`${request.type}:${request.action} — ${label}: ${result.reason}`, screen, request),
        }
      }

      default:
        return {
          action: 'escalated',
          reason: 'unknown decision',
          consecutiveApproves: state.consecutiveApproves,
          severity: 'manual',
          notice: this.buildNotice(`${request.type}:${request.action} — unexpected decision: ${result.decision}`, screen, request),
        }
    }
  }

  /**
   * Fire a Tier D MATCH auto-approval. For non-Claude CLIs with a resolvable
   * adapter 'yes' key (M2a-3), deliver that raw key via performApproval;
   * otherwise fall back to the Claude number-menu path (approveWithOption).
   * Both funnel through the same performApproval safety gates.
   */
  private fireDeterministicApproval(
    sessionName: string,
    screen: string,
    requestSig: string,
    affordance: string,
    now: number,
    state: SessionPermissionState,
    reason: string,
    request: PermissionRequest,
    cliType: string | undefined
  ): ApprovalResult {
    // ── M2a-3: non-Claude CLIs fire the adapter's raw approval key ──
    // For codex etc., the Claude number-menu resolution can't parse the '›'
    // menu and imessenger's default approve can't press a raw key. If the
    // session's adapter yields a fire-safe 'yes' key, deliver it directly.
    // Claude (and any cliType without a resolved key) keep the legacy path.
    if (cliType && this.approvalKeyResolver) {
      const key = this.approvalKeyResolver(cliType, screen)
      if (key) {
        this.notifier.log(
          `[DEBUG] ${sessionName}: adapter approval key (${cliType}) '${key.keys}'${key.named ? ' (named)' : ''}${key.sendEnter ? ' +Enter' : ''}`
        )
        return this.performApproval(
          sessionName, screen, requestSig, affordance, now, state, reason, undefined, key
        )
      }
    }
    return this.approveWithOption(sessionName, screen, requestSig, affordance, now, state, reason, request)
  }

  /**
   * Resolve the semantically-correct approval option (P1) and either escalate
   * (multi-select / no plain-approve option) or fire via performApproval with
   * the chosen 1-based option index. This runs BEFORE performApproval and does
   * not touch any safety gate — it only decides WHICH key to press.
   */
  private approveWithOption(
    sessionName: string,
    screen: string,
    requestSig: string,
    affordance: string,
    now: number,
    state: SessionPermissionState,
    reason: string,
    request: PermissionRequest
  ): ApprovalResult {
    const sel = resolveApprovalOption(screen)
    if (sel.action === 'escalate') {
      this.markEscalated(requestSig, now)
      return {
        action: 'escalated',
        reason: sel.note,
        consecutiveApproves: 0,
        severity: 'manual',
        notice: this.buildNotice(`${request.type}:${request.action} — ${sel.note}`, screen, request),
      }
    }
    return this.performApproval(sessionName, screen, requestSig, affordance, now, state, reason, sel.index, undefined, sel.label, request)
  }

  /**
   * Fire an approval for a session, guarded by Layer A' (visible menu / empty
   * input box) and Layer B (sliding-window circuit breaker). This is the ONLY
   * path that calls approveSession — every safety gate funnels through here.
   */
  private performApproval(
    sessionName: string,
    screen: string,
    requestSig: string,
    affordance: string,
    now: number,
    state: SessionPermissionState,
    reason: string,
    optionIndex?: number,
    keyOverride?: { keys: string; sendEnter: boolean; named: boolean; expect?: string },
    expectLabel?: string,
    request?: PermissionRequest
  ): ApprovalResult {
    // Layer A' is skipped for an adapter keyOverride (its canFire() ran upstream).
    const guard = this.checkFireGuards(sessionName, screen, requestSig, affordance, now, state, !!keyOverride)
    if ('skip' in guard) return guard.skip

    if (this.dryRun) {
      this.notifier.log(`[${sessionName}] DRY RUN: Would auto-approve (${reason})`)
      return { action: 'skipped', reason: 'dry-run', consecutiveApproves: state.consecutiveApproves }
    }

    // Fire: adapter raw key for non-Claude, else the number-menu option —
    // both via `imessenger key`, through this single guarded path.
    const approved = keyOverride
      ? this.keys.approveKey(sessionName, keyOverride)
      : this.keys.approve(sessionName, optionIndex, expectLabel)
    if (isKeyRefusal(approved)) {
      // imessenger pressed nothing (no dialog / screen ≠ what we judged / no
      // option): never retry blind — a human looks (exit 7/8 policy).
      this.markEscalated(requestSig, now)
      this.notifier.log(`[${sessionName}] key refused (${approved.refused}) — escalating: ${approved.detail}`)
      return {
        action: 'escalated',
        reason: `key-refused:${approved.refused}`,
        consecutiveApproves: 0,
        severity: 'manual',
        notice: this.buildNotice(`approval key not pressed — ${approved.detail}; manual check needed.`, screen, request),
      }
    }
    if (!approved) {
      this.processedRequests.delete(requestSig)
      return { action: 'skipped', reason: 'approve-failed', consecutiveApproves: state.consecutiveApproves }
    }

    return this.recordApproval(sessionName, screen, affordance, now, guard.window, state, reason)
  }

  /**
   * WS4 Track3 — fire a RICH structured decision via the injected responder,
   * behind the SAME Layer A'/circuit hard-guards + post-fire bookkeeping as the
   * legacy key path (performApproval). "Decide=Approver, encode/deliver=responder":
   * this owns the guards; the responder only presses keys.
   */
  private async performStructuredApproval(
    sessionName: string,
    screen: string,
    requestSig: string,
    affordance: string,
    now: number,
    state: SessionPermissionState,
    reason: string,
    response: StructuredResponse,
    cliType?: string
  ): Promise<ApprovalResult> {
    // No responder wired (the watch daemon). A `select N` whose option N is a
    // plain one-time approve goes through the ORDINARY approval-key path (same
    // pre-fire re-check / Layer A' / circuit guards in performApproval).
    // Remember / reject / other options and the other rich kinds still go to a
    // human, with the reason (live bug 2026-10-09: 28 needless escalations).
    if (!this.keys.hasStructuredResponder && response.kind === 'select') {
      const sel = resolveBotSelect(screen, response.index)
      if (sel.action === 'fire') {
        return this.performApproval(sessionName, screen, requestSig, affordance, now, state, `${reason} (${sel.note})`, sel.index, undefined, sel.label)
      }
      this.markEscalated(requestSig, now)
      return {
        action: 'escalated',
        reason: 'rich-response:select-not-approve',
        consecutiveApproves: 0,
        severity: 'manual',
        notice: this.buildNotice(`${sel.note}; manual check needed.`, screen),
      }
    }
    // Other rich kinds with no responder → cannot deliver. Fail SAFE to a human
    // (never silently drop, never fall through to a wrong single-key approve).
    if (!this.keys.hasStructuredResponder) {
      this.markEscalated(requestSig, now)
      return {
        action: 'escalated',
        reason: 'rich-response:no-responder',
        consecutiveApproves: 0,
        severity: 'manual',
        notice: this.buildNotice(`${response.kind} response but no responder configured; manual check needed.`, screen),
      }
    }

    // Same hard-guards as the key path (rich prompts have a visible menu → A' applies).
    const guard = this.checkFireGuards(sessionName, screen, requestSig, affordance, now, state, false)
    if ('skip' in guard) return guard.skip

    if (this.dryRun) {
      this.notifier.log(`[${sessionName}] DRY RUN: Would fire structured (${response.kind}) — ${reason}`)
      return { action: 'skipped', reason: 'dry-run', consecutiveApproves: state.consecutiveApproves }
    }

    let ok = false
    let ops: string[] = []
    try {
      const res = await this.keys.structured(sessionName, response, cliType)
      ok = res.ok
      ops = res.ops
    } catch (err) {
      // The responder is contracted never to throw, but guard anyway.
      const cause = err instanceof Error ? err.message : String(err)
      this.notifier.log(`[ERROR] ${sessionName}: structured responder threw — ${cause}`)
      ok = false
    }
    if (!ok) {
      this.processedRequests.delete(requestSig)
      return { action: 'skipped', reason: 'structured-fire-failed', consecutiveApproves: state.consecutiveApproves }
    }
    if (this.verbose) {
      this.notifier.log(`[${sessionName}] structured fire (${response.kind}) ok — ops: ${ops.join(',')}`)
    }
    return this.recordApproval(sessionName, screen, affordance, now, guard.window, state, reason)
  }

  /**
   * Shared fire hard-guards (Layer A' visible-menu + Layer B circuit breaker).
   * Returns the filtered sliding window on success (for recordApproval to extend)
   * or a terminal skip/escalate ApprovalResult. `allowNoMenu` skips Layer A'
   * (used for adapter keyOverride whose canFire ran upstream).
   */
  private checkFireGuards(
    sessionName: string,
    screen: string,
    requestSig: string,
    affordance: string,
    now: number,
    state: SessionPermissionState,
    allowNoMenu: boolean
  ): { ok: true; window: number[] } | { skip: ApprovalResult } {
    const suppressed = (why: string): { skip: ApprovalResult } => {
      this.notifier.log(`[INFO] ${sessionName}: approval suppressed — ${why}`)
      this.processedRequests.delete(requestSig)
      return { skip: { action: 'skipped', reason: `suppressed:${why}`, consecutiveApproves: state.consecutiveApproves } }
    }

    // ── STRAY-INPUT GUARD — the prompt must still be open right now ──
    //   The detection-time screen can be tens of seconds old (bot decision).
    //   If the prompt closed meanwhile, a key would land in normal input
    //   (live bug 2026-10-09: workers received a stray '1'). Re-read the screen;
    //   its bottom must still show the same prompt. Unreadable → legacy check.
    let fireScreen = screen
    if (this.captureScreen) {
      let fresh: string | null = null
      try { fresh = this.captureScreen(sessionName) } catch { fresh = null }
      if (fresh !== null) {
        if (!sameBottom(screen, fresh)) return suppressed('prompt-closed-before-fire')
        fireScreen = fresh
      }
    }

    // ── LAYER A' — Visible menu required + input box empty ──
    if (this.requireVisibleMenu && !allowNoMenu) {
      const gate = canFireApproval(fireScreen)
      if (!gate.ok) return suppressed(gate.reason)
    }

    // ── LAYER B — circuit breaker (repeat / effect / rate, breaker.ts) ──
    const b = this.breaker.check(sessionName, affordance, now)
    if (!b.ok) {
      this.sessionEffect.delete(sessionName)
      const what = b.kind === 'repeat'
        ? `the same request approved ${b.count}× within ${Math.round(this.breaker.config.repeat.windowMs / 1000)}s`
        : b.kind === 'rate'
          ? `${b.count} approvals within ${Math.round(this.breaker.config.rate.windowMs / 1000)}s (ceiling)`
          : `approval had no effect ${b.count}× in a row`
      if (!b.notify) {
        return { skip: { action: 'skipped', reason: 'circuit-open', consecutiveApproves: state.consecutiveApproves } }
      }
      return {
        skip: {
          action: 'escalated',
          reason: `circuit-open (${b.kind})`,
          consecutiveApproves: 0,
          severity: 'critical',
          notice: this.buildNotice(
            `Circuit OPEN (${b.kind}, ${b.scope}): ${what}. Auto-approval of ${b.scope === 'signature' ? 'this request' : 'this session'} paused ${Math.round(b.retryInMs / 1000)}s, then one probe — manual check needed.`,
            screen
          ),
        },
      }
    }

    return { ok: true, window: [] }
  }

  /**
   * Shared post-fire bookkeeping: record the approval in the sliding window
   * (Layer B), set the session cooldown, and update Layer C effectiveness.
   * Used by BOTH the legacy key path and the structured responder path so their
   * circuit/cooldown/effectiveness accounting is identical.
   */
  private recordApproval(
    sessionName: string,
    screen: string,
    affordance: string,
    now: number,
    window: number[],
    state: SessionPermissionState,
    reason: string
  ): ApprovalResult {
    void window
    this.breaker.record(sessionName, affordance, now)
    this.sessionCooldowns.set(sessionName, now)

    const prev = this.sessionEffect.get(sessionName)
    this.sessionEffect.set(sessionName, {
      affordance,
      approvedAt: now,
      retryCount: prev && prev.affordance === affordance ? prev.retryCount + 1 : 0,
      contextFp: promptContextFingerprint(screen),
    })

    return { action: 'approved', reason, consecutiveApproves: state.consecutiveApproves + 1 }
  }

  /** Drop expired entries from the short-lived dedup/escalation maps. */
  private cleanupExpired(now: number): void {
    for (const [sig, timestamp] of this.processedRequests) {
      if (now - timestamp > this.SIGNATURE_TTL) this.processedRequests.delete(sig)
    }
    for (const [sig, timestamp] of this.escalatedRequests) {
      if (now - timestamp > this.repeatTtl(sig)) this.escalatedRequests.delete(sig)
    }
    for (const [sig, rs] of this.repeatState) {
      if (now - rs.lastSeen > REPEAT_EPISODE_GAP_MS) this.repeatState.delete(sig)
    }
    for (const [session, timestamp] of this.parseFailureEscalated) {
      if (now - timestamp > this.ESCALATION_TTL) this.parseFailureEscalated.delete(session)
    }
    const maxEffectAge = this.APPROVAL_RETRY_DELAY * (this.MAX_APPROVAL_RETRIES + 1)
    for (const [session, entry] of this.sessionEffect) {
      if (now - entry.approvedAt > maxEffectAge) this.sessionEffect.delete(session)
    }
    for (const sig of this.ineffectiveContext.keys()) {
      if (!this.escalatedRequests.has(sig)) this.ineffectiveContext.delete(sig)
    }
  }

  /** Name of the Tier B (bot) strategy, or 'none' in deterministic-only mode. */
  get botStrategyName(): string {
    return this.botStrategy?.name ?? 'none'
  }

  /** Number of Tier D→B transitions observed for a session (auditability). */
  getTierTransitions(sessionName: string): number {
    return this.tierTransitions.get(sessionName) ?? 0
  }
}
