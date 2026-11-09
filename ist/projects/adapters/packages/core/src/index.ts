// ── Everything from @ist/cli-host-core (launch + display + CliHostRegistry) ──
// Local exports below with the same name (AdapterRegistry, getAdapter,
// tryGetAdapter, resetForTests) take precedence over this star re-export.
export * from '@ist/cli-host-core'

// ── Types (launch/display re-exported from cli-host-core; legacy kept here) ──
export type {
  DisplayConfig,
  CliFeature,
  CliProfile,
  BuildCommandOptions,
  StatusPattern,
  StatusDetail,
  IStatusPatternProvider,
  IExtendedPatternProvider,
  StartupPromptHandler,
  StartupResponse,
  PermissionRequest,
  ApprovalKey,
  ApprovalKeyMap,
  AdapterRegistryDiagnostics
} from './types'

// ── Legacy base classes (ICliHost/BaseCliHost + detection/response members) ──
export { IAICliAdapter, BaseAdapter } from './BaseAdapter'

// ── Registry facade (typed view over the shared cli-host store) ─────────────
export {
  AdapterRegistry,
  getAdapter,
  tryGetAdapter,
  getLegacyAdapter,
  tryGetLegacyAdapter,
  isLegacyAdapter,
  resetForTests,
  formatMissingAdapterError,
  coreVersion,
  coreModulePath,
  adaptersCoreVersion,
  adaptersCoreModulePath
} from './registry'

// ── F-1 legacy compatibility bridge (family-A IStatusPatternProvider shim) ──
export {
  toLegacyCompatProvider,
  mapStatusDetailToLegacy
} from './legacyCompat'
export type {
  LegacyCompatProvider,
  LegacyActivityDetail
} from './legacyCompat'
