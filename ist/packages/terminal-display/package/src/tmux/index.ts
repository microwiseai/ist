/**
 * Tmux module exports
 */

export { setTmuxOption, tmuxSessionExists } from './executor'
export {
  getTmuxStatusLeft,
  getTmuxStatusRight,
  applyTmuxStatusBar,
  formatStatusIdentity,
  STATUS_RIGHT_LENGTH,
} from './status-bar'
export { getTmuxWindowName, setTmuxWindowName } from './window'

// ADDITIVE macOS/detach 'node'-tab fix — ported from tmux-title-poc (Mac-validated)
export {
  setTitles,
  getTitlesConfig,
  DEFAULT_TITLE_STRING,
  SESSION_FOCUSED_STRING,
  WINDOW_FOCUSED_STRING,
  PANE_FOCUSED_STRING,
  FULL_INFO_STRING,
} from './set-titles'
export type { SetTitlesOptions } from './set-titles'

export {
  setAllowPassthrough,
  sendTitleViaDCS,
  sendTitleViaOSC,
  getPassthroughConfig,
} from './passthrough'
export type { PassthroughOptions } from './passthrough'
