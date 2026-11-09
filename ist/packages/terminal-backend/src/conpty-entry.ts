/**
 * @ist/terminal-backend/conpty — ConPTY-aware surface.
 * 0.4: ConPtyBackend (unchanged). v1: ConPtyCore (+ wire types for test transports) and the win32
 * executable resolver.
 */
export * from './conpty/ConPtyBackend.js'
export {
  ConPtyCore,
  CONPTY_CORE_KEYS,
  type ConPtyCoreOptions,
  type ConPtyWire,
  type HelloWire,
  type CaptureWire,
  type MetaWire,
  type CreateWire,
  type SupervisorShutdownScope,
  type ShutdownSupervisorOptions,
  type ShutdownSupervisorResult,
} from './v1/conpty/ConPtyCore.js'
export { resolveWin32Argv, type ResolvedLaunch, type Win32ResolveDeps } from './v1/conpty/resolveCommand.js'
