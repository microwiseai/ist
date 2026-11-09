/**
 * @ist/loggable-core - Tests for adapter-shim (thin wrapper)
 *
 * The shim is a thin wrapper around @ist/adapters-core (SSOT). It:
 *  - re-exports the process-wide AdapterRegistry singleton,
 *  - side-effect requires the installed adapter packages so they register
 *    themselves into the shared globalThis store,
 *  - emits a debug-gated diagnostics summary (see adapter-error-centralization.test.ts).
 *
 * NOTE: The previous rich in-package shim (AdapterRegistryShim / FallbackAdapter /
 * CLI_CONFIGS / isModuleNotFound / safeRequireAdapter) was removed in commit
 * 015fac1 ("use @ist/adapters-core SSOT"). Those symbols no longer exist; this
 * suite validates the current thin-wrapper contract instead.
 *
 * These tests avoid asserting which *real* adapters are registered: in a dev
 * workspace the adapter packages may resolve their own (older, pre-singleton)
 * @ist/adapters-core copies, so their registrations are not visible to this
 * core copy's store. We validate the wrapper/registry CONTRACT via a register()
 * round-trip with a uniquely-named fake adapter instead.
 */

import { describe, it, expect } from 'vitest'

const UNIQUE_TYPE = '__shim_roundtrip_cli__'

function fakeAdapter(type: string) {
  return {
    type,
    command: type,
    defaultArgs: [] as string[],
    buildArgs: () => [type],
    buildCommand: () => type,
    getDisplayConfig: () => ({ color: '#fff', icon: '>' }) as any,
    generateSessionId: async () => 'fake-id',
  }
}

describe('adapter-shim thin wrapper', () => {
  it('re-exports the AdapterRegistry singleton with the expected surface', async () => {
    const mod = await import('./adapter-shim')
    expect(mod.AdapterRegistry).toBeDefined()
    expect(typeof mod.AdapterRegistry.get).toBe('function')
    expect(typeof mod.AdapterRegistry.tryGet).toBe('function')
    expect(typeof mod.AdapterRegistry.register).toBe('function')
    expect(typeof mod.AdapterRegistry.has).toBe('function')
    expect(typeof mod.AdapterRegistry.listTypes).toBe('function')
    expect(typeof mod.AdapterRegistry.diagnostics).toBe('function')
  })

  it('importing the shim performs side-effect requires without throwing', async () => {
    const { AdapterRegistry } = await import('./adapter-shim')
    // Registration is environment-dependent (adapter packages may resolve their
    // own core copy); we only require that listTypes() is a valid array.
    expect(Array.isArray(AdapterRegistry.listTypes())).toBe(true)
  })

  it('reports an active singleton store via diagnostics()', async () => {
    const { AdapterRegistry } = await import('./adapter-shim')
    const diag = AdapterRegistry.diagnostics()
    expect(diag.singletonActive).toBe(true)
    expect(Array.isArray(diag.registeredTypes)).toBe(true)
    expect(typeof diag.coreVersion).toBe('string')
  })

  it('tryGet() returns undefined for an unregistered type (soft path)', async () => {
    const { AdapterRegistry } = await import('./adapter-shim')
    expect(AdapterRegistry.tryGet('__unregistered_cli__')).toBeUndefined()
  })

  it('register() round-trip: has()/get()/tryGet()/listTypes() reflect registration', async () => {
    const { AdapterRegistry } = await import('./adapter-shim')
    expect(AdapterRegistry.has(UNIQUE_TYPE)).toBe(false)

    const adapter = fakeAdapter(UNIQUE_TYPE)
    AdapterRegistry.register(adapter as any)

    expect(AdapterRegistry.has(UNIQUE_TYPE)).toBe(true)
    expect(AdapterRegistry.get(UNIQUE_TYPE)).toBe(adapter)
    expect(AdapterRegistry.tryGet(UNIQUE_TYPE)).toBe(adapter)
    expect(AdapterRegistry.listTypes()).toContain(UNIQUE_TYPE)
    expect(AdapterRegistry.has('__unregistered_cli__')).toBe(false)
  })
})
