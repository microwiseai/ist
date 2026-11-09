/**
 * @ist/terminal-display
 *
 * Terminal display utilities for tmux, process title, and terminal tabs.
 * Single Source of Truth for all terminal display settings.
 *
 * @example
 * ```typescript
 * import {
 *   applySessionDisplay,
 *   setProcessTitle,
 *   getTmuxStatusLeft
 * } from '@ist/terminal-display'
 *
 * // Recommended: Use unified function
 * await applySessionDisplay({
 *   sessionName: 'my-project',
 *   cliType: 'claude',
 *   tmuxSession: 'ist--my-project'
 * })
 *
 * // Or use individual functions
 * setProcessTitle('my-project', 'claude')
 * const statusLeft = getTmuxStatusLeft('my-project', 'claude')
 * ```
 *
 * @packageDocumentation
 */

// Types
export {
  DisplayConfig,
  SessionDisplayOptions,
  DisplayApplyResult,
  TmuxCommandOptions,
  StatusBarIdentity,
} from './types'

// Config
export {
  DEFAULT_CONFIG,
  DEFAULT_DISPLAY_CONFIGS,
  getDisplayConfig,
  getFallbackConfig,
  setAdapterRegistry,
  getAdapterRegistry,
} from './config'

// Process
export {
  setProcessTitle,
  getProcessTitle,
  setTerminalTabTitle,
  setTerminalTitle,
  setTerminalIconName,
  resetTerminalTabTitle,
} from './process'

// Tmux
export {
  setTmuxOption,
  tmuxSessionExists,
  getTmuxStatusLeft,
  getTmuxStatusRight,
  applyTmuxStatusBar,
  formatStatusIdentity,
  STATUS_RIGHT_LENGTH,
  getTmuxWindowName,
  setTmuxWindowName,
  // ADDITIVE macOS/detach 'node'-tab fix (ported from tmux-title-poc, Mac-validated)
  setTitles,
  getTitlesConfig,
  DEFAULT_TITLE_STRING,
  SESSION_FOCUSED_STRING,
  WINDOW_FOCUSED_STRING,
  PANE_FOCUSED_STRING,
  FULL_INFO_STRING,
  setAllowPassthrough,
  sendTitleViaDCS,
  sendTitleViaOSC,
  getPassthroughConfig,
} from './tmux'
export type { SetTitlesOptions, PassthroughOptions } from './tmux'

// Session (unified functions)
export {
  applySessionDisplay,
  applyAttachDisplay,
} from './session'
