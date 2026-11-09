/**
 * @ist/conpty-attach — PoC console-attach bridge for Windows ConPTY supervisor sessions.
 *
 * Promotion target: ConPtyBackend.attachInteractive() (daemon mode) constructs a
 * ConsoleAttachBridge with its existing PipeClient — zero consumer change. See
 * PLAN-conpty-attach-poc.md §7.
 */

export { ConsoleAttachBridge } from './ConsoleAttachBridge.js'
export type { ConsoleAttachBridgeOptions } from './ConsoleAttachBridge.js'
export { WindowsConsole } from './WindowsConsole.js'
export type { WindowsConsoleOptions } from './WindowsConsole.js'
export { attach } from './attach.js'
export type { AttachOptions } from './attach.js'
export { SESSION_EXITED } from './types.js'
export { DETACH_CTRL_RBRACKET, VT_CLEAR_HOME, containsDetach } from './keys.js'
export type {
  AttachClient,
  ConsoleController,
  ExitReason,
  InputSource,
  OutputSink,
} from './types.js'
