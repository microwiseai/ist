/**
 * SessionMonitor - Core monitoring loop
 *
 * Monitors multiple sessions and coordinates with Notifier and ApprovalHandler.
 * Uses @ist/detector-client for server-based detection (server required).
 */

import { execSync } from 'child_process'
import { userInfo } from 'os'
import { GuardedInboxProcessor } from './inboxGuard.js'
import { DetectionClient, SessionStatus } from '@ist/detector-client'
import { getDetectionServer, getLoggedInUserId } from '@ist/connection-config'
import { Notifier, EventType } from './notifier.js'
import type { DeliveryOutcome } from './messenger.js'
import { normalizeSessionName } from './sessionName.js'
import { evaluateStall, hashScreen, StallEvaluator } from './stall.js'
import {
  looksActive,
  evaluateStabilization,
  shouldEmitAfterGrace,
  evaluateIdleSettle,
  classifyWaitingScreen,
  activeStuckSignature,
  ACTIVE_STUCK_FACTOR,
  shouldAlertWaitingHardCap,
  WAITING_HARD_CAP_FACTOR,
  WAITING_EPISODE_GAP_MS,
  shouldAlertResubscribe,
  EscalationSeverity,
} from './noise.js'
import { PromptCapturer, extractPromptBlock, type PromptCapturerOptions } from './promptCapture.js'
import {
  LIVE_HEARTBEAT_MS,
  defaultLiveStateDir,
  flushLiveState,
  liveStateKey,
  pruneDeadLiveStates,
  registerLiveContributor,
  unregisterLiveContributor,
  type LiveRole,
  type LiveSessionState,
} from './liveState.js'
import {
  gateVerdict,
  hasPermissionTrace,
  emptySuppression,
  recordSuppression,
  suppressionSummaryMessage,
  UNPARSEABLE_RECHECK_MS,
  type SuppressionState,
} from './unparseableFilter.js'
import { AuthGuard, type AuthGuardOptions } from './authGuard.js'
import type { SessionSource } from './sessionSource.js'

export { EscalationSeverity } from './noise.js'

export type SessionState = 'idle' | 'working' | 'waiting' | 'stopped'

export { EventType }

/**
 * Permission state passed to ApprovalHandler
 */
export interface SessionPermissionState {
  consecutiveApproves: number
}

/**
 * Result returned from ApprovalHandler
 */
export interface ApprovalResult {
  action: 'approved' | 'rejected' | 'escalated' | 'skipped'
  reason: string
  consecutiveApproves: number
  /**
   * Noise-reduction severity of an escalation/rejection notice (if any).
   *   'critical' → dangerous DENY / tripped safety circuit: bypass ALL noise
   *                gates (dwell / grace / coalesce) and notify the manager NOW.
   *   'manual'   → genuinely needs a human, but subject to grace/coalesce.
   *   'routine'  → demoted (read/install/cd-redirect …): logged, not sent to
   *                the manager.
   * The Approver now returns escalation text via `notice` instead of calling the
   * notifier directly; the monitor is the single emitter and applies the gates.
   */
  severity?: EscalationSeverity
  /** Escalation/rejection body for the monitor to emit (when action warrants). */
  notice?: { message: string }
}

/**
 * Interface for approval handling - injected instead of concrete Approver class
 * This allows smon-core to remain independent of @ist/sbot
 */
export interface ApprovalHandler {
  handlePermission(
    session: string,
    screen: string,
    state: SessionPermissionState
  ): Promise<ApprovalResult>
  /**
   * Optional: forget all per-session memory (escalation TTL caches, parse-
   * failure throttles, cooldowns). Called when the session's tmux disappears,
   * so a restarted session is judged from scratch (QA 1003 MED4).
   */
  resetSession?(session: string): void
  /**
   * Optional: the target the bot is about to judge (parsed command / path), in
   * full. Shown in the live state file and the long-judgment notice. Without
   * it (or when it returns null) the prompt block on screen is used.
   */
  describeTarget?(session: string, screen: string): string | null
}

export interface MonitorOptions {
  notifySession: string
  interval?: number
  verbose?: boolean
  dryRun?: boolean
  approvalHandler?: ApprovalHandler  // Optional - if not provided, escalates all permissions
  waitingThreshold?: number  // ms, alert if waiting exceeds this (default: 40000)
  serverUrl?: string         // detection-server URL (default: from @ist/connection-config)
  userId?: string            // user ID for session isolation (default: from os.userInfo)
  patterns?: string[]        // Original patterns for dynamic session detection
  expandPatternFn?: (pattern: string) => string[]  // Function to expand patterns
  stallThreshold?: number    // ms; Layer 2 stall backstop. 0 = off (opt-in, default 0)
  stallEvaluator?: StallEvaluator  // adapter re-check (injected); required for the backstop to fire
  // ── Noise-reduction gates (all opt-in in core; CLI enables by default) ──
  stabilizeMs?: number       // (A) dwell: continuous-blocked time before a prompt is 'settled'. 0 = off
  approverGraceMs?: number   // (B) grace: continuous-blocked time before a soft escalation is emitted. 0 = off
  longJudgmentNoticeMs?: number  // one INFO notice per prompt once a bot judgment runs this long (default 300000; 0 = off). Never an escalation.
  /**
   * sbot over-judging ('과잉고민', owner 2026-10-24): a bot judgment in flight
   * longer than this escalates the prompt to the manager ONCE (per prompt
   * identity). The judgment itself is not cut. Core default 0 = off (opt-in;
   * smon-cli enables it from config judgmentTimeoutMs, default 120000).
   * Only bot (judging) time counts — a human being slow is never escalated.
   * Note: with judgmentTimeoutMs < longJudgmentNoticeMs (CLI defaults 120000 <
   * 300000) the judgment is escalated first, so the long-judgment notice is in
   * practice not sent.
   */
  judgmentTimeoutMs?: number
  liveStateDir?: string | null   // live per-session state file dir (default: $SMON_LIVE_DIR or ~/.ist/smon/live); null = off
  liveRole?: LiveRole            // role recorded for this monitor's sessions in the live file (default 'primary'; smon-cli self-watch → 'self-watch', approve-only → 'approve')
  /**
   * Repeat alerts for a prompt that stays pending (explicit opt-in, owner
   * policy 1003): re-alert every `pendingRealertMs` since its last alert.
   * Default 0 = never — each prompt is alerted exactly once.
   */
  pendingRealertMs?: number
  /** Alias of pendingRealertMs (CLI `--realert <ms>`). */
  realertMs?: number
  hasApproverAttached?: (session: string) => boolean  // (B) fast-path: session-meta approver detection
  notifyIdle?: boolean       // (F) send [IDLE] 'Ready for input' notifications. Default false
  /**
   * Prompt capture (CLI-agnostic question-screen collection). Off in core unless
   * provided; the smon CLI enables it by default (config promptCapture.enabled,
   * --no-prompt-capture). Pass options or a ready PromptCapturer. Capture is
   * async + never-throw: it can never affect monitoring / approval.
   */
  promptCapture?: PromptCapturerOptions | PromptCapturer | false
  /**
   * Format a screen-bearing monitor alert (40s waiting safety net, stall
   * backstop) as `reasonLine` + screen block, so these alerts share the exact
   * format of Approver escalations (the CLI injects smon-approval's
   * formatEscalationNotice bound to the configured escalationDetail mode).
   * Unset → legacy one-line alerts. Must not throw (guarded anyway).
   */
  screenDetailFormatter?: (reasonLine: string, screen: string) => string
  /**
   * Notify-only policy (true ⇒ smon must send NO keys to that session). The
   * monitor applies it to inbox auto-delivery (paste+Enter into the target
   * pane); the Approver applies the same policy to every approval keystroke.
   * Called for ANY session with a pending inbox, not only watched ones.
   */
  notifyOnly?: (session: string) => boolean
  /**
   * Prompt detector for the inbox guard (is a permission dialog / menu on the
   * target pane?). Default: promptSignal.isPromptScreen. The CLI adds the shared
   * smon-approval prompt-region extractor.
   */
  inboxPromptDetector?: (screen: string) => boolean
  /**
   * Auth guard (opt-in in core; the smon CLI enables it). Makes smon notice when
   * the detection-server rejects its IST token: after N no-status resubscribes it
   * probes the REST API, and on 401 it escalates ONCE (ERROR), pauses the resubscribe loop and the
   * 30s "No server status" WARNING, re-probes with a long backoff, and reconnects
   * (re-auth) by itself when ~/.ist/credentials.json changes. It also sends
   * token-expiry warnings (D-3 / D-1 / 1h / expired), each once. `false`/unset = off.
   */
  authGuard?: AuthGuardOptions | false
  /**
   * Session source (passbook §3.2-1): when set, the watched set follows
   * `sessionSource.list()` — sessions that appear are added (and subscribed),
   * sessions missing from `sessionRemoveAfterMisses` consecutive listings are
   * removed (unsubscribed, per-session memory dropped). Names passed to the
   * constructor stay pinned (never removed by the source). A listing of `null`
   * (enumeration failed) changes nothing.
   */
  sessionSource?: SessionSource
  /** Re-list interval for `sessionSource` (ms, default 3000). */
  sessionSourceIntervalMs?: number
  /** Consecutive listings a session must be missing from before removal (default 2). */
  sessionRemoveAfterMisses?: number
  /** Called after the watched set changed through the source (added / removed names). Must not throw. */
  onSessionsChanged?: (change: { added: string[]; removed: string[] }) => void
  /** Per-session notice recipient (passbook §3.2-4, e.g. createRecipientResolver). Null → notifySession. */
  resolveRecipient?: (session: string) => string | null
}

interface SessionInfo {
  name: string
  lastState: SessionState
  lastNotifiedState: SessionState | null
  consecutiveApproves: number
  waitingSince: number | null  // timestamp when waiting started
  lastWaitingAlert: number | null  // last threshold alert timestamp
  /**
   * Owner policy 1003 — one alert per prompt: promptIdentitySig → time of the
   * alert DELIVERED for it in this waiting episode (any kind: approver
   * escalation, held unparseable, safety net, hard cap). Set only once the
   * deliverer confirms delivery (1009) — see alertInFlight. Cleared on progress
   * (smon approve / reject), at episode end and on session stop — NOT on a
   * server flap.
   */
  alerted: Map<string, number>
  /**
   * promptIdentitySig → emit time of an alert queued / held (e.g. manager
   * dialog open) but not yet delivered. Suppresses duplicates like `alerted`
   * does; moved to `alerted` on delivery. A failed delivery KEEPS it (one
   * prompt = one escalation): the same escalation is re-sent with backoff, or,
   * when its text may sit in the recipient's input box (exit 3 / killed send),
   * only re-checked, never re-typed. Removed only on a stale drop (the prompt
   * is gone). Cleared together with alerted.
   */
  alertInFlight: Map<string, number>
  /** promptIdentitySig of the screen last handled, and since when it has been on screen. */
  curIdentity: string | null
  curIdentitySince: number | null
  lastApprovalAttempt: number | null  // timestamp of last approval attempt (for cooldown)
  serverStatus: SessionStatus | null  // latest status from server
  tailContent: string | null  // terminal tail content for permission handling
  noStatusSince: number | null  // timestamp when serverStatus was first null (for auto-recovery)
  resubscribeFailures: number  // consecutive no-status resubscribes (reset when a status arrives)
  resubscribeAlerted: boolean  // manager already told about this no-status streak
  lastNoAgentLog: number | null  // last time we logged 'no agent running'
  escalationReason: string | null  // reason from last escalation decision
  // ── Layer 2 stall backstop tracking (non-waiting states) ──
  lastScreenHash: string | null  // hash of last captured screen
  lastScreenChangeAt: number | null  // when the screen last changed
  lastStallCapture: number | null  // last time we captured for stall check (throttle)
  lastStallAlert: number | null  // last stall alert timestamp (episode throttle)
  // ── Noise-reduction dwell/grace tracking (A/B) ──
  blockedSince: number | null  // when the current continuously-blocked prompt episode began
  blockedSig: string | null    // stable signature at the start of the blocked episode
  // ── (D) Idle-settle debounce tracking ──
  idleSince: number | null     // when the current continuous-idle episode began (null = not idle)
  workSince: number | null     // when the current continuous-working run began (for re-arm)
  idleArmed: boolean           // whether a settled idle may fire a notification (re-armed by sustained work)
  // ── (E') 'active' waiting backstop: an 'active'-classified waiting screen that never changes ──
  activeWaitSig: string | null        // signature of the current unchanged 'active' waiting screen
  activeWaitSince: number | null      // when that unchanged 'active' screen was first seen
  activeWaitAlertedSig: string | null // 'active' screen already alerted in this waiting episode
  // ── (E'') absolute cap: continuous server-'waiting' episode, screen-independent ──
  serverWaitingSince: number | null   // first poll of the current continuous server 'waiting' run
  hardCapAlerted: boolean             // hard-cap alert already sent in this run
  /**
   * Bot-in-flight (owner 2026-10-10): when the approver call (gate → sbot
   * judgment) for this session started; null = none pending. While set, the
   * waiting clocks are paused and no 'Waiting for Ns' / hard-cap alert is
   * emitted. No time limit (owner 2026-10-10): elapsed time is never a reason
   * to escalate. Only the call settling ends it — the bot answered (approve →
   * done, escalate → manager), the bot process/session died (the approver
   * returns escalate / throws), or the judged prompt closed/changed (the
   * approver drops the stale result; the next poll re-judges the new prompt).
   *
   * Narrow exception (owner 2026-10-24): the rule above still holds for HUMAN
   * waiting time — a manager answering late is never a reason to escalate.
   * Only a BOT judgment (this in-flight call, live 'waiting:judging') running
   * longer than `judgmentTimeoutMs` is escalated once per prompt as sbot
   * over-judging ('과잉고민'), routing the prompt to a human. The call is not
   * cut: if the bot later approves, the prompt moves on and the escalation goes
   * stale; if it escalates, the once-per-prompt mark suppresses a duplicate.
   * Off when judgmentTimeoutMs = 0 (core default; smon-cli passes its config).
   */
  approvalInFlightSince: number | null
  /** What the in-flight judgment is about (full text); null when none. */
  approvalInFlightTarget: string | null
  /** Prompt identity of the in-flight judgment (long-notice once per prompt). */
  approvalInFlightIdentity: string | null
  /** Prompt identity the long-judgment notice was last sent for. */
  longJudgmentNoticeFor: string | null
  /** Prompt identity the judgment-timeout ('과잉고민') escalation was last emitted for. */
  judgmentTimeoutFor: string | null
  /** Last escalation emitted in this waiting episode (live state 'waiting:escalated'); null = none. */
  lastEscalation: { at: number; reason: string; file: string | null; delivery: 'queued' | 'delivered' | 'failed'; identity: string | null } | null
  // ── Prompt capture ──
  captureId: string | null     // captureId of the block currently on screen (links approver decision)
  nonWaitingSince: number | null      // start of the current continuous non-'waiting' run (episode-gap hysteresis)
  /**
   * stale-esc 1003: the session's tmux died; the status/screen we hold (and the
   * client's status cache) describe the dead process. Until the server pushes a
   * status again, nothing is judged from them.
   */
  awaitingFreshStatus: boolean
  /** (A) prompt-region sig of the last prompt seen in this waiting episode (hard-cap progress). */
  hardCapPromptSig: string | null
  /** Last time the server pushed a status for this session (stale-push detection). */
  lastStatusAt: number | null
  /**
   * The current state was synthesized from a tmux capture (link down / stale
   * push), not reported by the server. NEVER auto-approved or rejected — only
   * escalations / safety net (QA b6baef5 HIGH: keys typed into a bare shell).
   */
  synthesized: boolean
  /** Stale-push probe: a live prompt seen on screen while the server said non-waiting. */
  staleProbe: { identity: string; since: number; checkedAt: number; confirmed: boolean } | null
  /** (A) a non-waiting / 'active' poll was seen since hardCapPromptSig was recorded. */
  leftWaitingSincePrompt: boolean
}

/**
 * Normalize a captured pane into a *stable* form for the waiting-alert dedup
 * signature. Strips the churn that changes every poll but carries no real
 * meaning — spinner glyphs, elapsed-time / token counters, and trailing
 * whitespace / blank lines — so the signature only shifts when the actual
 * prompt text changes. Without this, a static permission prompt would produce a
 * new hash each cycle (spinner frame / seconds tick) and re-alert forever.
 */
export function normalizeWaitingSignature(text: string): string {
  return text
    .split('\n')
    .map((line) =>
      line
        // Braille spinner frames (Claude/other CLIs animate with these)
        .replace(/[⠀-⣿]/g, '')
        // Misc spinner / bullet / separator glyphs
        .replace(/[|/\\●○◐◓◑◒◴◵◶◷✢✳✶✷✻✽·•*-]/g, ' ')
        // Elapsed-time & token counters: "45s", "1.2k", "3m", "2h"
        .replace(/\b\d+(?:\.\d+)?\s*[smhk]\b/gi, ' ')
        // Token up/down counts: "↑ 1234", "↓ 12"
        .replace(/[↑↓]\s*\d+/g, ' ')
        .replace(/\btokens?\b/gi, ' ')
        .replace(/\besc to interrupt\b/gi, ' ')
        // Collapse whitespace + trim trailing/leading
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter((line) => line.length > 0)
    .join('\n')
}

/** Bottom lines that hold a dialog's question / options / target (= TRACE_WINDOW). */
export const PROMPT_REGION_LINES = 15

const bottomRegion = (screen: string): string =>
  normalizeWaitingSignature(screen.split('\n').filter((l) => l.trim()).slice(-PROMPT_REGION_LINES).join('\n'))

/**
 * Signature of the bottom prompt region (where a live dialog sits), used for
 * "same dialog" checks. Digits / percentages are churn (progress %, clocks,
 * context-left counters — QA HIGH a) and do not count; the option cursor does
 * (a human moving it is interacting with the dialog).
 */
export function promptRegionSig(screen: string): string {
  return hashScreen(bottomRegion(screen).replace(/\d+(?:[.,]\d+)?\s*%?/g, '#'))
}

/**
 * The prompt's IDENTITY — what the manager is alerted about, once (owner
 * policy 1003). Like promptRegionSig but also blind to the option cursor and
 * selection glyphs, so neither a moving cursor nor any counter makes the same
 * prompt look new (QA HIGH c: the hard-cap clock restarted on every poll).
 */
export function promptIdentitySig(screen: string): string {
  return hashScreen(
    bottomRegion(screen)
      .replace(/\d+(?:[.,]\d+)?\s*%?/g, '#')
      .replace(/[❯›▸>→➜▶❱]/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .split('\n').map((l) => l.trim()).join('\n')
  )
}

const hasPromptAffordance = (screen: string): boolean =>
  classifyWaitingScreen(screen) === 'prompt' || hasPermissionTrace(screen)

export type EscalationFreshness =
  | { ok: true }
  | { ok: false; why: 'input-box' | 'prompt-gone' | 'screen-changed' | 'session-gone' }

/**
 * stale-esc (1002/1003) pre-emit check: is the prompt an escalation was decided
 * on still live at the BOTTOM of a fresh capture? Pure.
 *   - input box visible             → the dialog is gone ('input-box')
 *   - decision screen had a prompt affordance, fresh one has none at the
 *     bottom (it scrolled into history / was answered) → 'prompt-gone'
 *   - `sameTarget`: the bottom prompt region changed (other dialog, other
 *     target, or a human moving the cursor in it) → 'screen-changed'
 * `fresh` null (capture failed / empty) → cannot verify → ok (the F2 delivery
 * check and the backstops still apply).
 */
export function verifyEscalationFreshness(
  decisionScreen: string,
  fresh: string | null,
  opts: { sameTarget: boolean },
): EscalationFreshness {
  if (!fresh) return { ok: true }
  if (gateVerdict(fresh) === 'input-box') return { ok: false, why: 'input-box' }
  if (hasPromptAffordance(decisionScreen) && !hasPromptAffordance(fresh)) return { ok: false, why: 'prompt-gone' }
  if (opts.sameTarget && promptRegionSig(decisionScreen) !== promptRegionSig(fresh)) return { ok: false, why: 'screen-changed' }
  return { ok: true }
}

/**
 * Session state judged from a direct tmux capture alone (no server status) —
 * used while the detection-server link is down, and to catch a server status
 * that stopped being pushed (1003: 'idle' frozen for 70 min). Pure.
 * A visible input box (incl. a text question answered in it) is NOT a pending
 * prompt; a dialog / tty prompt at the bottom is. null = nothing to judge.
 */
export function screenPrimary(screen: string | null): 'waiting' | 'active' | 'idle' | null {
  if (!screen) return null
  const verdict = gateVerdict(screen)
  if (verdict === 'tty') return 'waiting'
  if (verdict === 'input-box' || verdict === 'question') return looksActive(screen) ? 'active' : 'idle'
  if (verdict === 'trace' || classifyWaitingScreen(screen) === 'prompt') return 'waiting'
  return looksActive(screen) ? 'active' : 'idle'
}

/** Supervisor reconnect backoff once detector-client's own retries are exhausted (ms). */
export const LINK_RECONNECT_BACKOFF_MS: readonly number[] = [3000, 6000, 12000, 24000, 48000, 60000]
/** The manager is told about a lost detection-server link once it has been down this long (once; recovery once). */
export const LINK_DOWN_ALERT_MS = 60_000
/**
 * At most one link-down notice (and its recovery notice) per this window; later
 * outages in it are counted and summed into the next notice (QA LOW).
 */
export const LINK_NOTICE_COOLDOWN_MS = 30 * 60_000
/** A live prompt on screen with NO server push since it appeared, this long → the server status is stale. */
export const STALE_PROMPT_MS = 30_000
const STALE_CHECK_INTERVAL = 5000

const DEFAULT_INTERVAL = 1500
const DEFAULT_PENDING_REALERT_MS = 0  // owner policy 1003: one alert per prompt; repeats only when set (> 0)
/** A held unparseable dialog that keeps changing is escalated after this many re-checks (QA HIGH a). */
export const HELD_MAX_RECHECKS = 3
/**
 * Re-send of an escalation whose delivery failed with NOTHING typed (busy
 * target gave up, backlog dropped, error): the SAME escalation (same line,
 * same screen file) after these delays (last one repeats). One prompt = one
 * escalation — a failure never makes a new one.
 */
export const ESCALATION_RESEND_BACKOFF_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000, 300_000]
/**
 * exit 3 / killed send: the text may sit in the recipient's input box. It is
 * NEVER typed again (that stacks duplicates in the box); the recipient pane is
 * only re-checked after these delays (last one repeats).
 */
export const INPUT_PENDING_RECHECK_MS: readonly number[] = [10_000, 30_000, 60_000, 120_000, 300_000]

/** Bottom lines of the recipient screen searched for a pending escalation's marker. */
export const INPUT_PENDING_TAIL_LINES = 15

/**
 * Is `marker` (the escalation's unique screen-file path) still visible in the
 * bottom `tailLines` lines of `screen`? No knowledge of any CLI's layout: the
 * tail is joined with all whitespace removed (wrapped lines rejoin) and
 * searched for the marker. null = screen not readable (unknown). Pure.
 */
export function inputBoxHolds(screen: string | null, marker: string, tailLines: number = INPUT_PENDING_TAIL_LINES): boolean | null {
  if (!screen || !screen.trim() || !marker) return null
  const lines = screen.replace(/\s+$/, '').split('\n')
  const squash = (t: string): string => t.replace(/\s+/g, '')
  return squash(lines.slice(-tailLines).join('')).includes(squash(marker))
}
const DEFAULT_WAITING_THRESHOLD = 40000  // 40 seconds - hesitation itself is a red flag
const APPROVAL_COOLDOWN = 5000  // 5 seconds cooldown after approval attempt
const DEFAULT_LONG_JUDGMENT_NOTICE_MS = 5 * 60_000  // long-judgment INFO notice (not an escalation)
const STALL_CAPTURE_INTERVAL = 10000  // 10s throttle for stall screen captures
const PATTERN_CHECK_CYCLES = 5  // Check for new sessions every N cycles
const DEFAULT_SOURCE_INTERVAL = 3000  // passbook §3.2-1: re-list live sessions every 3 s
const DEFAULT_SOURCE_REMOVE_MISSES = 2  // a session must be missing from 2 listings in a row before removal
const NO_STATUS_RESUBSCRIBE_THRESHOLD = 30000  // 30 seconds without status → resubscribe
const NO_AGENT_LOG_INTERVAL = 300000  // 5 minutes throttle for 'no agent running' log
// (D) Idle-settle debounce — see evaluateIdleSettle() in noise.ts.
const IDLE_SETTLE_MS = 4000   // idle must persist continuously this long before we ping the manager (debounces thinking-spinner flapping)
const WORKING_REARM_MS = 3000 // worker must work continuously this long to re-arm the next idle ping → one ping per task cycle

function newSessionInfo(name: string): SessionInfo {
  return {
    name,
    lastState: 'stopped',
    lastNotifiedState: null,
    consecutiveApproves: 0,
    waitingSince: null,
    lastWaitingAlert: null,
    alerted: new Map(),
    alertInFlight: new Map(),
    curIdentity: null,
    curIdentitySince: null,
    lastApprovalAttempt: null,
    serverStatus: null,
    tailContent: null,
    noStatusSince: null,
    resubscribeFailures: 0,
    resubscribeAlerted: false,
    lastNoAgentLog: null,
    escalationReason: null,
    lastScreenHash: null,
    lastScreenChangeAt: null,
    lastStallCapture: null,
    lastStallAlert: null,
    blockedSince: null,
    blockedSig: null,
    idleSince: null,
    workSince: null,
    idleArmed: false,
    activeWaitSig: null,
    activeWaitSince: null,
    activeWaitAlertedSig: null,
    serverWaitingSince: null,
    hardCapAlerted: false,
    approvalInFlightSince: null,
    approvalInFlightTarget: null,
    approvalInFlightIdentity: null,
    longJudgmentNoticeFor: null,
    judgmentTimeoutFor: null,
    lastEscalation: null,
    captureId: null,
    nonWaitingSince: null,
    awaitingFreshStatus: false,
    hardCapPromptSig: null,
    leftWaitingSincePrompt: false,
    staleProbe: null,
    lastStatusAt: null,
    synthesized: false,
  }
}

export class SessionMonitor {
  private sessions: Map<string, SessionInfo> = new Map()
  private options: Required<Omit<MonitorOptions, 'approvalHandler' | 'serverUrl' | 'userId' | 'patterns' | 'expandPatternFn' | 'stallEvaluator' | 'hasApproverAttached' | 'promptCapture' | 'screenDetailFormatter' | 'notifyOnly' | 'inboxPromptDetector' | 'authGuard' | 'sessionSource' | 'sessionSourceIntervalMs' | 'sessionRemoveAfterMisses' | 'onSessionsChanged' | 'resolveRecipient' | 'liveStateDir' | 'liveRole'>> & { serverUrl: string; userId: string }
  /** Live state file dir; null = not written. */
  private liveStateDir: string | null
  private liveRole: LiveRole
  private liveId: symbol | null = null
  private liveLastKey: string | null = null
  private liveLastWrite = 0
  private liveWaitingSince: Map<string, number> = new Map()
  private hasApproverAttached: ((session: string) => boolean) | null
  private intervalId: NodeJS.Timeout | null = null
  private running = false
  private inboxProcessor: GuardedInboxProcessor
  private client: DetectionClient | null = null

  // Dynamic session detection
  private patterns: string[] | null = null
  private expandPatternFn: ((pattern: string) => string[]) | null = null
  private cycleCount = 0

  // Track unsubscribe functions to prevent duplicate handlers on reconnect
  private unsubscribeFns: Map<string, () => void> = new Map()

  // SRP: Separated concerns
  private notifier: Notifier
  private approvalHandler: ApprovalHandler | null
  private stallEvaluator: StallEvaluator | null
  private promptCapturer: PromptCapturer | null = null
  private screenDetailFormatter: ((reasonLine: string, screen: string) => string) | null
  // Input-box gate (unparseableFilter.ts): per-session suppression streak and a
  // held unparseable escalation awaiting its fresh-capture re-check. Kept out of
  // SessionInfo on purpose (small, isolated diff).
  private fpSuppression: Map<string, SuppressionState> = new Map()
  // `screen` = the fresh capture the hold was decided on (re-check compares against it).
  /** Pending escalation re-send / input-box re-check timers (cleared on stop). */
  private readonly escalationTimers = new Set<ReturnType<typeof setTimeout>>()
  private fpHeld: Map<string, { message: string; severity: EscalationSeverity; dueAt: number; screen: string; rechecks: number }> = new Map()
  // Sessions whose 'N suppressions' summary was already sent this waiting episode (once per episode).
  private fpSummarized: Set<string> = new Set()
  // stale-esc 1003: start of the current 'waiting'-with-no-screen-content run.
  private blindSince: Map<string, number> = new Map()
  private authGuard: AuthGuard | null = null
  // ── detection-server link supervision (1003: no reconnect for 5h after an outage) ──
  private linkDownSince: number | null = null
  private linkReconnectAttempt = 0
  private linkNextReconnectAt = 0
  private linkDownNotified = false
  private linkDownCounted = false          // this outage already counted (notified or suppressed)
  private linkLastNoticeAt: number | null = null
  private linkSuppressedOutages = 0
  private lastAuthPausedLog: number | null = null
  // ── session source (passbook §3.2-1) ──
  private sessionSource: SessionSource | null
  private sessionSourceIntervalMs: number
  private sessionRemoveAfterMisses: number
  private onSessionsChanged: ((change: { added: string[]; removed: string[] }) => void) | null
  /** Constructor-given names: never removed by the source. */
  private pinned: Set<string> = new Set()
  /** Source-managed name → consecutive listings it was missing from. */
  private sourceMisses: Map<string, number> = new Map()
  private lastSourceRefresh: number | null = null
  private sourceRefreshing = false

  constructor(sessionNames: string[], options: MonitorOptions) {
    this.options = {
      notifySession: options.notifySession,
      interval: options.interval ?? DEFAULT_INTERVAL,
      verbose: options.verbose ?? false,
      dryRun: options.dryRun ?? false,
      waitingThreshold: options.waitingThreshold ?? DEFAULT_WAITING_THRESHOLD,
      serverUrl: options.serverUrl ?? getDetectionServer(),
      userId: options.userId ?? getLoggedInUserId() ?? userInfo().username,
      stallThreshold: options.stallThreshold ?? 0,  // 0 = off (opt-in)
      stabilizeMs: options.stabilizeMs ?? 0,        // (A) 0 = off (core default); CLI enables
      approverGraceMs: options.approverGraceMs ?? 0, // (B) 0 = off (core default); CLI enables
      longJudgmentNoticeMs: Math.max(0, options.longJudgmentNoticeMs ?? DEFAULT_LONG_JUDGMENT_NOTICE_MS),
      judgmentTimeoutMs: Math.max(0, options.judgmentTimeoutMs ?? 0),
      pendingRealertMs: options.pendingRealertMs ?? options.realertMs ?? DEFAULT_PENDING_REALERT_MS,
      realertMs: options.realertMs ?? options.pendingRealertMs ?? DEFAULT_PENDING_REALERT_MS,
      notifyIdle: options.notifyIdle ?? false,      // (F) idle notifications off by default
    }

    this.liveStateDir = options.liveStateDir === undefined ? defaultLiveStateDir() : options.liveStateDir
    this.liveRole = options.liveRole ?? 'primary'

    // (B) Optional session-meta approver detection fast-path (injected).
    this.hasApproverAttached = options.hasApproverAttached ?? null

    // Store patterns for dynamic session detection
    this.patterns = options.patterns ?? null
    this.expandPatternFn = options.expandPatternFn ?? null

    this.sessionSource = options.sessionSource ?? null
    this.sessionSourceIntervalMs = Math.max(0, options.sessionSourceIntervalMs ?? DEFAULT_SOURCE_INTERVAL)
    this.sessionRemoveAfterMisses = Math.max(1, options.sessionRemoveAfterMisses ?? DEFAULT_SOURCE_REMOVE_MISSES)
    this.onSessionsChanged = options.onSessionsChanged ?? null

    // Initialize Notifier
    this.notifier = new Notifier({
      notifySession: options.notifySession,
      dryRun: options.dryRun,
      verbose: options.verbose,
      resolveRecipient: options.resolveRecipient,
    })

    // Use injected ApprovalHandler (or null = escalate all)
    this.approvalHandler = options.approvalHandler ?? null

    // Optional adapter re-check for the Layer 2 stall backstop (DIP: keeps
    // smon-core independent of @ist/sbot). Without it the backstop stays off.
    this.stallEvaluator = options.stallEvaluator ?? null
    this.screenDetailFormatter = options.screenDetailFormatter ?? null

    // Prompt capture (opt-in in core). Construction must never break the monitor.
    try {
      const pc = options.promptCapture
      if (pc instanceof PromptCapturer) {
        this.promptCapturer = pc
      } else if (pc) {
        this.promptCapturer = new PromptCapturer({
          manager: options.notifySession,
          log: (m) => this.notifier.log(m),
          ...pc,
        })
      }
    } catch {
      this.promptCapturer = null
    }

    for (const name of sessionNames) {
      this.sessions.set(name, newSessionInfo(name))
      this.pinned.add(name)
    }

    // Auth guard (opt-in). Construction must never break the monitor.
    if (options.authGuard) {
      try {
        const names = [...this.sessions.keys()]
        const label = `smon(${names.slice(0, 3).join(', ')}${names.length > 3 ? `, +${names.length - 3}` : ''})`
        this.authGuard = new AuthGuard(options.authGuard, {
          serverUrl: this.options.serverUrl,
          log: (m) => this.notifier.log(m),
          // The guard owns once-only semantics → bypass the 30s TTL dedup.
          notify: (type, msg) => this.notifier.notify(label, type, msg, false),
          // Never resurrect a stopped monitor from an in-flight recovery.
          reconnect: () => this.reauthenticate(),
        })
      } catch {
        this.authGuard = null
      }
    }

    // Initialize inbox processor for message delivery
    // Inbox auto-delivery (paste+Enter into the target pane) is ALWAYS guarded:
    // held while a prompt/menu is on the target screen (or the screen can't be
    // checked), and for notify-only sessions. Held messages stay queued.
    this.inboxProcessor = new GuardedInboxProcessor(
      { checkInterval: this.options.interval },
      {
        isNotifyOnly: options.notifyOnly,
        isPromptScreen: options.inboxPromptDetector,
        log: (m) => this.notifier.log(m),
        onNotifyOnlyHold: (session, queued, first) =>
          this.notifier.notify(
            session,
            'warning',
            `Inbox: ${queued} queued message(s) for ${session} held — session is notify-only, smon will not type into it (first from ${first.from}). Messages stay queued; clear smon.notifyOnly to release.`
          ),
      }
    )
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true

    this.notifier.log(`Monitoring ${this.sessions.size} sessions...`)
    this.notifier.log(`Notify: ${this.options.notifySession}`)

    // Start inbox processor (auto-delivers queued messages)
    if (!this.options.dryRun) {
      this.inboxProcessor.start()
      this.notifier.log('Inbox processor started')
    }

    // Connect to detection-server (required)
    await this.connectToServer()

    // Token-expiry milestones + credential-change watch (auth guard, opt-in)
    this.authGuard?.start()

    // Initial source listing before the first poll, so sessions alive at start
    // are subscribed right away.
    await this.refreshFromSource(Date.now())

    if (this.liveStateDir) {
      pruneDeadLiveStates(this.liveStateDir)
      this.liveId = registerLiveContributor({ dir: this.liveStateDir, startedAt: Date.now(), snapshot: (now) => this.liveSnapshot(now) })
      this.updateLiveState(true)
    }

    // Start polling loop
    this.checkAll()

    this.intervalId = setInterval(() => {
      this.checkAll()
    }, this.options.interval)
  }

  stop(): void {
    this.running = false
    for (const t of this.escalationTimers) clearTimeout(t)
    this.escalationTimers.clear()
    this.authGuard?.stop()
    if (this.intervalId) {
      clearInterval(this.intervalId)
      this.intervalId = null
    }

    // Clean up subscriptions
    for (const unsubscribe of this.unsubscribeFns.values()) {
      unsubscribe()
    }
    this.unsubscribeFns.clear()

    // Disconnect from detection server
    if (this.client) {
      this.client.disconnect()
      this.client = null
    }

    // Stop inbox processor
    this.inboxProcessor.stop()

    // Live state: a stopped daemon leaves no state behind.
    // Only this monitor's sessions leave the file (other monitors of the
    // process keep theirs); the file goes with the last one.
    if (this.liveId !== null) {
      unregisterLiveContributor(this.liveId)
      this.liveId = null
    }

    this.notifier.log('Stopped monitoring')
  }

  private async connectToServer(): Promise<void> {
    const serverUrl = this.options.serverUrl

    this.client = new DetectionClient({
      serverUrl: serverUrl,
      userId: this.options.userId,
      autoReconnect: true,
      reconnectIntervalMs: 3000,
      maxReconnectAttempts: 10,
    })

    // Auth guard: feature-detects client.onAuthError (detector-client ≥0.8) and
    // uses it as the primary auth-failure signal; 0.7.x keeps the probe path.
    this.authGuard?.attachClient(this.client)

    // Set up event handlers
    this.client.onConnect(() => {
      this.notifier.log(`Connected to detection-server (${serverUrl})`)
      this.onLinkUp()
      // Re-subscribe on reconnect - server doesn't remember subscriptions after disconnect
      this.resubscribeAllSessions()
    })

    this.client.onDisconnect(() => {
      this.notifier.log('Disconnected from detection-server')
      this.onLinkDown()
    })

    this.client.onError((error) => {
      if (this.options.verbose) {
        this.notifier.log(`Server error: ${error.message}`)
      }
    })

    // Connect to server (required)
    try {
      await this.client.connect()
    } catch (error) {
      this.notifier.log(`Failed to connect to detection-server: ${error}`)
      throw new Error(`Detection server required but unavailable: ${serverUrl}`)
    }
  }

  /**
   * Subscribe (or re-subscribe) all sessions to detection-server
   * Called on initial connect and on reconnect
   */
  private resubscribeAllSessions(): void {
    // Clean up existing subscriptions to prevent duplicate handlers
    for (const [sessionName, unsubscribe] of this.unsubscribeFns) {
      unsubscribe()
    }
    this.unsubscribeFns.clear()

    // Subscribe all sessions
    const sessionNames = [...this.sessions.keys()]
    for (const sessionName of sessionNames) {
      const unsubscribe = this.client!.onStatus(sessionName, (status) => {
        this.handleServerStatus(sessionName, status)
      }, { includeTailContent: true })
      this.unsubscribeFns.set(sessionName, unsubscribe)
    }
    this.notifier.log(`Subscribed to ${sessionNames.length} sessions`)
  }

  /**
   * Resubscribe a single session (for auto-recovery when status is stuck null)
   */
  private resubscribeSession(sessionName: string): void {
    if (!this.client || !this.client.isConnected) {
      this.notifier.log(`[WARN] ${sessionName}: Cannot resubscribe - client not connected`)
      return
    }

    // Unsubscribe existing handler
    const existingUnsubscribe = this.unsubscribeFns.get(sessionName)
    if (existingUnsubscribe) {
      existingUnsubscribe()
      this.unsubscribeFns.delete(sessionName)
    }

    // Re-subscribe
    const unsubscribe = this.client.onStatus(sessionName, (status) => {
      this.handleServerStatus(sessionName, status)
    }, { includeTailContent: true })
    this.unsubscribeFns.set(sessionName, unsubscribe)
    this.notifier.log(`[INFO] ${sessionName}: Resubscribed to detection-server`)
  }

  /**
   * Handle status update from detection-server
   */
  private handleServerStatus(sessionId: string, status: SessionStatus): void {
    const info = this.sessions.get(sessionId)
    if (!info) return

    // DEBUG: Track if callback is being called
    const prevPrimary = info.serverStatus?.primary
    const newPrimary = status.primary
    if (prevPrimary !== newPrimary) {
      this.notifier.log(`[${sessionId}] STATUS CHANGE: ${prevPrimary} → ${newPrimary}`)
    }

    // Store server status and tail content
    info.serverStatus = status
    info.tailContent = status.tailContent ?? null
    info.awaitingFreshStatus = false
    info.lastStatusAt = Date.now()
    info.synthesized = false
    info.noStatusSince = null  // Reset no-status tracker on successful receipt
    if (info.resubscribeFailures > 0 || info.resubscribeAlerted) {
      this.notifier.log(`[INFO] ${sessionId}: server status recovered after ${info.resubscribeFailures} resubscribe(s)`)
    }
    info.resubscribeFailures = 0
    info.resubscribeAlerted = false
    this.authGuard?.onStatusReceived()

    if (this.options.verbose) {
      this.notifier.log(`[${sessionId}] Server: ${status.primary}/${status.health ?? '-'}`)
    }
  }

  private async checkAll(): Promise<void> {
    this.superviseLink(Date.now())
    // Dynamic session detection: check for new sessions every N cycles
    this.cycleCount++
    if (this.patterns && this.expandPatternFn && this.cycleCount >= PATTERN_CHECK_CYCLES) {
      this.cycleCount = 0
      await this.checkForNewSessions()
    }
    if (this.sessionSource) {
      const now = Date.now()
      if (this.lastSourceRefresh === null || now - this.lastSourceRefresh >= this.sessionSourceIntervalMs) {
        await this.refreshFromSource(now)
      }
    }

    for (const [name, info] of [...this.sessions]) {
      if (!this.sessions.has(name)) continue // removed mid-cycle
      await this.checkSession(name, info)
    }
    if (!this.running) return
    this.checkLongJudgments(Date.now())
    this.checkJudgmentTimeouts(Date.now())
    this.updateLiveState(false)
  }

  /** Full text of what the bot will judge: approver's parsed target, else the prompt block. Never throws. */
  private judgmentTarget(name: string, screen: string): string {
    try {
      const t = this.approvalHandler?.describeTarget?.(name, screen)
      if (t) return t
    } catch { /* fall back */ }
    return extractPromptBlock(screen).block.trim()
  }

  /**
   * Long-judgment notice: a bot judgment in flight for longJudgmentNoticeMs
   * gets ONE informational notice per prompt. Not an escalation — the judgment
   * keeps running, nothing is cut, re-called or marked alerted.
   */
  private checkLongJudgments(now: number): void {
    const limit = this.options.longJudgmentNoticeMs
    if (limit <= 0) return
    for (const [name, info] of this.sessions) {
      if (info.approvalInFlightSince === null || now - info.approvalInFlightSince < limit) continue
      const id = info.approvalInFlightIdentity ?? ''
      if (info.longJudgmentNoticeFor === id) continue
      info.longJudgmentNoticeFor = id
      const mins = Math.floor(limit / 60_000)
      const span = mins >= 1 ? `${mins}m+` : `${Math.round(limit / 1000)}s+`
      this.notifier.log(`[DEBUG] ${name}: bot judgment running ${now - info.approvalInFlightSince}ms → long-judgment INFO notice (not an escalation)`)
      this.notifier.notify(name, 'info', `sbot judging for ${span} — target=${JSON.stringify(info.approvalInFlightTarget ?? '')}`, false)
    }
  }

  /**
   * Judgment timeout (owner 2026-10-24, narrow exception to 'elapsed time is
   * never a reason to escalate'): a BOT judgment in flight longer than
   * judgmentTimeoutMs → ONE escalation per prompt ('sbot 과잉고민'), routed to
   * the manager. Human waiting time never triggers this. The in-flight call is
   * left running (not cut, not re-called). 0 = off.
   */
  private checkJudgmentTimeouts(now: number): void {
    const limit = this.options.judgmentTimeoutMs
    if (limit <= 0) return
    for (const [name, info] of this.sessions) {
      if (info.approvalInFlightSince === null || now - info.approvalInFlightSince <= limit) continue
      if (info.lastState !== 'waiting') continue
      const id = info.approvalInFlightIdentity ?? ''
      if (info.judgmentTimeoutFor === id) continue
      info.judgmentTimeoutFor = id
      if (this.alreadyAlerted(name, info, id, 'judgment-timeout escalation')) continue
      const elapsed = now - info.approvalInFlightSince
      const mins = Math.floor(limit / 60_000)
      const span = mins >= 1 && limit % 60_000 === 0 ? `${mins}m` : `${Math.round(limit / 1000)}s`
      this.notifier.log(`[DEBUG] ${name}: bot judgment running ${elapsed}ms > judgmentTimeoutMs ${limit} → escalating (sbot over-judging), judgment left running`)
      const message = `sbot 과잉고민 (over-judging): judging for ${Math.round(elapsed / 1000)}s > ${span} judgmentTimeoutMs — needs a human; the bot judgment keeps running\ntarget: ${info.approvalInFlightTarget ?? '(unknown)'}`
      this.emitEscalation(name, info, 'manual', message, id, { skipGrace: true })
    }
  }

  /** Snapshot of every watched session for the live state file. Pure (reads state only). */
  private liveSnapshot(now: number): LiveSessionState[] {
    return [...this.sessions].map(([name, info]): LiveSessionState => {
      const state = info.lastState
      if (state === 'waiting') {
        if (!this.liveWaitingSince.has(name)) this.liveWaitingSince.set(name, info.waitingSince ?? now)
      } else {
        this.liveWaitingSince.delete(name)
      }
      const since = info.approvalInFlightSince
      const esc = state === 'waiting' ? info.lastEscalation : null
      const notified = since !== null && info.longJudgmentNoticeFor !== null && info.longJudgmentNoticeFor === (info.approvalInFlightIdentity ?? '')
      return {
        session: name,
        role: this.liveRole,
        state,
        waitingSince: state === 'waiting' ? this.liveWaitingSince.get(name)! : null,
        // An escalated prompt stays 'escalated' while the approver is re-called
        // on it (edu-mgr C: 'already escalated' re-calls every ~6s); only a
        // judgment of a DIFFERENT prompt reads as 'judging'.
        waitingStatus: state !== 'waiting' ? null
          : since !== null && !(esc && (esc.identity === null || esc.identity === info.approvalInFlightIdentity)) ? 'judging' as const
          : esc ? 'escalated' as const : since !== null ? 'judging' as const : 'pending' as const,
        escalation: esc ? { at: esc.at, reason: esc.reason, file: esc.file, delivery: esc.delivery } : null,
        botJudging: since !== null,
        approvalInFlightSince: since,
        approvalElapsedMs: since === null ? null : Math.max(0, now - since),
        judgmentTarget: since === null ? null : info.approvalInFlightTarget,
        longJudgmentNotified: notified,
        lastUpdated: now,
      }
    })
  }

  /**
   * Write the live state file when this monitor's sessions changed (or
   * `force`, or the heartbeat is due). The file holds every monitor of this
   * process (merged by the registry). Never throws.
   */
  private updateLiveState(force: boolean): void {
    if (!this.liveStateDir || !this.running || this.liveId === null) return
    try {
      const now = Date.now()
      const key = liveStateKey(this.liveSnapshot(now))
      if (!force && key === this.liveLastKey && now - this.liveLastWrite < LIVE_HEARTBEAT_MS) return
      if (flushLiveState(this.liveStateDir, now)) {
        this.liveLastKey = key
        this.liveLastWrite = now
      } else {
        this.notifier.log(`[WARN] could not write live state file under ${this.liveStateDir}`)
      }
    } catch { /* never break the poll */ }
  }

  /**
   * Re-list the session source and reconcile the watched set (add new, remove
   * sessions missing from N consecutive listings). Never throws; a failed or
   * null listing changes nothing; concurrent calls are coalesced.
   */
  private async refreshFromSource(now: number): Promise<void> {
    if (!this.sessionSource || this.sourceRefreshing) return
    this.sourceRefreshing = true
    this.lastSourceRefresh = now
    try {
      let listed: string[] | null = null
      try {
        listed = await this.sessionSource.list()
      } catch {
        listed = null
      }
      if (!Array.isArray(listed) || !this.running) return
      const live = new Set(listed.filter((n) => typeof n === 'string' && n.length > 0))
      const added: string[] = []
      const removed: string[] = []
      for (const name of live) {
        this.sourceMisses.delete(name)
        if (!this.sessions.has(name)) {
          await this.addSession(name, 'source')
          added.push(name)
        }
      }
      for (const name of [...this.sessions.keys()]) {
        if (live.has(name) || this.pinned.has(name)) continue
        const misses = (this.sourceMisses.get(name) ?? 0) + 1
        if (misses >= this.sessionRemoveAfterMisses) {
          this.removeSession(name)
          removed.push(name)
        } else {
          this.sourceMisses.set(name, misses)
        }
      }
      if ((added.length || removed.length) && this.onSessionsChanged) {
        try { this.onSessionsChanged({ added, removed }) } catch { /* never throw */ }
      }
    } catch (e) {
      this.notifier.log(`[WARN] session source refresh failed (ignored): ${(e as Error)?.message ?? e}`)
    } finally {
      this.sourceRefreshing = false
    }
  }

  /**
   * Stop watching a session: unsubscribe, drop its per-session state and the
   * Approver's memory of it. No 'stopped' notice (the source decided it is
   * gone; the tmux check already reports terminations of watched sessions).
   */
  private removeSession(name: string): void {
    const info = this.sessions.get(name)
    if (info) {
      try { this.resetForStoppedSession(info) } catch { /* never throw */ }
    }
    const unsubscribe = this.unsubscribeFns.get(name)
    if (unsubscribe) {
      try { unsubscribe() } catch { /* ignore */ }
      this.unsubscribeFns.delete(name)
    }
    this.sessions.delete(name)
    this.sourceMisses.delete(name)
    this.fpSuppression.delete(name)
    this.fpHeld.delete(name)
    this.fpSummarized.delete(name)
    this.blindSince.delete(name)
    this.notifier.log(`[INFO] Session removed (no longer live): ${name}`)
  }

  /** Currently watched session names (tests / status). */
  get watchedSessions(): string[] {
    return [...this.sessions.keys()]
  }

  /**
   * Check for new sessions matching patterns
   */
  private async checkForNewSessions(): Promise<void> {
    if (!this.patterns || !this.expandPatternFn) return

    for (const pattern of this.patterns) {
      if (!pattern.includes('*')) continue  // Skip non-wildcard patterns

      const expanded = this.expandPatternFn(pattern)
      for (const sessionName of expanded) {
        if (!this.sessions.has(sessionName)) {
          // New session detected!
          await this.addSession(sessionName, pattern)
        }
      }
    }
  }

  /**
   * Dynamically add a new session to monitoring
   */
  private async addSession(sessionName: string, fromPattern: string): Promise<void> {
    // Add to sessions map
    this.sessions.set(sessionName, newSessionInfo(sessionName))

    // Subscribe to detection-server updates
    if (this.client && this.client.isConnected) {
      // Clean up existing subscription if any
      const existingUnsubscribe = this.unsubscribeFns.get(sessionName)
      if (existingUnsubscribe) {
        existingUnsubscribe()
      }

      const unsubscribe = this.client.onStatus(sessionName, (status) => {
        this.handleServerStatus(sessionName, status)
      }, { includeTailContent: true })
      this.unsubscribeFns.set(sessionName, unsubscribe)
    }

    this.notifier.log(fromPattern === 'source'
      ? `[INFO] New session detected: ${sessionName} (live ist session)`
      : `[INFO] New session detected: ${sessionName} (from pattern: ${fromPattern})`)
  }

  private async checkSession(name: string, info: SessionInfo): Promise<void> {
    try {
      const tmuxName = `ist--${name}`

      // 1. tmux existence check
      if (!this.tmuxExists(tmuxName)) {
        if (info.lastState !== 'stopped') {
          this.notifier.notify(name, 'stopped', 'Session terminated')
          info.lastState = 'stopped'
          info.lastNotifiedState = 'stopped'
          this.resetForStoppedSession(info)
        }
        // QA MED3: every poll while it is dead — a late push for the dead process
        // must not count as the "fresh status" of the session that comes back.
        info.serverStatus = null
        info.tailContent = null
        info.awaitingFreshStatus = true
        // (D) Session gone → clear idle-settle debounce state (no ping without a
        // fresh work→settle cycle after it returns).
        info.idleSince = null
        info.workSince = null
        info.idleArmed = false
        return
      }

      // 1b. Link down → the server statuses we hold are frozen. Judge from a
      // direct tmux capture instead (1003) — approvals / escalations go on.
      // Only a live CLAUDE agent: the screen judgement is Claude-specific (a
      // bare shell with Claude's last frame, or codex/gemini ending an answer
      // with "proceed? (y/n)", would be misread) — those are not judged at all
      // while the link is down (QA b6baef5 HIGH / (3)(4)).
      let synthesized = false
      if (this.linkDegraded()) {
        if ((await this.agentKind(tmuxName)) !== 'claude') return
        const screen = this.captureScreen(name)
        const primary = screenPrimary(screen)
        if (primary === null) return
        info.serverStatus = { ...(info.serverStatus ?? {}), primary, tailContent: screen ?? undefined } as SessionStatus
        info.tailContent = screen
        synthesized = true
      }

      // 2. Get status from server (required)
      if (!info.serverStatus) {
        // Fallback: check client's statusCache (populated by init/broadcast even if handler missed).
        // Not after a restart: the cache still holds the dead process's status.
        const cached = info.awaitingFreshStatus ? undefined : this.client?.getStatus(name)
        if (cached) {
          this.handleServerStatus(name, cached)
          return
        }

        // Track how long we've been without status
        const now = Date.now()
        if (info.noStatusSince === null) {
          info.noStatusSince = now
        }

        const elapsed = now - info.noStatusSince
        if (elapsed > NO_STATUS_RESUBSCRIBE_THRESHOLD) {
          // Check if agent is actually running before resubscribing
          const hasAgent = await this.agentRunning(tmuxName)
          if (hasAgent && this.authGuard?.authFailed) {
            // Auth-failed: the server refuses our token, so resubscribing on the same
            // connection can never help and the manager was already told once.
            // No resubscribe, no WARNING. Recovery = credential change → reconnect
            // (or the guard's slow re-probe). Log throttled.
            const sinceLast = this.lastAuthPausedLog === null ? Infinity : now - this.lastAuthPausedLog
            if (sinceLast >= NO_AGENT_LOG_INTERVAL) {
              this.notifier.log(`[AUTH] No server status (auth-failed) — resubscribes paused until re-login (\`detector-agent login\`)`)
              this.lastAuthPausedLog = now
            }
            info.noStatusSince = now
          } else if (hasAgent) {
            // Agent running but no status → server issue, resubscribe
            // Log only — a single missed-status window is routine (server/agent
            // lag). The manager is told ONCE, after RESUBSCRIBE_ALERT_AFTER
            // consecutive resubscribes produced no status (reset on any status).
            info.resubscribeFailures++
            this.notifier.log(`[WARN] ${name}: No status received after ${Math.round(elapsed / 1000)}s, resubscribing (attempt ${info.resubscribeFailures})...`)
            // Auth guard: N consecutive misses → rate-limited 401 probe (async).
            this.authGuard?.onNoStatusStreak(info.resubscribeFailures)
            if (!this.authGuard?.authFailed && shouldAlertResubscribe(info.resubscribeFailures, info.resubscribeAlerted)) {
              info.resubscribeAlerted = true
              this.notifier.notify(
                name,
                'warning',
                `No server status after ${info.resubscribeFailures} consecutive resubscribes (~${Math.round((info.resubscribeFailures * NO_STATUS_RESUBSCRIBE_THRESHOLD) / 1000)}s) — detector-agent may not be publishing this session; monitoring is blind until it does`
              )
            }
            this.resubscribeSession(name)
            info.noStatusSince = now  // Reset timer for next attempt
            info.lastNoAgentLog = null  // Reset no-agent throttle
          } else {
            // No agent running → don't resubscribe, just log (throttled)
            const sinceLastLog = info.lastNoAgentLog ? now - info.lastNoAgentLog : Infinity
            if (sinceLastLog >= NO_AGENT_LOG_INTERVAL) {
              this.notifier.log(`[INFO] ${name}: No agent running - start agent to enable monitoring`)
              info.lastNoAgentLog = now
            }
            info.noStatusSince = now  // Reset timer so we re-check after threshold
          }
        } else {
          this.notifier.log(`[DEBUG] ${name}: No serverStatus yet (${Math.round(elapsed / 1000)}s), skipping`)
        }
        return
      }

      const status = info.serverStatus
      let state = this.mapPrimaryToState(status.primary)
      if (state !== 'waiting' && !synthesized && (await this.stalePromptOverride(name, info, status.primary))) {
        state = 'waiting'
        synthesized = true
      } else if (state === 'waiting') {
        info.staleProbe = null
      }
      info.synthesized = synthesized

      // DEBUG: Log every state check
      this.notifier.log(`[DEBUG] ${name}: state=${state}, tailContent=${info.tailContent ? 'yes(' + info.tailContent.length + ')' : 'no'}`)

      // 3. State handling
      if (state === 'waiting') {
        this.notifier.log(`[DEBUG] ${name}: WAITING state detected`)

        // (D) A prompt is not settled-idle → break the idle streak so a
        // post-prompt idle re-debounces from scratch (arming is preserved).
        info.idleSince = null

        // (E'') Absolute cap — the final backstop, independent of the screen,
        // of the prompt/active/unknown classification and of every dedup /
        // grace gate: the server has said 'waiting' continuously for
        // WAITING_HARD_CAP_FACTOR × waitingThreshold → tell the manager once.
        const capNow = Date.now()
        info.nonWaitingSince = null

        // Use tailContent from server for permission handling
        // If server didn't provide tailContent, capture directly from tmux
        let tailContent = info.tailContent ?? ''
        if (!tailContent) {
          tailContent = this.captureScreen(name) ?? ''
          if (tailContent) {
            this.notifier.log(`[DEBUG] ${name}: Got tailContent via direct tmux capture (${tailContent.length} chars)`)
          }
        }

        // stale-esc 1003 (A): a DIFFERENT prompt reached after the session left
        // 'waiting' (or showed active work) is progress, not one stuck episode:
        // prompts answered by the manager with short runs in between never
        // restarted the clock → "Waiting for 201s" as the next prompt appeared.
        // Both conditions are required (QA HIGH c): a churning line inside one
        // dialog, or a flapping server over the SAME prompt, keeps the clock —
        // the cap stays the screen-independent last line of defence.
        if (tailContent && classifyWaitingScreen(tailContent) === 'prompt') {
          const identity = promptIdentitySig(tailContent)
          if (info.hardCapPromptSig !== null && info.hardCapPromptSig !== identity && info.leftWaitingSincePrompt) {
            this.notifier.log(`[DEBUG] ${name}: new prompt after leaving 'waiting' → hard-cap clock restarted`)
            info.serverWaitingSince = capNow
            info.hardCapAlerted = false
          }
          info.hardCapPromptSig = identity
          info.leftWaitingSincePrompt = false
        }

        if (info.serverWaitingSince === null) info.serverWaitingSince = capNow
        if (this.botInFlight(info)) {
          this.notifier.log(`[DEBUG] ${name}: bot judgment in flight (${capNow - info.approvalInFlightSince!}ms) → hard-cap clock paused`)
        } else if (shouldAlertWaitingHardCap(capNow, info.serverWaitingSince, info.hardCapAlerted, this.options.waitingThreshold)) {
          info.hardCapAlerted = true
          const secs = Math.round((capNow - info.serverWaitingSince) / 1000)
          const identity = promptIdentitySig(tailContent)
          // One alert per prompt (owner policy 1003): the manager already has
          // THIS screen's prompt → no second 'check the session' for it. A
          // screen never alerted (misclassified, held, cancelled …) gets it.
          if (!this.alreadyAlerted(name, info, identity, 'hard-cap alert')) {
            const lastLines = tailContent.split('\n').filter((l) => l.trim()).slice(-5).join(' ').trim()
            const detail = lastLines ? ' | ' + lastLines.substring(0, 200) : ''
            this.notifier.log(`[DEBUG] ${name}: server 'waiting' for ${secs}s (≥ ${WAITING_HARD_CAP_FACTOR}× threshold) → hard-cap alert`)
            // Through the single emitter (QA MED): the prompt is marked and stays
            // marked if the delivery fails (the same escalation is re-sent, never a
            // new one). The grace window is skipped — the cap is far past it.
            this.emitEscalation(name, info, 'manual', `Waiting for ${secs}s (server has reported 'waiting' continuously; check the session)${detail}`, identity, { skipGrace: true })
          }
        }

        // Track waiting start time
        if (info.waitingSince === null) {
          info.waitingSince = Date.now()
          this.notifier.log(`[DEBUG] ${name}: Started waiting timer`)
        }

        if (tailContent) {
          this.blindSince.delete(name)
          this.notifier.log(`[DEBUG] ${name}: Has tailContent, calling handleWaiting()`)
          await this.handleWaiting(name, info, tailContent)
        } else {
          this.notifier.log(`[DEBUG] ${name}: NO tailContent! lastNotifiedState=${info.lastNotifiedState}`)
          // No tailContent - still notify about waiting state (first time only),
          // but only once it has lasted the waiting threshold: an empty pane is
          // routine for a moment (a just-(re)started agent, a full redraw after a
          // dialog closes) and alerting on it immediately was stale noise (1003).
          const blindNow = Date.now()
          if (!this.blindSince.has(name)) this.blindSince.set(name, blindNow)
          const blindFor = blindNow - this.blindSince.get(name)!
          if (this.botInFlight(info)) {
            this.notifier.log(`[DEBUG] ${name}: no screen content, bot judgment in flight → not alerting`)
          } else if (info.lastNotifiedState !== 'waiting' && blindFor < this.options.waitingThreshold) {
            this.notifier.log(`[DEBUG] ${name}: no screen content for ${blindFor}ms (< ${this.options.waitingThreshold}ms) → not alerting yet`)
          } else if (info.lastNotifiedState !== 'waiting') {
            this.notifier.log(`[DEBUG] ${name}: Sending notification for missing tailContent`)
            this.notifier.notify(name, 'escalation', `Waiting - no screen content available`)
            info.lastNotifiedState = 'waiting'
          }
        }
      } else {
        // No longer waiting - reset tracking
        info.leftWaitingSincePrompt = true
        this.resetWaitingTracking(info)
        this.fpReset(name)
        this.blindSince.delete(name)
        // (E'/E'') The backstops outlive a server flap: the waiting episode
        // (hard-cap clock, unchanged-'active' tracking) only ends after the
        // session has been continuously non-'waiting' for WAITING_EPISODE_GAP_MS.
        // A single 'working'/'idle' poll inside a stuck prompt no longer
        // restarts both clocks (which made flapping sessions silent forever).
        const gapNow = Date.now()
        if (info.nonWaitingSince === null) info.nonWaitingSince = gapNow
        if (gapNow - info.nonWaitingSince >= WAITING_EPISODE_GAP_MS) {
          this.resetActiveWaitTracking(info, true)
          info.serverWaitingSince = null
          info.hardCapAlerted = false
          info.hardCapPromptSig = null
          info.leftWaitingSincePrompt = false
          // episode over → a later prompt (even an identical one) is alerted again
          info.alerted.clear()
          info.alertInFlight.clear()
          this.fpSummarized.delete(name)
        }

        // (D) Idle-settle debounce: notify the manager exactly once when a
        // worker *settles* into idle after doing work — debouncing the
        // thinking-spinner active/idle flap and re-arming per task cycle.
        // Gated by notifyIdle; the debounce state machine (not lastNotifiedState)
        // owns idle-notification dedup, so we bypass the Notifier's 30s string
        // dedup to avoid dropping a legitimate next-task 'Ready for input'.
        if (this.options.notifyIdle) {
          const idleEval = evaluateIdleSettle({
            now: Date.now(),
            state,
            idleSince: info.idleSince,
            workSince: info.workSince,
            idleArmed: info.idleArmed,
            idleSettleMs: IDLE_SETTLE_MS,
            workingRearmMs: WORKING_REARM_MS,
          })
          info.idleSince = idleEval.idleSince
          info.workSince = idleEval.workSince
          info.idleArmed = idleEval.idleArmed
          if (idleEval.notify) {
            this.notifier.notify(name, 'idle', 'Ready for input', false)
          }
        }

        if (state === 'idle') {
          info.lastNotifiedState = 'idle'
          info.consecutiveApproves = 0
        } else if (state === 'working') {
          info.consecutiveApproves = 0
          info.lastNotifiedState = null  // reset during working
        }

        // Layer 2 stall backstop: watch non-waiting states for a static screen
        // that no adapter recognizes (unknown-UI stall the server missed).
        await this.checkStall(name, info)
      }

      info.lastState = state

    } catch (error) {
      this.notifier.log(`Error checking ${name}: ${error}`)
    }
  }

  /**
   * Capture terminal screen directly via tmux capture-pane (fallback when server doesn't provide tailContent)
   */
  private captureScreen(sessionName: string): string | null {
    try {
      const tmuxSession = `ist--${sessionName}`
      // Exact-match PANE target ('=name:'): tmux falls back to prefix matching
      // when the literal session name is absent, so a dead short-named session
      // can mis-match a live longer-named one. For a PANE target the '=' prefix
      // alone is NOT enough — it must be followed by ':' (the session:window.pane
      // separator) or tmux reports "can't find pane". '=name:' forces an exact
      // session match while still resolving to the active pane.
      const result = execSync(
        `tmux capture-pane -t "=${tmuxSession}:" -p -S -50`,
        { encoding: 'utf-8', timeout: 5000 }
      )
      return result.trim() || null
    } catch {
      return null
    }
  }

  /**
   * Clear the waiting/blocked episode (prompt resolved, or the 'waiting' report
   * turned out to be a running agent). A later real prompt starts a fresh
   * waiting timer and a fresh safety-net dedup.
   */
  private resetWaitingTracking(info: SessionInfo): void {
    info.lastEscalation = null
    if (info.waitingSince !== null) {
      info.waitingSince = null
      info.lastWaitingAlert = null
      info.lastApprovalAttempt = null  // Reset cooldown when no longer waiting
      info.escalationReason = null
    }
    // (A/B) Prompt resolved → clear dwell/grace episode. A prompt that cleared
    // within the grace window was never escalated (suppressed duplicate).
    info.blockedSince = null
    info.blockedSig = null
    // Prompt capture: waiting episode over → the next prompt is captured afresh.
    info.captureId = null
    try { this.promptCapturer?.resetEpisode(info.name) } catch { /* never throw */ }
  }

  /**
   * stale-esc 1003: the session's tmux is gone. Every episode tracker describes
   * the dead process — the hard-cap clock (`serverWaitingSince`) kept running
   * through the downtime and fired "Waiting for 255s" on the restarted session,
   * and the stale 'waiting' status produced "no screen content available". A
   * session that comes back starts from scratch and waits for a fresh status.
   */
  private resetForStoppedSession(info: SessionInfo): void {
    this.resetWaitingTracking(info)
    this.resetActiveWaitTracking(info, true)
    this.fpReset(info.name)
    this.blindSince.delete(info.name)
    info.serverWaitingSince = null
    info.hardCapAlerted = false
    info.nonWaitingSince = null
    info.hardCapPromptSig = null
    info.leftWaitingSincePrompt = false
    info.alerted.clear()
    info.alertInFlight.clear()
    this.fpSummarized.delete(info.name)
    info.curIdentity = null
    info.curIdentitySince = null
    info.consecutiveApproves = 0
    info.serverStatus = null
    info.tailContent = null
    info.noStatusSince = null
    info.awaitingFreshStatus = true
    // QA MED4: the Approver's per-session memory (escalatedRequests,
    // parseFailureEscalated …) describes the dead process too.
    try { this.approvalHandler?.resetSession?.(info.name) } catch { /* never throw */ }
  }

  /**
   * Clear the (E') active-waiting backstop. `episodeEnd` (the session left
   * 'waiting') also forgets which screen was already alerted.
   */
  private resetActiveWaitTracking(info: SessionInfo, episodeEnd: boolean): void {
    info.activeWaitSig = null
    info.activeWaitSince = null
    if (episodeEnd) info.activeWaitAlertedSig = null
  }

  /**
   * (E') Defense line for the 'active' shortcut: the server keeps reporting
   * 'waiting' and the screen is classified active, but it has not changed at
   * all for ACTIVE_STUCK_FACTOR × waitingThreshold. A really running agent
   * changes its screen (Claude's spinner line carries a ticking elapsed/token
   * counter), so an unchanged "active" screen is more likely a prompt we failed
   * to recognise. Alert ONCE per such screen per waiting episode — the gate must
   * never make a waiting session silent forever.
   */
  private checkActiveWaitingStuck(name: string, info: SessionInfo, tailContent: string, now: number): void {
    const sig = hashScreen(activeStuckSignature(tailContent))
    if (sig !== info.activeWaitSig || info.activeWaitSince === null) {
      info.activeWaitSig = sig
      info.activeWaitSince = now
      return
    }
    const stuckMs = now - info.activeWaitSince
    if (stuckMs < ACTIVE_STUCK_FACTOR * this.options.waitingThreshold) return
    if (info.activeWaitAlertedSig === sig) return
    info.activeWaitAlertedSig = sig
    const lastLines = tailContent.split('\n').filter((l) => l.trim()).slice(-5).join(' ').trim()
    const detail = lastLines ? ' | ' + lastLines.substring(0, 200) : ''
    this.notifier.log(`[DEBUG] ${name}: 'active' waiting screen unchanged for ${Math.round(stuckMs / 1000)}s → backstop alert`)
    this.emitEscalation(
      name,
      info,
      'manual',
      `Waiting for ${Math.round(stuckMs / 1000)}s: screen looks active but has not changed (possible unrecognised prompt)${detail}`
    )
  }

  private async handleWaiting(name: string, info: SessionInfo, tailContent: string): Promise<void> {
    this.notifier.log(`[DEBUG] ${name}: handleWaiting() called`)
    // Bot-in-flight: polls are not serialized (setInterval → checkAll), so a
    // poll can land while the approver call for this session is still awaiting
    // the bot. Do nothing then — no second approver call, no safety net.
    if (this.botInFlight(info)) {
      this.notifier.log(`[DEBUG] ${name}: bot judgment in flight (${Date.now() - info.approvalInFlightSince!}ms) → waiting timer paused, no approver call / safety net`)
      return
    }
    const now = Date.now()

    // ════════════════════════════════════════════════════════════════════
    // (E) PROMPT-SIGNAL GATE — independent of dwell. The server reports
    // 'waiting' for running-tool screens too (spinner, `Running…`, `esc to
    // interrupt`, empty `❯` input box). Without a confirmed prompt affordance:
    //   active  → the agent is working: reset the waiting episode (so a
    //             post-approval running screen never accrues 'Waiting for Ns')
    //             and do nothing else.
    //   unknown → do not call the approver (it can only say "unparseable");
    //             the long safety net below remains as a once-per-screen backstop.
    // A confirmed prompt always proceeds, even if active markers are present.
    // ════════════════════════════════════════════════════════════════════
    const screenKind = classifyWaitingScreen(tailContent)

    // Prompt capture: record the question block at waiting-detection time (all
    // CLIs; 'active' is never stored). Deduped per session+block per episode.
    // Never throws, never awaits I/O → zero impact on the approval flow.
    if (this.promptCapturer && screenKind !== 'active') {
      try {
        info.captureId = this.promptCapturer.onWaiting(name, tailContent, screenKind)
      } catch {
        info.captureId = null
      }
    }

    if (screenKind === 'active') {
      this.notifier.log(`[DEBUG] ${name}: 'waiting' but screen shows active work and no prompt affordance → treated as working`)
      this.resetWaitingTracking(info)
      this.fpReset(name)
      info.leftWaitingSincePrompt = true
      this.checkActiveWaitingStuck(name, info, tailContent, now)
      return
    }
    this.resetActiveWaitTracking(info, false)

    // ════════════════════════════════════════════════════════════════════
    // (A) STABILIZATION / DWELL — do not act on a waiting screen until it has
    // been continuously *blocked* (no active-work markers, same content) for
    // `stabilizeMs`. A worker that is rendering / running / spinning never
    // settles, so smon never misreads it as a prompt (no auto-approve attempt,
    // no escalation). Disabled (stabilizeMs<=0) → immediate settle = legacy.
    // ════════════════════════════════════════════════════════════════════
    // Digits are churn (progress %, clocks): a dialog with a ticking counter must
    // still settle (QA HIGH a). Real rendering changes text, not just numbers.
    const sig = hashScreen(normalizeWaitingSignature(tailContent).replace(/\d+/g, '#'))
    const stab = evaluateStabilization({
      now,
      sig,
      active: looksActive(tailContent),
      blockedSince: info.blockedSince,
      blockedSig: info.blockedSig,
      stabilizeMs: this.options.stabilizeMs,
    })
    info.blockedSince = stab.blockedSince
    info.blockedSig = stab.blockedSig
    if (stab.kind === 'active') {
      this.notifier.log(`[DEBUG] ${name}: active-work markers on screen → not a settled prompt (dwell reset)`)
      return
    }
    if (stab.kind === 'settling') {
      this.notifier.log(`[DEBUG] ${name}: dwell holding (${Math.round(stab.stableForMs)}ms/${this.options.stabilizeMs}ms), not yet settled`)
      return
    }

    // ════════════════════════════════════════════════════════════════════
    // (G) INPUT-BOX GATE on a FRESH capture (unparseableFilter.ts). Claude Code
    // replaces its input box with any permission/question dialog, so a visible
    // input box means nothing is pending: the server 'waiting' is a misread or
    // stale (lagging an approval). No approver call, no escalation, no safety
    // net — DEBUG log + per-session suppression count (10-min summary).
    // ════════════════════════════════════════════════════════════════════
    if (this.gateSuppressed(name, tailContent, now)) return
    if (this.fpHeld.has(name)) {
      const held = this.fpHeld.get(name)!
      if (now < held.dueAt) {
        this.notifier.log(`[DEBUG] ${name}: unparseable escalation held for re-check (${held.dueAt - now}ms left)`)
        return
      }
      this.fpHeld.delete(name)
      const identity = promptIdentitySig(tailContent)
      // once-per-prompt (QA MED1): the Approver's TTL re-escalation of an
      // already-alerted dialog is held again every ~64s — never re-sent.
      if (this.alreadyAlerted(name, info, identity, 'held unparseable')) return
      // Re-check: the box is still not visible (checked just above). Cancel when
      // the dialog is gone; when it CHANGED (1003: a human moving the cursor),
      // re-hold on the new screen — but at most HELD_MAX_RECHECKS times, so a
      // churning line in the dialog region can never hold it forever (QA HIGH).
      const v = this.checkPending(name, held.screen, true)
      if (!v.ok) {
        if (v.why !== 'screen-changed') return
        const rechecks = held.rechecks + 1
        if (rechecks < HELD_MAX_RECHECKS) {
          this.fpHeld.set(name, { ...held, dueAt: now + UNPARSEABLE_RECHECK_MS, screen: this.captureScreen(name) ?? tailContent, rechecks })
          this.notifier.log(`[DEBUG] ${name}: held dialog changed → re-held (${rechecks}/${HELD_MAX_RECHECKS})`)
          return
        }
        this.notifier.log(`[DEBUG] ${name}: held dialog still changing after ${rechecks} re-checks → escalating anyway`)
      }
      this.notifier.log(`[DEBUG] ${name}: re-check still shows no input box → escalating held unparseable prompt`)
      this.emitEscalation(name, info, held.severity, held.message, identity)
      return
    }

    if (info.synthesized) {
      // QA b6baef5 HIGH: a state judged from the screen alone never drives the
      // approver — no approve/reject keys, only the manager alert below.
      this.notifier.log(`[DEBUG] ${name}: state synthesized from a direct capture (no live server status) → approver not called (alert only)`)
      if (!info.escalationReason) info.escalationReason = 'server status unavailable — judged from the screen, not auto-approved'
    } else if (screenKind === 'unknown') {
      this.notifier.log(`[DEBUG] ${name}: no confirmed prompt affordance on screen → approver not called (safety net only)`)
      if (!info.escalationReason) info.escalationReason = 'no confirmed prompt affordance'
    }

    // Use approval handler if available - it will determine if it's a question or permission
    if (screenKind === 'unknown' || info.synthesized) {
      // approver not called → safety net (threshold + per-prompt dedup) only
    } else if (this.approvalHandler) {
      // Cooldown check: prevent rapid-fire approval attempts
      const sinceLastApproval = info.lastApprovalAttempt ? now - info.lastApprovalAttempt : Infinity
      if (sinceLastApproval < APPROVAL_COOLDOWN) {
        this.notifier.log(`[DEBUG] ${name}: Approval cooldown active (${sinceLastApproval}ms < ${APPROVAL_COOLDOWN}ms), skipping`)
      } else {
        this.notifier.log(`[DEBUG] ${name}: Waiting detected, calling approvalHandler.handlePermission()`)
        const startedAt = Date.now()
        info.approvalInFlightSince = startedAt
        info.approvalInFlightTarget = this.judgmentTarget(name, tailContent)
        info.approvalInFlightIdentity = promptIdentitySig(tailContent)
        this.updateLiveState(true)
        let result: Awaited<ReturnType<ApprovalHandler['handlePermission']>>
        try {
          result = await this.approvalHandler.handlePermission(name, tailContent, {
            consecutiveApproves: info.consecutiveApproves,
          })
        } finally {
          info.approvalInFlightSince = null
          info.approvalInFlightTarget = null
          info.approvalInFlightIdentity = null
          // Pause, not reset: the time the bot spent deciding does not count
          // toward 'Waiting for Ns' or the hard cap.
          // (Clamped to now: a clock restarted during the call is never moved
          // into the future.)
          const endedAt = Date.now()
          const paused = endedAt - startedAt
          const shift = (t: number | null): number | null => (t === null ? null : Math.min(t + paused, endedAt))
          info.waitingSince = shift(info.waitingSince)
          info.curIdentitySince = shift(info.curIdentitySince)
          info.serverWaitingSince = shift(info.serverWaitingSince)
        }
        this.notifier.log(`[DEBUG] ${name}: ApprovalHandler result: action=${result.action}, reason=${result.reason}`)
        this.updateLiveState(true)
        info.consecutiveApproves = result.consecutiveApproves

        // Prompt capture: link the approver's decision to the captured block.
        if (this.promptCapturer) {
          try { this.promptCapturer.onDecision(name, info.captureId, result) } catch { /* never throw */ }
        }

        // Set cooldown after approval attempt (regardless of result) — from the
        // answer, not the request: a slow bot must not end the cooldown early.
        info.lastApprovalAttempt = Date.now()

        // If approved, reset waiting timer - we've taken action
        if (result.action === 'approved') {
          this.notifier.log(`[DEBUG] ${name}: Approval successful, resetting waitingSince timer`)
          info.lastEscalation = null
          info.waitingSince = now
          info.lastWaitingAlert = null
          info.alerted.clear()
          info.alertInFlight.clear()        // progress: a later identical prompt is a new one
          // An approval is progress: a chain of quickly auto-approved prompts is
          // not one stuck episode → restart the hard-cap clock.
          info.serverWaitingSince = now
          info.hardCapAlerted = false
          this.fpReset(name)
        } else if (result.action === 'escalated') {
          info.escalationReason = result.reason
          const identity = promptIdentitySig(tailContent)
          const critical = result.severity === 'critical'
          if (!result.notice) {
            // No notice → the safety net below provides the backstop.
          } else if (this.alreadyAlerted(name, info, identity, 're-escalation')) {
            // Once per prompt (owner policy 1003): the Approver's ESCALATION_TTL
            // re-escalation of a prompt the manager already got is not re-sent.
            // A failed delivery keeps the mark (its own escalation is re-sent);
            // only a stale drop un-marks it.
          } else if (result.reason === 'unparseable-permission' && !critical && gateVerdict(this.captureScreen(name) ?? tailContent) === 'trace') {
            // (G) Rule 2: an unparseable result on a screen with dialog traces is
            // re-checked on a fresh capture after UNPARSEABLE_RECHECK_MS before it
            // is sent (a lagging 'waiting' right after an approval clears by then).
            // Ambiguous screens (no box, no traces) escalate immediately.
            const fresh = this.captureScreen(name) ?? tailContent
            this.fpHeld.set(name, { message: result.notice.message, severity: result.severity ?? 'manual', dueAt: now + UNPARSEABLE_RECHECK_MS, screen: fresh, rechecks: 0 })
            this.notifier.log(`[DEBUG] ${name}: unparseable with dialog traces → re-check in ${UNPARSEABLE_RECHECK_MS}ms before escalating`)
            return
          } else if (!this.stillPending(name, tailContent, !critical)) {
            // The prompt the Approver judged is no longer the live bottom dialog
            // (answered / scrolled away / replaced). Not sent; if it IS still
            // pending, the safety net alerts it from a fresh screen. Critical
            // escalations skip the same-dialog check (QA MED2).
          } else {
            // The Approver is the classifier, not the emitter: it hands us the
            // escalation text + severity and WE apply the noise gates.
            this.emitEscalation(name, info, result.severity ?? 'manual', result.notice.message, identity)
          }
        } else if (result.action === 'rejected') {
          // Reject keys were fired → like an approval, the prompt is acted on:
          info.lastEscalation = null
          // restart the waiting timer so its aftermath never counts as stuck.
          info.waitingSince = now
          info.lastWaitingAlert = null
          info.alerted.clear()
          info.alertInFlight.clear()
          // A rejection still carries a manager-facing notice.
          if (result.notice) {
            this.emitEscalation(name, info, result.severity ?? 'manual', result.notice.message)
          }
        }
        // 'skipped' ('Already escalated' — any case: the Approver also says
        // 'unparseable-permission (already escalated)', QA HIGH b —, approve-failed,
        // cooldown, dry-run …): nothing to do here; the safety net below decides.
      }
    } else {
      // No approval handler - escalate all to manager (through the noise gates)
      if (info.lastNotifiedState !== 'waiting') {
        this.emitEscalation(name, info, 'manual', `Waiting - no approval handler configured`)
        info.lastNotifiedState = 'waiting'
      }
    }

    // Safety net — the "at least once" guarantee. Runs on every poll, whatever
    // happened above (QA LOW: handled-forever paths, an escalation held by grace,
    // a cancelled emit): a prompt pending past waitingThreshold that the manager
    // has NOT been alerted about (this prompt identity, any alert kind) gets ONE
    // alert. Already alerted → silent, unless repeats are explicitly enabled
    // (pendingRealertMs > 0, owner policy 1003: repeats only behind a flag).
    // The threshold counts for THIS prompt (a new prompt in a long episode is
    // not instantly "stuck"): since max(waiting start, prompt first seen).
    const identity = promptIdentitySig(tailContent)
    // Fresh clock: the approver call above may have awaited the bot for a long
    // time (its duration was added to the timers as a pause).
    const netNow = Date.now()
    if (identity !== info.curIdentity || info.curIdentitySince === null) {
      info.curIdentity = identity
      info.curIdentitySince = netNow
    }
    const pendingSince = Math.max(info.waitingSince ?? netNow, info.curIdentitySince)
    const waitingDuration = netNow - pendingSince
    this.notifier.log(`[DEBUG] ${name}: waitingDuration=${waitingDuration}ms, threshold=${this.options.waitingThreshold}ms`)
    if (waitingDuration <= this.options.waitingThreshold) return
    const reason = info.escalationReason || ''
    const alertedAt = info.alerted.get(identity)
    if (alertedAt === undefined && info.alertInFlight.has(identity)) {
      this.notifier.log(`[DEBUG] ${name}: Safety net suppressed — alert for this prompt is queued / held, not yet delivered (id=${identity})`)
    } else if (alertedAt === undefined) {
      if (!this.stillPending(name, tailContent, false)) return // cancelled (logged); re-evaluated next poll
      const seconds = Math.round(waitingDuration / 1000)
      const head = reason ? `Waiting for ${seconds}s: ${reason}` : `Waiting for ${seconds}s`
      let detail = ''
      const lastLines = tailContent.split('\n').filter((l: string) => l.trim()).slice(-5).join(' ').trim()
      if (lastLines.length > 0) detail = ' | ' + lastLines.substring(0, 200)
      this.notifier.log(`[DEBUG] ${name}: Safety net triggered! Sending stuck notification`)
      // A prompt still stuck past the (long) waiting threshold is a real
      // human-needed case: manual severity (grace already elapsed).
      this.emitEscalation(name, info, 'manual', this.formatWithScreen(head, tailContent) ?? `${head}${detail}`, identity)
    } else if (this.options.pendingRealertMs > 0 && netNow - alertedAt >= this.options.pendingRealertMs) {
      if (!this.stillPending(name, tailContent, false)) return
      const head = `Still pending after ${Math.round(waitingDuration / 1000)}s (re-alert)${reason ? `: ${reason}` : ''}`
      this.notifier.log(`[DEBUG] ${name}: pending-prompt re-alert (${Math.round((netNow - alertedAt) / 1000)}s since the last alert, realert enabled)`)
      this.emitEscalation(name, info, 'manual', this.formatWithScreen(head, tailContent) ?? head, identity)
    } else {
      this.notifier.log(`[DEBUG] ${name}: Safety net suppressed — same pending prompt already alerted (id=${identity})`)
    }
  }

  /** Is an approver (bot) call for this session pending? No time limit. */
  private botInFlight(info: SessionInfo): boolean {
    return info.approvalInFlightSince !== null
  }

  /**
   * (G) Input-box gate. Captures the pane fresh (server tailContent may lag) and
   * returns true when Claude's normal input box is visible → the 'waiting' is a
   * false positive: log, count, drop any held escalation, and send the one-time
   * summary once suppression has been continuous for SUPPRESSION_SUMMARY_MS.
   */
  private gateSuppressed(name: string, tailContent: string, now: number): boolean {
    const fresh = this.captureScreen(name) ?? tailContent
    if (gateVerdict(fresh) !== 'input-box') return false
    const { state, summarize } = recordSuppression(this.fpSuppression.get(name) ?? emptySuppression(), now)
    this.fpSuppression.set(name, state)
    if (this.fpHeld.delete(name)) this.notifier.log(`[DEBUG] ${name}: held unparseable escalation dropped — input box visible on re-check`)
    this.notifier.log(`[DEBUG] ${name}: 'waiting' but input box visible on fresh capture → suppressed (no approver call, no escalation; streak ${state.count})`)
    // once per waiting episode (owner policy 1003), not once per streak — a
    // flapping server restarts the streak but it is the same situation
    if (summarize && !this.fpSummarized.has(name)) {
      this.fpSummarized.add(name)
      this.notifier.notify(name, 'escalation', suppressionSummaryMessage(state, now), false)
    }
    return true
  }

  /**
   * stale-esc pre-emit gate: re-capture the pane right before an escalation is
   * sent and confirm the prompt it was decided on is still live at the bottom
   * (and, `sameTarget`, is the same dialog). false → cancelled (logged).
   */
  private stillPending(name: string, decisionScreen: string, sameTarget: boolean): boolean {
    return this.checkPending(name, decisionScreen, sameTarget).ok
  }

  /** stillPending() with the reason (the held re-check re-holds on 'screen-changed'). */
  private checkPending(name: string, decisionScreen: string, sameTarget: boolean): EscalationFreshness {
    const v: EscalationFreshness = this.tmuxExists(`ist--${name}`)
      ? verifyEscalationFreshness(decisionScreen, this.captureScreen(name), { sameTarget })
      : { ok: false, why: 'session-gone' }
    if (!v.ok) {
      this.notifier.log(`[DEBUG] ${name}: escalation cancelled before emit — ${v.why} on fresh capture (stale prompt)`)
    }
    return v
  }

  /** Owner policy 1003: was this prompt already alerted in this episode? Logs when so. */
  private alreadyAlerted(name: string, info: SessionInfo, identity: string, what: string): boolean {
    if (info.alerted.has(identity)) {
      this.notifier.log(`[DEBUG] ${name}: ${what} suppressed — same pending prompt already alerted (id=${identity})`)
      return true
    }
    if (!info.alertInFlight.has(identity)) return false
    this.notifier.log(`[DEBUG] ${name}: ${what} suppressed — alert for this prompt is queued / held, not yet delivered (id=${identity})`)
    return true
  }

  /** (G) End of a suppression streak / held escalation (active, approved, or left 'waiting'). */
  private fpReset(name: string): void {
    this.fpSuppression.delete(name)
    this.fpHeld.delete(name)
  }

  /**
   * Single escalation emitter (SRP: the Approver classifies, the Monitor emits).
   * Applies the noise gates:
   *   - 'routine'  → demoted: logged, never sent to the manager (D)
   *   - 'critical' → bypass all gates, send immediately (dangerous DENY / circuit)
   *   - 'manual'   → subject to the approver-grace window (B): held until the
   *                  prompt has been continuously blocked past `approverGraceMs`,
   *                  so a fast auto-approve / external approver can resolve it
   *                  first (suppressing the duplicate).
   * (C) coalescing is DEFERRED (not in this integration): this emitter fires
   * per-session for now; a burst-digest wrapper is a tracked follow-up.
   */
  private emitEscalation(
    name: string,
    info: SessionInfo,
    severity: EscalationSeverity,
    message: string,
    /**
     * promptIdentitySig of the prompt this alert is about: recorded in
     * info.alerted (one alert per prompt) and un-recorded if the delivery
     * fails or is dropped, so the safety net can still alert it (QA 1002 MED2).
     */
    identity?: string,
    opts: { skipGrace?: boolean } = {}
  ): boolean {
    if (severity === 'routine') {
      this.notifier.log(`[ROUTINE] ${name}: ${message}`)
      return false
    }

    const now = Date.now()
    const blockedForMs = info.blockedSince != null ? now - info.blockedSince : Infinity
    if (!opts.skipGrace && !shouldEmitAfterGrace(severity, blockedForMs, this.options.approverGraceMs)) {
      this.notifier.log(
        `[DEBUG] ${name}: escalation held for approver-grace (${Math.round(blockedForMs)}ms/${this.options.approverGraceMs}ms) — ${message.split('\n')[0]}`
      )
      return false
    }

    // 1009: only a DELIVERED alert marks the prompt alerted. Until then it is
    // in flight (held while the manager has a dialog open) — suppresses
    // duplicates, and is dropped on failure so the safety net can retry.
    const { alerted, alertInFlight } = info
    if (identity !== undefined) alertInFlight.set(identity, now)
    info.lastWaitingAlert = now
    const esc: NonNullable<SessionInfo['lastEscalation']> = { at: now, reason: message.split('\n')[0].trim(), file: null, delivery: 'queued', identity: identity ?? null }
    info.lastEscalation = esc
    const isCurrent = this.escalationIsCurrent(name, info)
    // Still the same escalation for the same live prompt? (progress / episode
    // end clears alertInFlight; a new prompt changes curIdentity)
    const mine = (): boolean => identity !== undefined && this.sessions.get(name) === info
      && alertInFlight.get(identity) === now && info.curIdentity === identity && info.lastState === 'waiting'
    let resends = 0
    let rechecks = 0
    const onOutcome = (o: DeliveryOutcome): void => {
      if (identity === undefined) {
        esc.delivery = o.status === 'delivered' ? 'delivered' : 'failed'
        return
      }
      if (alertInFlight.get(identity) !== now) return // superseded / cleared (progress, episode end)
      if (o.status === 'delivered') {
        esc.delivery = 'delivered'
        alertInFlight.delete(identity)
        alerted.set(identity, now)
        return
      }
      if (o.status === 'dropped' && o.reason === 'stale') {
        // The prompt it described is gone: nothing to deliver any more.
        esc.delivery = 'failed'
        alertInFlight.delete(identity)
        return
      }
      // Failed: the prompt stays marked (no new escalation for it).
      if (o.status === 'failed' && (o.inputPending || o.uncertain)) {
        // The text may already be in the recipient's input box → do NOT type
        // it again; only re-check the recipient's screen later.
        scheduleRecheck()
        return
      }
      esc.delivery = 'failed'
      scheduleResend()
    }
    const later = (ms: number, fn: () => void): void => {
      const t = setTimeout(() => { this.escalationTimers.delete(t); if (this.running) fn() }, ms)
      t.unref?.()
      this.escalationTimers.add(t)
    }
    const scheduleResend = (): void => {
      const wait = ESCALATION_RESEND_BACKOFF_MS[Math.min(resends, ESCALATION_RESEND_BACKOFF_MS.length - 1)]
      resends++
      later(wait, () => {
        if (!mine()) return
        this.notifier.log(`[DEBUG] ${name}: re-sending the same escalation (id=${identity}, retry ${resends}) — not delivered before`)
        esc.delivery = 'queued'
        this.notifier.notify(name, 'escalation', message, false, { isCurrent, onOutcome, detailFile: esc.file })
      })
    }
    const scheduleRecheck = (): void => {
      const wait = INPUT_PENDING_RECHECK_MS[Math.min(rechecks, INPUT_PENDING_RECHECK_MS.length - 1)]
      rechecks++
      later(wait, () => {
        if (!mine()) return
        const recipient = normalizeSessionName(this.notifier.recipientFor(name))
        const marker = esc.file ?? `ESCALATE ${name}`
        const held = inputBoxHolds(this.captureScreen(recipient), marker)
        if (held === false) {
          // Our text left the recipient's input box → it was taken.
          this.notifier.log(`[DEBUG] ${name}: escalation id=${identity} no longer in ${recipient}'s input box → treated as delivered`)
          esc.delivery = 'delivered'
          alertInFlight.delete(identity!)
          alerted.set(identity!, now)
          return
        }
        this.notifier.log(`[DEBUG] ${name}: escalation id=${identity} ${held ? `still in ${recipient}'s input box` : `input box of ${recipient} not readable`} — not re-typed, re-check later`)
        scheduleRecheck()
      })
    }
    const file = this.notifier.notify(name, 'escalation', message, true, { isCurrent, onOutcome })
    esc.file = file ?? null
    this.updateLiveState(true)
    return true
  }

  /**
   * Freshness check for a queued escalation (stale-esc F2): still current while
   * the session is at the SAME settled prompt (blockedSig) it was emitted for.
   * The prompt being answered / replaced resets or changes blockedSig. No
   * settled prompt at emit time (backstop alerts) → no check.
   */
  private escalationIsCurrent(name: string, info: SessionInfo): (() => boolean) | undefined {
    const sig = info.blockedSig
    if (sig === null) return undefined
    return () => this.sessions.get(name) === info && info.blockedSig === sig
  }

  /**
   * Apply the injected screenDetailFormatter (same format as Approver
   * escalations). Returns null when none is configured or it fails, so the
   * caller keeps its legacy message — formatting can never break alerting.
   */
  private formatWithScreen(reasonLine: string, screen: string): string | null {
    if (!this.screenDetailFormatter) return null
    try {
      return this.screenDetailFormatter(reasonLine, screen)
    } catch (err) {
      this.notifier.log(`[WARN] screenDetailFormatter failed — using legacy alert: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  private mapPrimaryToState(primary: string): SessionState {
    switch (primary) {
      case 'active': return 'working'
      case 'waiting': return 'waiting'
      case 'idle': return 'idle'
      default: return 'idle'
    }
  }

  /**
   * Check if a Claude agent is running in the given tmux session
   */
  /**
   * Layer 2 stall backstop (opt-in via stallThreshold > 0). Captures the screen
   * (throttled), tracks whether it changed, and — only when static past the
   * threshold with the agent alive and the adapter recognizing nothing — emits a
   * single, non-committal escalation. Never blocks, never sends keys. All the
   * reset/re-arm/throttle/gating logic is the pure evaluateStall() state machine.
   */
  private async checkStall(name: string, info: SessionInfo): Promise<void> {
    if (this.options.stallThreshold <= 0) return  // opt-in; off by default
    const now = Date.now()

    // Throttle expensive tmux captures independently of the poll interval.
    if (info.lastStallCapture && now - info.lastStallCapture < STALL_CAPTURE_INTERVAL) return
    info.lastStallCapture = now

    const screen = this.captureScreen(name) ?? ''
    const screenHash = hashScreen(screen)

    const evaluation = this.stallEvaluator ? this.stallEvaluator(name, screen) : null

    const outcome = evaluateStall({
      now,
      screenHash,
      prevHash: info.lastScreenHash,
      screenChangeAt: info.lastScreenChangeAt,
      lastAlert: info.lastStallAlert,
      stallThreshold: this.options.stallThreshold,
      alive: await this.agentRunning(`ist--${name}`),
      serverPrimary: info.serverStatus?.primary,
      evaluation,
    })

    if (outcome.kind === 'reset') {
      info.lastScreenHash = screenHash
      info.lastScreenChangeAt = outcome.changeAt
      info.lastStallAlert = null  // re-arm on any screen change
    } else if (outcome.kind === 'alert') {
      const seconds = Math.round(outcome.staticForMs / 1000)
      const head = `No output for ${seconds}s and not actively running — possibly a stuck/unrecognized prompt. Please check.`
      this.notifier.notify(name, 'escalation', this.formatWithScreen(head, screen) ?? head)
      info.lastStallAlert = now
    }
    // 'hold' / 'disabled' → no state change beyond the capture timestamp
  }

  private async agentRunning(tmuxName: string): Promise<boolean> {
    return (await this.agentKind(tmuxName)) !== null
  }

  /**
   * Which AI CLI runs in the pane: 'claude', 'other' (codex/gemini/cursor) or
   * null (none — e.g. Claude exited/crashed and only the shell is left, with
   * its last frame still on screen).
   */
  private async agentKind(tmuxName: string): Promise<'claude' | 'other' | null> {
    try {
      // Exact-match PANE target ('=name:'): prevents a dead short-named session
      // from prefix-matching a live longer-named one (which would make
      // agentRunning() a false-positive). display-message resolves a PANE, so
      // the '=' prefix MUST be followed by ':' — '=name' alone yields an empty
      // pid ("can't find pane"), reading even a live session as dead.
      const pid = execSync(
        `tmux display-message -p -t "=${tmuxName}:" '#{pane_pid}'`,
        { encoding: 'utf-8', timeout: 5000 }
      ).trim()
      if (!pid) return null

      const tree = execSync(
        `pstree -p ${pid}`,
        { encoding: 'utf-8', timeout: 5000 }
      )
      // CLI-agnostic liveness (de-Claude): recognize any supported AI CLI, not
      // just claude — otherwise codex/gemini/cursor sessions read as "no agent".
      if (/claude/i.test(tree)) return 'claude'
      return /(codex|gemini|cursor)/i.test(tree) ? 'other' : null
    } catch {
      return null
    }
  }

  private tmuxExists(name: string): boolean {
    try {
      // Exact-match target ('=' prefix): without it, has-session prefix-matches,
      // so a dead session (e.g. ist--smon-mgr-appr) would report as existing by
      // matching a live longer-named session (e.g. ist--smon-mgr-approval).
      execSync(`tmux has-session -t "=${name}" 2>/dev/null`, { encoding: 'utf-8' })
      return true
    } catch {
      return false
    }
  }

  /**
   * Reconnect to detection-server
   * Used when detector-agent restarts and smon needs to re-establish connection
   */
  /** Link to the detection-server is down (client exists but is not connected). */
  private linkDegraded(): boolean {
    return !!this.client && !this.client.isConnected
  }

  private onLinkDown(): void {
    if (this.linkDownSince !== null) return
    const now = Date.now()
    this.linkDownSince = now
    this.linkReconnectAttempt = 0
    this.linkNextReconnectAt = now + LINK_RECONNECT_BACKOFF_MS[0]
  }

  private onLinkUp(): void {
    if (this.linkDownSince === null) return
    const downFor = Math.round((Date.now() - this.linkDownSince) / 1000)
    this.linkDownSince = null
    this.linkReconnectAttempt = 0
    this.linkDownCounted = false
    if (this.linkDownNotified) {
      this.linkDownNotified = false
      this.notifier.notify('smon', 'info', `detection-server link restored after ${downFor}s — server status monitoring resumed`, false)
    } else {
      this.notifier.log(`[LINK] detection-server link restored after ${downFor}s`)
    }
    // Statuses held from before the outage (or synthesized from captures while
    // it lasted) are stale; the resubscribe brings fresh ones.
    for (const info of this.sessions.values()) {
      info.staleProbe = null
      info.serverStatus = null
      info.tailContent = null
      info.noStatusSince = null
    }
  }

  /**
   * 1003: detector-client gives up after `maxReconnectAttempts` (≈30s) and only
   * emits an error → an outage longer than that left smon disconnected for
   * good (13:28:22, 5h+). While the link is down: reconnect with backoff
   * (LINK_RECONNECT_BACKOFF_MS, capped at 60s; onConnect re-subscribes), and
   * tell the manager ONCE after LINK_DOWN_ALERT_MS (recovery: once).
   */
  private superviseLink(now: number): void {
    if (!this.client) return
    if (this.client.isConnected) {
      if (this.linkDownSince !== null) this.onLinkUp() // connect event missed
      return
    }
    if (this.linkDownSince === null) this.onLinkDown()
    const downFor = now - this.linkDownSince!
    if (!this.linkDownCounted && downFor >= LINK_DOWN_ALERT_MS) {
      this.linkDownCounted = true
      if (this.linkLastNoticeAt !== null && now - this.linkLastNoticeAt < LINK_NOTICE_COOLDOWN_MS) {
        // repeated outages: one notice (+ its recovery) per cooldown window
        this.linkSuppressedOutages++
        this.notifier.log(`[LINK] detection-server down ${Math.round(downFor / 1000)}s — manager not re-notified (last notice ${Math.round((now - this.linkLastNoticeAt) / 1000)}s ago; ${this.linkSuppressedOutages} outage(s) held for the next notice)`)
      } else {
        const more = this.linkSuppressedOutages > 0 ? ` (+${this.linkSuppressedOutages} earlier outage(s) ≥ ${LINK_DOWN_ALERT_MS / 1000}s not reported separately)` : ''
        this.linkSuppressedOutages = 0
        this.linkLastNoticeAt = now
        this.linkDownNotified = true
        this.notifier.notify(
          'smon',
          'warning',
          `detection-server unreachable for ${Math.round(downFor / 1000)}s — reconnecting with backoff; meanwhile Claude sessions are judged from direct tmux captures (alerts only, no auto-approval)${more}`,
          false
        )
      }
    }
    if (this.authGuard?.authFailed) return // a reconnect cannot fix a refused token
    if (now < this.linkNextReconnectAt) return
    const wait = LINK_RECONNECT_BACKOFF_MS[Math.min(this.linkReconnectAttempt, LINK_RECONNECT_BACKOFF_MS.length - 1)]
    this.linkReconnectAttempt++
    this.linkNextReconnectAt = now + wait
    this.notifier.log(`[LINK] detection-server down ${Math.round(downFor / 1000)}s — reconnect attempt ${this.linkReconnectAttempt} (next in ${wait}ms)`)
    void this.client.connect().catch(() => { /* next attempt is scheduled */ })
  }

  /**
   * Connected, but the session's status push STOPPED (1003: smon-mgr-cli frozen
   * 'idle' 12:18–13:28): a live prompt appeared on a direct capture and the
   * server has pushed nothing since, for ≥ STALE_PROMPT_MS. Live Claude agent
   * only. Treated as 'waiting' — synthesized: alerts only, never approver keys.
   * Captures throttled per session until confirmed.
   */
  private async stalePromptOverride(name: string, info: SessionInfo, serverPrimary: string): Promise<boolean> {
    const now = Date.now()
    const probe = info.staleProbe
    // Before confirmation the capture is throttled; once confirmed it runs every
    // poll so the session does not flap waiting ↔ non-waiting between checks.
    if (probe && !probe.confirmed && now - probe.checkedAt < STALE_CHECK_INTERVAL) {
      return false
    }
    const screen = this.captureScreen(name)
    if (screenPrimary(screen) !== 'waiting') {
      info.staleProbe = null
      return false
    }
    const identity = promptIdentitySig(screen!)
    if (!probe || probe.identity !== identity) {
      info.staleProbe = { identity, since: now, checkedAt: now, confirmed: false }
      return false
    }
    probe.checkedAt = now
    // Only when the server's status actually STOPPED (QA (2)): it has pushed
    // nothing since this prompt appeared, for STALE_PROMPT_MS. A server that
    // keeps reporting (even 'idle') is trusted — it disagrees, it is not stale.
    if (info.lastStatusAt !== null && info.lastStatusAt >= probe.since) {
      info.staleProbe = null
      return false
    }
    if (now - probe.since < STALE_PROMPT_MS) return false
    if (!probe.confirmed && (await this.agentKind(`ist--${name}`)) !== 'claude') return false
    info.tailContent = screen
    if (probe.confirmed) return true
    probe.confirmed = true
    this.notifier.log(`[STALE] ${name}: server says '${serverPrimary}' but a prompt has been on screen for ${Math.round((now - probe.since) / 1000)}s → server status stale, judging from direct capture`)
    return true
  }

  async reconnect(): Promise<void> {
    this.notifier.log('Reconnecting to detection-server...')

    // Clean up existing subscriptions
    for (const unsubscribe of this.unsubscribeFns.values()) {
      unsubscribe()
    }
    this.unsubscribeFns.clear()

    // Disconnect existing client
    if (this.client) {
      this.client.disconnect()
      this.client = null
    }

    // Reset all session server statuses so they get fresh data
    for (const info of this.sessions.values()) {
      info.serverStatus = null
      info.noStatusSince = null
      info.resubscribeFailures = 0
      info.resubscribeAlerted = false
    }

    // Re-connect (onConnect callback will call resubscribeAllSessions)
    await this.connectToServer()
    this.notifier.log('Reconnected successfully')
  }

  /**
   * Re-authenticate after a credential refresh (auth guard recovery).
   * detector-client ≥0.8 → client.reauthenticate(): same client and handlers,
   * token re-read, subscriptions re-sent on connect. Older clients → full
   * reconnect(), where the new client reads the token on connect.
   */
  private async reauthenticate(): Promise<void> {
    // Never resurrect a stopped monitor from an in-flight recovery.
    if (!this.running) throw new Error('monitor stopped')
    const client = this.client as unknown as { reauthenticate?: () => Promise<void> } | null
    if (client && typeof client.reauthenticate === 'function') {
      this.notifier.log('Re-authenticating detection-server connection...')
      for (const info of this.sessions.values()) {
        info.serverStatus = null
        info.noStatusSince = null
        info.resubscribeFailures = 0
        info.resubscribeAlerted = false
      }
      await client.reauthenticate()
      return
    }
    await this.reconnect()
  }

  /**
   * Check if connected to detection server
   */
  get isConnected(): boolean {
    return this.client?.isConnected ?? false
  }

  /**
   * Get the notifier instance (for external use)
   */
  getNotifier(): Notifier {
    return this.notifier
  }
}
