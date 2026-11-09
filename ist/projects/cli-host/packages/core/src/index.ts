// ── Interface & base class ──────────────────────────────────────────────────
export type { ICliHost } from './ICliHost'
export { BaseCliHost } from './BaseCliHost'

// ── launch module ───────────────────────────────────────────────────────────
export type { CliFeature, CliProfile, BuildCommandOptions } from './launch'
export { escapeForShell, replacePlaceholders } from './launch'

// ── display module (also at '@ist/cli-host-core/display') ───────────────────
export type { DisplayConfig } from './display'
export { getDisplayConfig, tryGetDisplayConfig } from './display'

// ── registry (SSOT of supported CLIs — globalThis singleton) ─────────────────
export type { AdapterRegistryDiagnostics, CliHostRegistryDiagnostics } from './types'
export type { CoreCopyInfo } from './registry'
export {
  CliHostRegistry,
  CliHostRegistryImpl,
  createCliHostRegistryView,
  AdapterRegistry,
  getCliHost,
  tryGetCliHost,
  getAdapter,
  tryGetAdapter,
  resetForTests,
  attachCoreCopy,
  formatMissingAdapterError,
  formatMissingCliHostError,
  coreVersion,
  coreModulePath
} from './registry'
