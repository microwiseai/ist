/**
 * @ist/loggable-core
 *
 * Core library for loggable session management.
 * Provides session lifecycle, registry, and processor functionality.
 */

// Main session class
export { LoggableSession } from './LoggableSession'

// Types
export type {
  Profile,
  SessionMetadata,
  LogFileInfo,
  ActiveSession,
  AppConfig,
  SessionListItem,
  CliType,
} from './types'
export { getCliSessionId } from './types'

// Registry interfaces and implementations
export type { ISessionRegistry } from './registry/ISessionRegistry'
export { FileSystemRegistry } from './registry/FileSystemRegistry'
export type { FileSystemRegistryOptions } from './registry/FileSystemRegistry'

// Profile frontmatter utilities
export {
  parseProfileFrontmatter,
  serializeProfileFrontmatter,
} from './registry/profileFrontmatter'

// Processor interfaces and implementations
export type { ILogProcessor } from './processors/ILogProcessor'
export { OptimizedCaptureProcessor } from './processors/OptimizedCaptureProcessor'
export { ProcessorFactory } from './processors/ProcessorFactory'
export type { ProcessorType } from './processors/ProcessorFactory'

// CLI preflight (the check start() runs: resolveLaunchPrefix()[0] → resolveExecutable() → command)
export { checkCliPreflight, resolveCliPreflightTarget, cliPreflightErrorMessage } from './cli-preflight'
export type { CliPreflightResult, CliPreflightSource, PreflightAdapterLike } from './cli-preflight'

// Adapter registry (re-exported from @ist/adapters-core)
export { AdapterRegistry } from './adapter-shim'
export type { IAICliAdapter, BuildCommandOptions } from './adapter-shim'

// Config utilities
export {
  loadConfig,
  saveConfig,
  validateInterval,
  getInterval,
  setInterval,
  resetConfig,
  getProcessorType,
  setProcessorType,
  showConfig,
} from './config'
export type { Config } from './config'

// Workspace config utilities
export {
  findWorkspaceConfig,
  loadWorkspaceConfig,
  createRegistryFromWorkspace,
  showWorkspaceConfig,
} from './workspace-config'
export type { WorkspaceConfig } from './workspace-config'

// Utility functions
export {
  getAppDir,
  getLogsDir,
  getSessionsDir,
  getConfigPath,
  initAppDir,
  loadMetadata,
  saveMetadata,
  loadActiveSession,
  saveActiveSession,
  removeActiveSession,
  tmuxSessionExists,
  createTimestamp,
  getISOTimestamp,
  formatDuration,
  getFileSize,
  generateSessionName,
  generateClaudeSessionId,
} from './utils'
