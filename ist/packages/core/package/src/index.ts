/**
 * @ist/core
 *
 * Core interfaces and registry for AI CLI adapters.
 * Enables DIP (Dependency Inversion Principle) for supporting multiple AI CLIs.
 *
 * @example
 * ```typescript
 * import {
 *   IAICliAdapter,
 *   IStatusPatternProvider,
 *   AdapterRegistry,
 *   DisplayConfig
 * } from '@ist/core'
 *
 * // Implement adapter for new CLI
 * class MyCliAdapter implements IAICliAdapter {
 *   readonly type = 'my-cli'
 *   // ...
 * }
 *
 * // Register and use
 * AdapterRegistry.register(new MyCliAdapter())
 * const adapter = AdapterRegistry.get('my-cli')
 * ```
 */

// Interfaces
export { IAICliAdapter } from './interfaces/IAICliAdapter'
export { IStatusPatternProvider } from './interfaces/IStatusPatternProvider'
export { IStatusDetector, StatusChangeEvent, StatusChangeListener } from './interfaces/IStatusDetector'

// Types
export {
  DisplayConfig,
  Profile,
  BuildCommandOptions,
  CliFeature,
  PrimaryStatus,
  ActivityDetail,
  WaitingDetail,
  IdleDetail,
  StatusDetail,
  HealthState,
  DetectionReason,
  CliStatus,
  StatusPattern
} from './types/DisplayConfig'

// Registry
export { AdapterRegistry } from './registry/AdapterRegistry'

// Display Utilities - Re-exported from @ist/terminal-display
export {
  // Config
  DEFAULT_DISPLAY_CONFIGS,
  getDisplayConfig,
  getFallbackConfig,
  setAdapterRegistry,
  getAdapterRegistry,

  // Process
  setProcessTitle,
  getProcessTitle,
  setTerminalTabTitle,
  setTerminalTitle,
  setTerminalIconName,

  // Tmux
  execTmux,
  setTmuxOption,
  tmuxSessionExists,
  getTmuxStatusLeft,
  getTmuxStatusRight,
  applyTmuxStatusBar,
  getTmuxWindowName,
  setTmuxWindowName,

  // Session
  applySessionDisplay,
  applyAttachDisplay,

  // Types from terminal-display
  SessionDisplayOptions,
  DisplayApplyResult,
  TmuxCommandOptions,
} from './display'
