/**
 * Diagnostics snapshot for the (globalThis-singleton) CLI host registry.
 *
 * Shape is identical to @ist/adapters-core ≤0.4.2 `AdapterRegistryDiagnostics`
 * (the store is shared), plus the ADDITIVE optional `corePackage` on instances.
 */
export interface AdapterRegistryDiagnostics {
  /** globalThis store shape protocol version (independent of core package version) */
  contractVersion: number
  /** true when the globalThis singleton store is in use */
  singletonActive: boolean
  /** listTypes() — every registered type */
  registeredTypes: string[]
  /** version of THIS registry-implementing core copy answering the call */
  coreVersion: string
  /** resolved module path of THIS registry-implementing core copy */
  coreModulePath: string
  /** the core copy that first created the store, or null if none attached */
  storeOwnerCore: { coreVersion: string; coreModulePath: string } | null
  /** every core (or facade) copy that has attached to the store */
  instances: Array<{
    coreVersion: string
    coreModulePath: string
    contractVersion: number
    /** package name of the attaching copy (absent for adapters-core ≤0.4.2) */
    corePackage?: string
  }>
  /** types registered by more than one distinct core copy */
  duplicatesDetected: Array<{
    type: string
    count: number
    registrants: Array<{ coreVersion: string; coreModulePath: string }>
  }>
}

/** Preferred name. Same type as {@link AdapterRegistryDiagnostics}. */
export type CliHostRegistryDiagnostics = AdapterRegistryDiagnostics
