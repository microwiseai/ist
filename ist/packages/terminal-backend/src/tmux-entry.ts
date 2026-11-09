/**
 * @ist/terminal-backend/tmux — tmux-aware surface (importing it marks the caller as tmux-aware).
 * 0.4: TmuxBackend (unchanged). v1: TmuxCore + createTmuxExtensions (interface-v1 §2).
 */
export * from './tmux/TmuxBackend.js'
export { TmuxCore, TMUX_CORE_KEYS, BUILTIN_COLD_START_DENY, shQuote, type TmuxCoreOptions } from './v1/tmux/TmuxCore.js'
export {
  createTmuxExtensions,
  TMUX_EXTENSION_FEATURES,
  type TmuxExtensions,
  type TmuxExtensionsOptions,
  type TmuxExtensionFeature,
  type PaneInfo,
  type ListPanesOptions,
} from './v1/tmux/extensions.js'
