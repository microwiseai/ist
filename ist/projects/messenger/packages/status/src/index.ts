/**
 * @ist/messenger-status
 *
 * Session status detection for messenger system.
 * Detects: waiting (permission/question), ready, submitted states.
 *
 * REFACTORED v0.3.0: Now uses @ist/detector-client (detection server)
 * instead of direct tmux capture.
 */

export { isSessionWaiting, SERVER_OVERRIDDEN, SESSION_ENDED, STARTUP_DIALOG_HINT } from './waiting'
export type { WaitingCheckOptions } from './waiting'
export { checkSessionLiveness, LIVENESS_TMUX_TIMEOUT_MS } from './liveness'
export type { SessionLiveness } from './liveness'
export { detectDialog, detectDialogScreen, detectBusy, capturePaneText, capturePaneRaw, stripDim, stripAnsi } from './screen'
export type { DialogDetection, BusyDetection, ScreenCheckOptions } from './screen'
export { logDimDisagree, dimDisagreeLogDir } from './eventlog'
export type { DimDisagreeRecord, VerdictSummary } from './eventlog'
export { parseDialog } from './dialog'
export type { DialogInfo, DialogKind } from './dialog'
export { parseMenu, isEndingStartupMenu } from './menu'
export type { Menu, MenuOption } from './menu'
export { dialogFingerprint } from './fingerprint'

export {
  isClaudeReady,
  waitForClaudeReady,
  isPromptSubmitted,
  resetDetector,
  clearDetectors,
} from './detector'

export * from './types'

// Re-export detector-client types for convenience
export type { SessionStatus } from '@ist/detector-client'
export { isDaemonUnreachable } from './backend'
