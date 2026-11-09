import type { ICliHost } from './ICliHost'
import type { DisplayConfig } from './display/types'
import type { AdapterRegistryDiagnostics } from './types'

/**
 * Central registry for CLI hosts — globalThis singleton.
 *
 * SSOT of "supported CLIs": `listTypes()` is the list of CLIs this product can
 * launch. Each `@ist/cli-host-<cli>` package registers itself on import.
 *
 * ## Shared store with @ist/adapters-core
 * The store lives on `globalThis[Symbol.for('@ist/adapters-core:registry')]` —
 * the SAME key (and store shape, CONTRACT_VERSION 1) used by @ist/adapters-core
 * ≤0.4.2. The key keeps its legacy name on purpose: every copy of adapters-core
 * and cli-host-core, of any version, shares ONE store (design 10 §2.3, §3).
 *
 * ## Two registration tiers (design 10 §5.2 option (a))
 *  - `register(host)`         — EXPLICIT. Last-writer-wins (legacy semantics).
 *  - `registerDefault(host)`  — DEFAULT. Only registers when the type is absent;
 *                               never overwrites anything.
 * `@ist/cli-host-<cli>` MUST self-register with `registerDefault`. The
 * `@ist/adapters-<cli>` compatibility wrappers register their legacy superset
 * with `register`. Result: whatever the import order, the legacy superset wins,
 * so legacy consumers (smon) keep seeing detection/response members.
 */

/** globalThis key — VERSION-LESS and legacy-named on purpose (shared with adapters-core). */
const STORE_SYMBOL = Symbol.for('@ist/adapters-core:registry')

/** Store shape protocol version (bumped only when the store shape itself changes). */
const CONTRACT_VERSION = 1

/** Package name of this copy (recorded on the instance ledger). */
const CORE_PACKAGE = '@ist/cli-host-core'

/** Provenance of a single core copy that registered a given type. */
interface Registrant {
  coreVersion: string
  coreModulePath: string
}

/** Value stored per type (shape shared with adapters-core ≤0.4.2). */
interface StoredEntry {
  adapter: ICliHost
  coreVersion: string
  coreModulePath: string
  /** Distinct core copies that have registered this type (for duplicate diagnostics). */
  registrants: Registrant[]
  /** ADDITIVE: 'default' when placed by registerDefault(). Legacy copies ignore/drop it. */
  tier?: 'default'
}

/** A core (or facade) copy that has attached to the store. */
interface InstanceRecord {
  coreVersion: string
  coreModulePath: string
  contractVersion: number
  attachedAt: string
  /** ADDITIVE: package name of the attaching copy */
  corePackage?: string
}

/** The shared store held on globalThis. */
interface RegistryStore {
  contractVersion: number
  adapters: Map<string, StoredEntry>
  instances: InstanceRecord[]
}

/**
 * Version of THIS core copy, read relative to the emitted module (dist) —
 * stable in both dist and source (both sit one directory below package.json).
 */
function resolveCoreVersion(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require('../package.json')
    return (pkg && pkg.version) || '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** Version of THIS core copy. */
export const coreVersion: string = resolveCoreVersion()

/** Resolved module path of THIS core copy. */
export const coreModulePath: string = __dirname

function sameRegistrant(a: Registrant, b: Registrant): boolean {
  return a.coreVersion === b.coreVersion && a.coreModulePath === b.coreModulePath
}

/**
 * Get (or lazily create/upgrade) the shared store.
 *  - No store yet: create it with our contractVersion.
 *  - Existing store with lower contractVersion: in-place UPGRADE only.
 *  - Existing store with >= contractVersion: attach as-is (never reset/downgrade).
 */
function getStore(): RegistryStore {
  const g = globalThis as unknown as Record<symbol, RegistryStore | undefined>
  let store = g[STORE_SYMBOL]

  if (!store || !(store.adapters instanceof Map) || !Array.isArray(store.instances)) {
    store = {
      contractVersion: CONTRACT_VERSION,
      adapters: new Map<string, StoredEntry>(),
      instances: []
    }
    g[STORE_SYMBOL] = store
  } else if (CONTRACT_VERSION > store.contractVersion) {
    store.contractVersion = CONTRACT_VERSION
  }

  return store
}

/** Identity of a copy attaching to the store's instance ledger. */
export interface CoreCopyInfo {
  corePackage: string
  coreVersion: string
  coreModulePath: string
}

/**
 * Append a copy to the store's instance ledger. Called once on module load for
 * THIS cli-host-core copy; facades (e.g. @ist/adapters-core) call it with their
 * own identity so diagnostics show every package attached to the store.
 */
export function attachCoreCopy(
  info: CoreCopyInfo = { corePackage: CORE_PACKAGE, coreVersion, coreModulePath }
): void {
  getStore().instances.push({
    coreVersion: info.coreVersion,
    coreModulePath: info.coreModulePath,
    contractVersion: CONTRACT_VERSION,
    attachedAt: new Date().toISOString(),
    corePackage: info.corePackage
  })
}

/**
 * Build the rich "not found" message. Phrasing is kept compatible with
 * adapters-core ≤0.4.2 (consumers match on "Adapter '<type>' not found").
 */
export function formatMissingAdapterError(
  type: string,
  diag: AdapterRegistryDiagnostics
): string {
  const available = diag.registeredTypes.length ? diag.registeredTypes.join(', ') : 'none'
  const duplicates = diag.duplicatesDetected.length
    ? diag.duplicatesDetected.map((d) => `${d.type}×${d.count}`).join(', ')
    : 'none'
  return (
    `Adapter '${type}' not found. Available: ${available}. ` +
    `Did you import the adapter package? (e.g., import '@ist/cli-host-${type}' ` +
    `or legacy '@ist/adapters-${type}') ` +
    `Verify the package is installed and registered against THIS core copy. ` +
    `[registry] core=${diag.coreVersion} @ ${diag.coreModulePath}; ` +
    `singletonActive=${diag.singletonActive}; contractVersion=${diag.contractVersion}; ` +
    `duplicatesDetected=${duplicates}.`
  )
}

/** Preferred name. Same function as {@link formatMissingAdapterError}. */
export const formatMissingCliHostError = formatMissingAdapterError

/**
 * Registry implementation. Every instance is a stateless VIEW over the shared
 * globalThis store; `T` only narrows the static type a facade hands out
 * (e.g. adapters-core types its view as `IAICliAdapter`).
 */
export class CliHostRegistryImpl<T extends ICliHost = ICliHost> {
  /**
   * EXPLICIT registration (legacy `AdapterRegistry.register` semantics).
   *  - Absent, or present at 'default' tier: set (silently replaces the default).
   *  - Same registrant copy: idempotent & silent, last-writer-wins.
   *  - Different registrant copy: console.warn + last-writer-wins + duplicate record.
   *
   * `@ist/cli-host-<cli>` packages must NOT use this for self-registration —
   * use {@link registerDefault}.
   */
  register(host: T): void {
    const store = getStore()
    const type = host.type
    const me: Registrant = { coreVersion, coreModulePath }
    const existing = store.adapters.get(type)

    if (!existing || existing.tier === 'default') {
      store.adapters.set(type, { adapter: host, coreVersion, coreModulePath, registrants: [me] })
      return
    }

    const existingId: Registrant = {
      coreVersion: existing.coreVersion,
      coreModulePath: existing.coreModulePath
    }

    if (sameRegistrant(existingId, me)) {
      existing.adapter = host
      return
    }

    console.warn(
      `Adapter '${type}' re-registered by a different core copy ` +
        `(was core=${existing.coreVersion}@${existing.coreModulePath}, ` +
        `now core=${coreVersion}@${coreModulePath}). Last-writer-wins.`
    )
    const registrants = existing.registrants.slice()
    if (!registrants.some((r) => sameRegistrant(r, me))) {
      registrants.push(me)
    }
    store.adapters.set(type, { adapter: host, coreVersion, coreModulePath, registrants })
  }

  /**
   * DEFAULT registration: registers only if `host.type` is not registered yet.
   * Never overwrites (neither an explicit registration nor another default).
   * @returns true if this call registered `host`, false if the type was taken
   */
  registerDefault(host: T): boolean {
    const store = getStore()
    if (store.adapters.has(host.type)) return false
    store.adapters.set(host.type, {
      adapter: host,
      coreVersion,
      coreModulePath,
      registrants: [{ coreVersion, coreModulePath }],
      tier: 'default'
    })
    return true
  }

  /**
   * Get a host by type.
   * @throws Error (rich, diagnostics-embedded) if not found
   */
  get(type: string): T {
    const entry = getStore().adapters.get(type)
    if (!entry) {
      throw new Error(formatMissingAdapterError(type, this.diagnostics()))
    }
    return entry.adapter as T
  }

  /** Try to get a host, undefined if not found */
  tryGet(type: string): T | undefined {
    return getStore().adapters.get(type)?.adapter as T | undefined
  }

  /** Check if a host is registered */
  has(type: string): boolean {
    return getStore().adapters.has(type)
  }

  /** List all registered types (SSOT of supported CLIs) */
  listTypes(): string[] {
    return Array.from(getStore().adapters.keys())
  }

  /** List all registered hosts */
  listAll(): T[] {
    return Array.from(getStore().adapters.values()).map((e) => e.adapter as T)
  }

  /**
   * Display config for a type
   * @throws Error if not found
   */
  getDisplayConfig(type: string): DisplayConfig {
    return this.get(type).getDisplayConfig()
  }

  /** Display config for a type, undefined if not found */
  tryGetDisplayConfig(type: string): DisplayConfig | undefined {
    return this.tryGet(type)?.getDisplayConfig()
  }

  /** Clear all registrations (mainly for testing). Leaves contractVersion/instances intact. */
  clear(): void {
    getStore().adapters.clear()
  }

  /** Structured diagnostics of the shared registry store. */
  diagnostics(): AdapterRegistryDiagnostics {
    const store = getStore()

    const duplicatesDetected: AdapterRegistryDiagnostics['duplicatesDetected'] = []
    for (const [type, entry] of store.adapters) {
      if (entry.registrants.length >= 2) {
        duplicatesDetected.push({
          type,
          count: entry.registrants.length,
          registrants: entry.registrants.map((r) => ({
            coreVersion: r.coreVersion,
            coreModulePath: r.coreModulePath
          }))
        })
      }
    }

    const owner = store.instances.length > 0 ? store.instances[0] : null

    return {
      contractVersion: store.contractVersion,
      singletonActive: true,
      registeredTypes: Array.from(store.adapters.keys()),
      coreVersion,
      coreModulePath,
      storeOwnerCore: owner
        ? { coreVersion: owner.coreVersion, coreModulePath: owner.coreModulePath }
        : null,
      instances: store.instances.map((i) => {
        const rec: AdapterRegistryDiagnostics['instances'][number] = {
          coreVersion: i.coreVersion,
          coreModulePath: i.coreModulePath,
          contractVersion: i.contractVersion
        }
        if (i.corePackage) rec.corePackage = i.corePackage
        return rec
      }),
      duplicatesDetected
    }
  }
}

/**
 * Create a new typed view over the shared store. For compatibility facades
 * (e.g. @ist/adapters-core) that hand out a narrower static type.
 */
export function createCliHostRegistryView<T extends ICliHost = ICliHost>(): CliHostRegistryImpl<T> {
  return new CliHostRegistryImpl<T>()
}

/** Process-wide CLI host registry (all views share the globalThis store). */
export const CliHostRegistry: CliHostRegistryImpl<ICliHost> = new CliHostRegistryImpl<ICliHost>()

/**
 * @deprecated Compatibility alias of {@link CliHostRegistry} (same object).
 */
export const AdapterRegistry = CliHostRegistry

/**
 * Test-only: reset the ENTIRE shared store (contractVersion/adapters/instances)
 * to its initial state, then re-attach THIS core copy.
 */
export function resetForTests(): void {
  const store = getStore()
  store.contractVersion = CONTRACT_VERSION
  store.adapters.clear()
  store.instances.length = 0
  attachCoreCopy()
}

/** Get a host by type (throws if missing). */
export function getCliHost(type: string): ICliHost {
  return CliHostRegistry.get(type)
}

/** Try to get a host by type. */
export function tryGetCliHost(type: string): ICliHost | undefined {
  return CliHostRegistry.tryGet(type)
}

/** @deprecated Alias of {@link getCliHost}. */
export const getAdapter = getCliHost

/** @deprecated Alias of {@link tryGetCliHost}. */
export const tryGetAdapter = tryGetCliHost

// Attach this core copy to the shared store on module load (once per copy).
attachCoreCopy()
