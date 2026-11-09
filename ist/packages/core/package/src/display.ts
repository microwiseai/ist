/**
 * Display Utilities - Re-exported from @ist/terminal-display
 *
 * This module maintains backward compatibility by re-exporting
 * all display functions from @ist/terminal-display.
 *
 * @deprecated Import directly from '@ist/terminal-display' for new code
 */

// Re-export everything from @ist/terminal-display
export {
  // Types
  DisplayConfig,
  SessionDisplayOptions,
  DisplayApplyResult,
  TmuxCommandOptions,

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
} from '@ist/terminal-display'

// NOTE: Auto-injection of AdapterRegistry removed.
// The registry in @ist/core was always empty at runtime (no adapters registered into it).
// Real adapters register into @ist/adapters-core's registry instead.
// Consumers that need adapter registry should use @ist/adapters-core directly.
