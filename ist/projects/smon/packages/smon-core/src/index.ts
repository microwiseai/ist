/**
 * @ist/smon-core
 *
 * Core session monitoring functionality:
 * - SessionMonitor: state detection, WebSocket connection
 * - Notifier: notification sending to manager
 * - ApprovalHandler interface for pluggable approval logic
 */

export {
  SessionMonitor,
  SessionState,
  SessionPermissionState,
  ApprovalResult,
  ApprovalHandler,
  MonitorOptions,
  normalizeWaitingSignature,
} from './monitor.js'

export {
  Notifier,
  NotifierOptions,
  EventType,
} from './notifier.js'

export {
  sendMessage,
  MessageDeliverer,
  defaultDeliverer,
  runImessengerSend,
  EXIT_DELIVERED,
  EXIT_NOT_DELIVERED,
  EXIT_REJECTED_WAITING,
  EXIT_BUSY,
  RETRYABLE_EXIT_CODES,
  DEFAULT_BACKOFF_MS,
  DEFAULT_SEND_TIMEOUT_MS,
  buildMessengerEnv,
  MIN_RETRY_VERSION,
  parseVersion,
  parseCliVersion,
  versionAtLeast,
  probeImessengerVersion,
  type DeliveryOutcome,
  type DelivererOptions,
  type SendAttempt,
} from './messenger.js'
export {
  formatManagerLine,
  parseNotice,
  needsDetailFile,
  writeDetailFile,
  pruneDetailFiles,
  DEFAULT_ESCALATION_DIR,
} from './escalationLine.js'
export { managerLine, managerLineKey } from './notifier.js'
export {
  LIVE_STATE_SCHEMA_VERSION,
  LIVE_HEARTBEAT_MS,
  LIVE_STALE_AFTER_MS,
  defaultLiveStateDir,
  liveStatePath,
  writeLiveState,
  removeLiveState,
  pruneDeadLiveStates,
  registerLiveContributor,
  unregisterLiveContributor,
  flushLiveState,
  type LiveContributor,
  type LiveRole,
  type LiveStateFile,
  type LiveSessionState,
  type LiveSessionStateName,
  type LiveWaitingStatus,
  type LiveEscalation,
} from './liveState.js'

// Layer 2 stall backstop — types for the injected adapter re-check + the pure
// decision helpers (exported for consumers/tests).
export {
  evaluateStall,
  hashScreen,
  StallEvaluator,
  StallEvaluation,
  StallSignals,
  StallOutcome,
} from './stall.js'

// Noise-reduction primitives (A/B/C): pure dwell / grace / coalesce helpers.
export {
  looksActive,
  evaluateStabilization,
  shouldEmitAfterGrace,
  evaluateIdleSettle,
  type StabilizationInput,
  type StabilizationOutcome,
  type StabilizationKind,
  type EscalationSeverity,
  type IdleSettleState,
  type IdleSettleInput,
  type IdleSettleOutcome,
} from './noise.js'

// Prompt capture — CLI-agnostic question-screen collection (pure extractor /
// signature / masking + never-throw JSONL store + reader/aggregator).
export {
  extractPromptBlock,
  rawTailOf,
  hasAffordance,
  maskSecrets,
  redactSensitive,
  isSensitiveLine,
  capText,
  REMOVED_LINE,
  LONG_TOKEN,
  replaceLongTokens,
  normalizePromptLine,
  promptSkeleton,
  promptSignature,
  blockHash,
  PromptCaptureStore,
  PromptCapturer,
  defaultPromptCaptureDir,
  readPromptRecords,
  aggregatePromptStats,
  PROMPT_RETENTION_DAYS,
  PROMPT_MAX_FILE_BYTES,
  PROMPT_DEDUP_TTL_MS,
  type PromptBlock,
  type PromptBlockMethod,
  type PromptCaptureRecord,
  type PromptDecisionRecord,
  type PromptRecord,
  type PromptCaptureStoreOptions,
  type PromptCapturerOptions,
  type PromptCaptureContext,
  type PromptSignatureStats,
  type PromptStats,
} from './promptCapture.js'

export { classifyWaitingScreen, hasPromptSignal, type WaitingScreenKind } from './noise.js'

// Read-only prompt collector across ALL ist sessions (no approval / keys / notify).
export {
  PromptCollector,
  isLivePromptScreen,
  listIstSessions,
  capturePane,
  type PromptCollectorOptions,
  type CollectorClient,
  type CollectorStats,
} from './promptCollector.js'

// Notify-only inbox guard (held delivery for sessions that must get no keys).
export { GuardedInboxProcessor, inboxTmuxTarget, type InboxGuardOptions } from './inboxGuard.js'
// hasPromptSignal is exported once, from noise.js (superset: + option-block detection).
// promptSignal.ts keeps its own copy for the inbox guard until noise-fix consolidates it.
export { isPromptScreen, hasIdleInputBox } from './promptSignal.js'
export { normalizeSessionName } from './sessionName.js'
export { sensitiveLineMask } from './promptCapture.js'

// Passbook P3 (design §3.2 / §11): live session source, escalation recipient
// resolver (manager ?? owner), prompt ledger store.
export {
  createIstSessionSource,
  staticSessionSource,
  liveIstSessions,
  listTmuxSessions,
  readSessionRegistry,
  readGatekeeperMarker,
  isApproverSession,
  isGatekeeperOff,
  GATEKEEPER_MARKER_KEY,
  type SessionSource,
  type RegisteredSession,
  type IstSessionSourceOptions,
} from './sessionSource.js'
export {
  resolveEscalationRecipient,
  createRecipientResolver,
  readManagerOf,
  recipientLabel,
  type Recipient,
  type RecipientDeps,
  type RecipientResolverOptions,
} from './recipient.js'
export {
  LedgerStore,
  defaultLedgerDir,
  newEpisodeId,
  episodeTime,
  utcDay,
  redactWithHash,
  redactedLine,
  redactEvent,
  readLedgerEvents,
  readSnapshot,
  foldLedger,
  REDACTED_PREFIX,
  LEDGER_RETENTION_DAYS,
  SNAP_RETENTION_DAYS,
  LEDGER_MAX_DAY_BYTES,
  SNAP_MAX_DAY_BYTES,
  LEDGER_MAX_PENDING,
  type LedgerEvent,
  type LedgerEventType,
  type LedgerOpen,
  type LedgerSeen,
  type LedgerSnap,
  type LedgerVerdict,
  type LedgerEscalate,
  type LedgerReply,
  type LedgerClose,
  type LedgerWindow,
  type LedgerSegment,
  type LedgerTool,
  type LedgerEffect,
  type LedgerEpisode,
  type LedgerStoreOptions,
  type RetentionReport,
  type ReadLedgerOptions,
} from './ledger.js'

// Auth guard: WS auth-failure escalation, token-expiry milestones, and the local
// JWT exp decode (claims only, no signature verification) used by `smon watch` preflight.
export {
  AuthGuard,
  assessToken,
  decodeJwtClaims,
  describeTokenTimes,
  formatEpoch,
  formatRemaining,
  dueExpiryMilestone,
  probeAuth,
  probeUrlFor,
  EXPIRY_MILESTONES,
  TOKEN_EXPIRY_WARN_MS,
  RELOGIN_HINT,
  DEFAULT_PROBE_AFTER_FAILURES,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_AUTH_POLL_MS,
  type AuthGuardOptions,
  type AuthGuardHooks,
  type TokenAssessment,
  type TokenClaims,
  type ProbeResult,
  type ExpiryMilestone,
} from './authGuard.js'
