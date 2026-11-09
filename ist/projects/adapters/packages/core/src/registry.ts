/**
 * @ist/adapters-core registry — compatibility FACADE over `@ist/cli-host-core`.
 *
 * Since 0.4.3 the registry implementation (globalThis store
 * `Symbol.for('@ist/adapters-core:registry')`, contract v1) is owned by
 * `@ist/cli-host-core`. This module only hands out a VIEW typed as
 * `IAICliAdapter`; every view — here, in cli-host-core, and in any older
 * adapters-core copy — reads and writes the same store.
 *
 * Registration order (design 10 §5.2, option (a)):
 *  - `@ist/cli-host-<cli>` self-registers with `registerDefault()` → never
 *    overwrites.
 *  - `@ist/adapters-<cli>` registers its legacy superset with `register()` →
 *    replaces a default.
 * ⇒ whatever the import order, the legacy superset wins while an
 *   adapters-<cli> package is loaded. Use {@link getLegacyAdapter} /
 *   {@link isLegacyAdapter} when you NEED the legacy members: they fail loudly
 *   (instead of `undefined is not a function`) when only a plain host is
 *   registered.
 */
import {
  createCliHostRegistryView,
  attachCoreCopy,
  resetForTests as resetCliHostStoreForTests,
  formatMissingAdapterError,
  coreVersion,
  coreModulePath
} from '@ist/cli-host-core'
import type { ICliHost } from '@ist/cli-host-core'
import type { IAICliAdapter } from './BaseAdapter'

export { formatMissingAdapterError, coreVersion, coreModulePath }

const ADAPTERS_CORE_PACKAGE = '@ist/adapters-core'

function resolveAdaptersCoreVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require('../package.json')
    return (pkg && pkg.version) || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** Version of THIS @ist/adapters-core copy (the facade, not the registry impl). */
export const adaptersCoreVersion: string = resolveAdaptersCoreVersion()

/** Module path of THIS @ist/adapters-core copy. */
export const adaptersCoreModulePath: string = __dirname

function attachThisFacade(): void {
  attachCoreCopy({
    corePackage: ADAPTERS_CORE_PACKAGE,
    coreVersion: adaptersCoreVersion,
    coreModulePath: adaptersCoreModulePath
  })
}

/**
 * Global adapter registry (typed view over the shared cli-host store).
 * Same API as ≤0.4.2 plus `registerDefault()` (inherited from cli-host-core).
 */
export const AdapterRegistry = createCliHostRegistryView<IAICliAdapter>()

/**
 * Test-only: reset the ENTIRE shared store, then re-attach the cli-host-core
 * copy and THIS facade copy.
 */
export function resetForTests(): void {
  resetCliHostStoreForTests()
  attachThisFacade()
}

/** Convenience function to get an adapter */
export function getAdapter(type: string): IAICliAdapter {
  return AdapterRegistry.get(type)
}

/** Convenience function to try getting an adapter */
export function tryGetAdapter(type: string): IAICliAdapter | undefined {
  return AdapterRegistry.tryGet(type)
}

/**
 * Runtime guard: does this registered host carry the legacy members?
 * (true for anything registered by an `@ist/adapters-<cli>` package)
 */
export function isLegacyAdapter(host: ICliHost | undefined): host is IAICliAdapter {
  return !!host && typeof (host as Partial<IAICliAdapter>).getStatusPatternProvider === 'function'
}

/**
 * Get an adapter that is GUARANTEED to carry the legacy detection/response
 * members. Throws a precise error if the type is missing, or if only a plain
 * `@ist/cli-host-<cli>` host is registered (i.e. `@ist/adapters-<cli>` was not
 * imported).
 */
export function getLegacyAdapter(type: string): IAICliAdapter {
  const host = AdapterRegistry.get(type)
  if (!isLegacyAdapter(host)) {
    throw new Error(
      `Adapter '${type}' is registered as a plain CLI host (launch/display only) ` +
        `without legacy detection/response members. Import '@ist/adapters-${type}' ` +
        `(compat wrapper) or migrate to the detection/response packages.`
    )
  }
  return host
}

/** Non-throwing variant of {@link getLegacyAdapter}. */
export function tryGetLegacyAdapter(type: string): IAICliAdapter | undefined {
  const host = AdapterRegistry.tryGet(type)
  return isLegacyAdapter(host) ? host : undefined
}

// Attach this facade copy to the shared store's instance ledger (once per copy).
attachThisFacade()
