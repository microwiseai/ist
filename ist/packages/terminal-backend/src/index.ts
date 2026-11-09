/**
 * @ist/terminal-backend — public entry point.
 *
 * M0: interface + TmuxBackend (byte-identical tmux) + ConPtyBackend stub + pickBackend.
 * No production consumer depends on this yet — introducing it is a no-op for all runtimes.
 */

export type {
  ITerminalBackend,
  TerminalFeature,
  SessionTarget,
  CaptureOptions,
  CaptureResult,
  SessionInfo,
  CreateSessionOptions,
  RenameSessionOptions,
  AttachInteractiveOptions,
  SendKeysOptions,
  SendTextOptions,
  WatchHandle,
  WatchOptions,
  SessionDetails,
  OutputLogFormat,
  OutputLogOptions,
  ListSessionsOptions,
  PaneInfo,
  PaneQueryOptions,
} from './interface.js'
export {
  TerminalFeatureUnsupportedError,
  NotImplementedError,
  TerminalCommandError,
  TerminalSessionNotFoundError,
  TerminalTimeoutError,
  TerminalInvalidOptionError,
} from './interface.js'
export { requireFeatures } from './options.js'

export { TmuxBackend, type TmuxBackendOptions } from './tmux/TmuxBackend.js'
export { ConPtyBackend, isDaemonUnreachable, type ConPtyBackendOptions } from './conpty/ConPtyBackend.js'
export { pickBackend, type PickBackendOptions } from './pickBackend.js'
export { stripAnsi } from './ansi.js'
export { defaultExecutor, type CommandExecutor, type ExecResult, type ExecOptions } from './exec.js'
export { dqUnescape, shellWords, ShellSyntaxError } from './tmux/shellWords.js'
