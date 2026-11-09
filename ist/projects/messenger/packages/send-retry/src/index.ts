/**
 * @ist/send-retry
 *
 * Tmux message send with retry and delivery verification.
 * Ensures messages are successfully delivered to tmux sessions.
 */

// Core send functionality
export {
  sendWithRetry,
  sendText,
  sendEnterWithVerify,
  ECHO_MS,
  OBSERVE_MS,
  RE_ENTER_AFTER_MS,
  YOUNG_SESSION_MS,
  YOUNG_READY_WAIT_MS,
  YOUNG_READY_STABLE_MS,
  type SendOptions,
  type SendResult,
  type DeliveryOutcome,
  type DeliveryMethod,
  type DeliveryReason
} from './send-retry.js'

// Opt-in response-end wait (M7)
export {
  waitForResponse,
  RESPONSE_POLL_MS,
  RESPONSE_STABLE_IDLE_POLLS,
  type ResponseWaitOptions,
  type ResponseResult,
  type ResponseEnd
} from './response.js'

// Enter-only-if-the-box-holds-exactly-our-message
export {
  submitIfBox,
  type SubmitOptions,
  type SubmitResult,
  type SubmitOutcome,
  type SubmitBoxState
} from './submit.js'

// Input-box observer (delivery outcome classification)
export {
  makeProbes,
  detectCli,
  inputBox,
  claudeBox,
  codexBox,
  boxHasMessage,
  boxEchoed,
  classify,
  baselineCount,
  stripStyled,
  detectDialog,
  detectBusy,
  turnDoneCount,
  queueShown,
  dialogOpen,
  OPTION_POINTER,
  SPINNER_SCAN_LINES,
  queuedHasMessage,
  matchBox,
  boxContent,
  type BoxMatch,
  type TargetCli,
  type BoxState,
  type Probes,
  type Box
} from './observer.js'
export { resolveCli } from './cli.js'

// Verification utilities
export {
  verifyDelivery,
  hasMessagePattern,
  type VerifyResult
} from './verify.js'

// Wait utilities
export {
  waitForIdle,
  waitForPattern,
  waitForPrompt,
  type WaitOptions,
  type WaitResult
} from './wait.js'

// Low-level tmux operations (re-export for convenience)
export {
  hasSession,
  checkSession,
  sessionCheckError,
  type SessionCheck,
  capturePane,
  pasteText,
  pasteTextBracketed,
  paneInfo,
  type PaneInfo,
  sendEnter,
  sendEscape,
  annotateTmuxError,
  TMUX_STDERR_MESSAGE_MAX,
  sleep,
  TMUX_CALL_TIMEOUT_MS,
  UnsafeTmuxArgError,
  isSafeSessionName,
  assertSafeSessionName
} from './tmux.js'
