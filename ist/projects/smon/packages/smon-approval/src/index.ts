/**
 * @ist/smon-approval
 *
 * Permission request analysis and approval/rejection/escalation decisions
 */

// Actions (approveSession / rejectSession / approveWithKey) are deliberately
// NOT exported: every keystroke must go through KeySender, which enforces the
// notify-only guard (QA LOW-5a). Use Approver or KeySender instead.

// Allowed tools matching — RETIRED from the approval decision (M2c/de-Claude).
// Kept exported for backward compatibility + the Approver's migration hint only;
// deterministic auto-approval is regex-only (autoApproveRules). Do not use these
// to auto-approve.
export {
  shouldAutoApprove,
  matchesAllowedTool,
  getSessionAllowedTools,
  getSessionProfile,
  getAllowedTools,
} from './allowedTools.js'

// Tier D — Deterministic Gate
export {
  evaluateTierD,
  type TierDOutcome,
  type TierDVerdict,
  type TierDOptions,
} from './deterministicGate.js'
export { AutoApproveRules } from './autoApproveRules.js'
// ── passbook design v2 P3: CLI-neutral prompt window / pending / responder / breaker ──
export {
  extractWindow,
  windowStillOpen,
  windowSignature,
  promptCacheSignature,
  normalizeLine,
  DEFAULT_WINDOW_MAX_CHARS,
} from './promptWindow.js'
export type { PromptWindow, ExtractWindowOptions } from './promptWindow.js'
export { PendingTracker, OncePasses, newPendingId, commandKey, ONCE_TTL_MS } from './pending.js'
export type { Pending, ObserveResult, OncePass } from './pending.js'
export { buildJudgeRequest, formatPendingEscalation, REMEMBER_PRINCIPLE } from './pendingMessage.js'
export type { PendingInfo, JudgeRequestLike, JudgeOutputLike, GateEffect } from './pendingMessage.js'
export { Responder } from './responder.js'
export type { ResponderTransport, ResponderOptions, ResponderEvent, RespondInput, RespondResult } from './responder.js'
export type { CommandAnalyzer, AnalyzerResult, AnalyzerSegment, AnalyzerNestedCode, AnalyzerWriteTarget } from './analyzerContract.js'
export { analyzerHumanOnly } from './unparseablePolicy.js'
export { permissionConfigMatch, permissionConfigChecker, DEFAULT_CLI_ADAPTER } from './cliAdapter.js'
export type { CliPermissionAdapter, CliAdapterContext } from './cliAdapter.js'
export { ApprovalBreaker, DEFAULT_BREAKER } from './breaker.js'
export type { BreakerConfig, BreakerKind, BreakerCheck } from './breaker.js'
export {
  PASSBOOK_SCHEMA_VERSION,
  PASS_EFFECTS,
  parseScope,
  formatScope,
  scopeSpecificity,
  scopeApplies,
  validateEntry,
  normalizeEntry,
  parsePassbook,
  passEntriesFromPatterns,
  splitWords,
  programWords,
  matchEntry,
  viewFor,
  strongest,
} from './passbook.js'
export type {
  PassEffect,
  PassScope,
  PassMatch,
  PassEntry,
  PassbookFile,
  SessionIdentity,
  PassCommand,
  PassJudgeContext,
  PassJudgement,
  PassbookView,
  PassbookParse,
} from './passbook.js'
export {
  segmentCommand,
  commandText,
  remoteWriteMatch,
  remoteWriteScan,
  type Segment,
  type SegmentKind,
  type SegmentResult,
} from './segmentCommand.js'
export {
  rulesGuard,
  rulesGuardVerdict,
  isProtectedConfigPath,
  protectedness,
  smonAllowWriteMatch,
  configWriteMatch,
  configWriteVerdict,
  redirectTargets,
  type RulesGuardOptions,
  type GuardHit,
} from './rulesGuard.js'
export {
  isInside,
  judgeWriteTargets,
  judgeScratchpadTargets,
  protectedWriteTarget,
  type SessionContext,
} from './sessionPaths.js'
export {
  resolveSessionContext,
  createSessionContextResolver,
  nearestRealpath,
  projectSlug,
  type SessionContextDeps,
} from './sessionContext.js'
export {
  routeUnparseable,
  routeSensitive,
  classifyHeredoc,
  stripHeredocBodies,
  type UnparseableRoute,
  type HeredocClass,
} from './unparseablePolicy.js'

// Approver
export {
  Approver,
  bridgeStructured,
  type NotificationSender,
  type SessionPermissionState,
  type ApproverOptions,
  type ApprovalResult,
  type EscalationSeverity,
  type EntryLevel,
  type StructuredResponder,
} from './approver.js'

// Escalation detail — screen block attached to escalation notices.
// extractPromptRegion is the shared, pure prompt-region extractor (reuse it;
// do not re-implement question-block detection elsewhere).
export {
  extractPromptRegion,
  selectScreenDetail,
  renderScreenDetail,
  formatEscalationNotice,
  formatTargetLine,
  parseEscalationDetail,
  DEFAULT_ESCALATION_DETAIL,
  DEFAULT_DETAIL_MAX_LINES,
  DEFAULT_DETAIL_MAX_BYTES,
  PROMPT_FALLBACK_TAIL,
  type EscalationDetailMode,
  type PromptRegion,
  type ScreenDetail,
  type DetailOptions,
  type NoticeTarget,
} from './escalationDetail.js'
export { buildScreenSnippet } from './approver.js'

// Single keystroke gate (notify-only guard lives here).
export {
  KeySender,
  type KeyOp,
  type KeyActions,
  type KeySenderOptions,
  type NotifyOnlyPolicy,
  type StructuredFire,
} from './keySender.js'

// Sender attribution for imessenger's event log (env only, no --from flag).
// These configure; they send nothing (the keystroke actions stay unexported).
export {
  setMessengerFrom,
  getMessengerFrom,
  messengerEnv,
  MESSENGER_CALLER,
  DEFAULT_MESSENGER_FROM,
} from './actions.js'
