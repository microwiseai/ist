/**
 * @ist/conpty-supervisor — public entry.
 *
 * OS-agnostic terminal-session engine powering the Windows ConPtyBackend. Core (Supervisor,
 * ScreenBuffer, protocol, pipe transport) is developed/tested on Linux via node-pty DI;
 * only the ConPTY prebuilt load and taskkill process-tree kill are OS-specific (injected).
 */

export { Supervisor, SessionNotFoundError, SessionExistsError } from './Supervisor.js'
export type { SupervisorOptions, CreateOptions, LogFormat } from './Supervisor.js'
export { ScreenBuffer } from './ScreenBuffer.js'
export { keyNameToBytes, UnknownKeyNameError } from './keys.js'
export type { KeyModes } from './keys.js'
export type { ScreenBufferOptions, RenderOptions } from './ScreenBuffer.js'
export { PipeServer } from './pipe-server.js'
export type { PipeServerOptions } from './pipe-server.js'
export { PipeClient } from './pipe-client.js'
export type { PipeClientOptions } from './pipe-client.js'
export {
  defaultPipePath,
  encodeMessage,
  LineDecoder,
  DEFAULT_PIPE_WINDOWS,
  DEFAULT_SOCK_POSIX,
  PROTOCOL_VERSION,
  PROTOCOL_FEATURES,
} from './protocol.js'
export type { Request, Response, SessionMeta, CaptureResultWire, CreateResult, HelloInfo, ProtocolFeature } from './protocol.js'
export {
  defaultKillStrategy,
  windowsKill,
  posixKill,
  type KillStrategy,
} from './kill.js'
export {
  loadNodePty,
  nodePtyOrigin,
  vendorNodePtyDir,
  NODE_PTY_VERSION,
} from './pty-types.js'
export type { IPty, IPtyModule, IPtyForkOptions, NodePtySource } from './pty-types.js'

// R4 survivability (win32 router + per-session hosts + persistence + watchdog). ADDITIVE — the
// in-process Supervisor path above is unchanged; these power the Windows survival topology.
export { Router, defaultHostPipeFor } from './Router.js'
export type { RouterOptions, HostClient, HostSpawnOpts, ShutdownScope, ShutdownResult } from './Router.js'
export { SessionRegistry, FileRegistryStore, defaultRegistryPath } from './SessionRegistry.js'
export type { RegistryEntry, RegistryStore } from './SessionRegistry.js'
export { Watchdog, defaultIsAlive } from './Watchdog.js'
export type { WatchdogOptions, RestartRecord, SpawnedTarget } from './Watchdog.js'
// W-A A3 lifecycle: exit codes, idle setting, single-instance lock.
export { EXIT_CODES, DEFAULT_IDLE_MIN, idleMsFromEnv, watchdogLockPath, acquireLock, releaseLock, listenExclusive, isListening, daemonSpawnEnv, DAEMON_ENV_STRIP } from './lifecycle.js'

// F1/F7: High-integrity control plane → current-user DACL + Medium label on the control pipe.
export { protectPipeIfElevated } from './pipeAcl.js'
export { findSessionForPid, readProcessTable, ancestorsOf, sessionForAncestry, parseProcessLines } from './processTree.js'
export type { FindSessionForPidOptions, ProcRow, ProcessTable, SessionPids } from './processTree.js'
