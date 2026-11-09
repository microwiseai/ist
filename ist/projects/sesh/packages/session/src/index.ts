/**
 * @ist/sesh-session
 * Session CRUD and loggable integration for @ist/sesh ecosystem
 */

// Session CRUD operations
export {
  sessionExists,
  getSession,
  saveSession,
  listSessions,
  deleteSession,
  createSession,
  archiveSession,
  setSessionField,
  renameSession,
  getActiveSessionPath,
  type CreateSessionOptions,
  type DeleteSessionOptions,
  type DeleteSessionResult,
  type RenameSessionResult,
} from './session';

// loggable integration (via @ist/loggable library)
export {
  startSession,
  isTmuxSessionRunning,
  getRunningSessionNames,
  isNoDaemonError,
  passthrough,
  attachSession,
  stopSession,
  type StartSessionOptions,
} from './logsession';

// Mechanism-A env-injection hygiene (thin self-foot/intent filter; NOT a security boundary)
export {
  parseEnvPairs,
  filterEnvVars,
  evaluateEnvVar,
  RESERVED_PREFIXES,
  RESERVED_EXACT,
  RESERVED_SUFFIXES,
  type EnvVerdict,
  type EnvDecision,
  type EnvDenyReason,
} from './env-hygiene';

// CLI command handlers
export {
  handleCreate,
  handleStart,
  handleList,
  handleShow,
  handleSet,
  handleDelete,
  handleDeletePattern,
  handleArchive,
  handlePassthrough,
  handleRename,
  resolveRunningOnly,
  installEpipeGuard,
  handlePrune,
  handlePruneRestore,
  type ListOptions,
  type PruneOptions,
  type PruneDeps,
} from './commands';

// Archive-first prune of long-idle sessions
export {
  defaultLayout as defaultPruneLayout,
  planPrune,
  executePrune,
  restorePrune,
  listBatches as listPruneBatches,
  isManager,
  isManagerSession,
  readProfileSources,
  effectiveProfile,
  PROFILE_SOURCES,
  type ProfileSources,
  parseAge,
  MANAGER_PROFILE,
  MANAGER_RULE,
  type PruneLayout,
  type PrunePlan,
  type SessionRecord,
  type ProtectReason,
} from './prune';

// Pre-launch CLI availability (adapter-resolved executable) + parent AI-CLI env marker hygiene
export {
  resolveAdapterExecutable,
  isExecutableAvailable,
  type LaunchResolvableAdapter,
  type ExecutableProbeDeps,
} from './cli-availability';
export { PARENT_CLI_SESSION_MARKERS, stripParentCliMarkers } from './parent-cli-env';
