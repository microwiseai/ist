/**
 * sbot Library Exports
 *
 * smon 등 외부 패키지에서 사용할 수 있는 API
 */

// Strategies
export {
  ApprovalStrategy,
  ApprovalContext,
  ApprovalResult,
  Decision,
  PermissionRequest,
} from './strategies/index.js';

// Rich structured decision (WS4 Track2 — additive). Consumed by @ist/smon-approval
// (Track3), which bridges it onto @ist/smon-responder's StructuredResponse.
export type { StructuredDecision } from './strategies/index.js';

// Tier B (Bot Judgment) strategy. Deterministic auto-approval has been
// promoted out of the strategy list into the Tier D gate (@ist/smon-approval).
export { SessionStrategy } from './strategies/session.js';

// Approver folder + one-time trust check (2.6.5). smon-cli / doctor scripts call
// approverWorkspaceTrusted() to tell users to run `sbot approver-setup` once.
// Read-only: sbot never writes Claude's state file.
export {
  approverWorkspace,
  approverWorkspaceTrusted,
  approverBlocker,
  approverBlockedReason,
} from './approverScreen.js';

// Safety evaluation (consumed by the Tier D gate in @ist/smon-approval)
export {
  evaluateSafety,
  SafetyResult,
  isDangerous,
  isSafe,
  // Built-in rule sets (WS1 — additive introspection). The RegExp arrays are
  // re-exported for direct pattern access; getBuiltinRules() returns their
  // `.source` strings for consumers that only need the raw rule text.
  getBuiltinRules,
  DANGEROUS_PATTERNS,
  SAFE_PATTERNS,
  SAFE_PATH_PATTERNS,
} from './safety.js';
// D9 sensitive-path operand check (SAFE / allow rules must not open credentials)
export { findSensitivePath, sensitivePathReason } from './sensitivePath.js';
// D10 structured bash denylist + legacy text label for unparseable commands
export { findDangerousCommand, DESTRUCTIVE_TEXT_PATTERNS, isUndeterminable, UNDETERMINABLE } from './bashDanger.js';
export { legacyDangerText } from './safety.js';
export { parseShell, effectiveWords, programOf, type SimpleCommand, type ShellParse } from './shellWords.js';

// Pattern detection
export {
  detectPermissionRequest,
  extractBashCommand,
  isWaitingForInput,
  parseClaudePromptOptions,
  classifyOptionLabel,
} from './patterns.js';

// Pattern provider wiring (de-Claude provider dispatch, milestone 1).
// setPatternProvider = default provider; registerPatternProvider = per-cliType
// dispatch; getPatternProviderFor = resolver used by detection functions.
export {
  setPatternProvider,
  getPatternProvider,
  registerPatternProvider,
  getPatternProviderFor,
  clearPatternProviders,
} from './patterns.js';

// Legacy status-pattern provider interface (family A, @ist/core). Consumers
// bridge adapter providers into this shape via toLegacyCompatProvider().
export type { IStatusPatternProvider } from '@ist/core';

// Prompt option-structure types (P1 — Claude multi-option prompts)
export type {
  PromptKind,
  PromptOption,
  PromptStructure,
  OptionSemantics,
} from './patterns.js';

// Pending-Bash-command scanner (header/body, truncation-aware)
export {
  extractBashHeader,
  findClosingParen,
  type BashHeaderResult,
  type BashTargetSource,
} from './bashHeader.js';

// Permission-dialog title (authoritative request type)
export { detectDialogTitle, type DialogTitle, type DialogKind } from './dialogTitle.js';

// Tmux utilities
export {
  isTmuxAvailable,
  sessionExists,
  listSessions,
  capturePane,
  captureVisiblePane,
  sendKeys,
  sendKey,
  sendApproval,
  sendRejection,
  sendEscape,
  toTmuxSessionName,
} from './tmux.js';

// Notifier
export {
  Notifier,
  EscalationMessage,
  formatEscalationMessage,
  createEscalationMessage,
  sendNotification,
  isImessengerAvailable,
  ESCALATION_LINE_MAX,
  escalationNeedsDetail,
} from './notifier.js';
export { writeDetailFile, pruneDetailFiles, DEFAULT_ESCALATION_DIR } from './escalationFile.js';
export {
  MessageDeliverer,
  defaultDeliverer,
  runImessengerSend,
  probeImessengerVersion,
  parseVersion,
  parseCliVersion,
  versionAtLeast,
  MIN_RETRY_VERSION,
  EXIT_DELIVERED,
  EXIT_REJECTED_WAITING,
  EXIT_BUSY,
  RETRYABLE_EXIT_CODES,
  DEFAULT_BACKOFF_MS,
  type DeliveryOutcome,
  type DelivererOptions,
  type SendAttempt,
} from './deliver.js';

// Judge (bot) input/output schema — passbook design v2 §3A/§3B.3 (P3).
// CLI-neutral: whole prompt window in, typed input / cancel+reply / escalate out.
export * from './judge/index.js';
