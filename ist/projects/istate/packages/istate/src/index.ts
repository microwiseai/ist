/**
 * @ist/istate
 * Scoped JSON state store (session / namespace / global) with sidecar
 * metadata and garbage collection. Host-neutral lower-layer primitive.
 */

// State operations
export {
  getCurrentSessionId,
  detectCurrentSessionId,
  getCurrentNamespace,
  /** @deprecated Use getCurrentNamespace. */
  getCurrentProfile,
  getState,
  getStateWithFallback,
  lookupState,
  lookupStateWithFallback,
  type StateLookup,
  setState,
  deleteState,
  listState,
  listStateWithValues,
  clearState,
} from './state';

// State merging
export { getMergedState } from './merge';

// Namespace state (namespaces/<name>.json; legacy profiles/<name>.json read fallback)
export {
  loadNamespaceState,
  hasNamespaceState,
  listNamespacesWithState,
  migrateNamespace,
  type NamespaceState,
  // Deprecated profile-named aliases (identical behaviour)
  loadProfileState,
  hasProfileState,
  listProfilesWithState,
  type ProfileState,
} from './namespace-state';

// Sidecar metadata + garbage collection (design §5/§6)
export {
  parseDuration,
  nowDate,
  nowIso,
  loadMeta,
  saveMeta,
  stampSetMeta,
  deleteMetaKey,
  reconcile,
  isExpired,
  summarize,
  runGc,
  archiveEntries,
  archiveLabel,
  migratePlan,
  valuePathFor,
  metaPathFor,
  metaPathFromValue,
  ARCHIVE_RETENTION_DAYS,
  DURABLE_CONTRACT_KEYS,
  type MetaEntry,
  type MetaStore,
  type GcOptions,
  type GcReport,
  type GcAction,
  type SetMetaInput,
  type MigratePlanItem,
} from './meta';

// Whole-session-scope operations (drop / rename)
export {
  dropSession,
  renameSession,
  inspectSession,
  validateSessionId,
  type SessionScopeInfo,
  type DropSessionOptions,
  type DropSessionResult,
  type RenameSessionOptions,
  type RenameSessionResult,
} from './session-scope';

// State path helpers (istate is the SSOT for ~/.ist/state/* paths)
export {
  IST_BASE,
  getStateDir,
  getGlobalStatePath,
  getNamespaceStatePath,
  getLegacyNamespaceStatePath,
  resolveNamespaceStatePath,
  getNamespacesDir,
  getLegacyNamespacesDir,
  /** @deprecated Effective path; use getNamespaceStatePath / resolveNamespaceStatePath. */
  getProfileStatePath,
  getSessionStatePath,
} from './paths';

// Core types
export type { StateScope, StateScopeInput, Result, ResultOk, ResultErr } from './types';
export { normalizeScope } from './types';

// Atomic file helpers
export {
  atomicWriteFile,
  atomicWriteJson,
  atomicCopyIfAbsent,
  readJsonObject,
  readJsonObjectStrict,
  type StrictJsonRead,
} from './atomic';

// CLI command handlers
export { handleState, DEFAULT_PROGRAM_NAME, GET_EXIT, type StateCommandOptions } from './commands';
