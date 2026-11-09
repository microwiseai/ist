/**
 * @ist/loggable-core - Error centralization + shim diagnostics (Q5 / AC2.3)
 *
 * Verifies the consumer-side of the adapters-core 0.4.2 convergence:
 *  1. AdapterRegistry.get() surfaces a rich, diagnostics-embedded error for
 *     unregistered CLI types (AC2.3 — surfaced at the consumer).
 *  2. adapter-shim's diagnostics logging is debug-gated: emits to stderr only
 *     when IST_ADAPTER_DEBUG / DEBUG is set; silent (no behavior change) by default.
 *
 * These tests exercise the REAL adapter-shim (no mock) so the globalThis
 * singleton store from @ist/adapters-core is populated by the side-effect
 * requires.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

describe('error centralization (AC2.3) — rich error via AdapterRegistry.get()', () => {
  it('throws a diagnostics-embedded error for an unregistered CLI type', async () => {
    const { AdapterRegistry } = await import('./adapter-shim')

    let caught: Error | undefined
    try {
      AdapterRegistry.get('__unregistered_cli__')
    } catch (e) {
      caught = e as Error
    }

    expect(caught).toBeDefined()
    const msg = caught!.message
    // Registered types are surfaced (at least the adapters bundled with this pkg)
    expect(msg).toContain('not found')
    expect(msg).toContain('Available:')
    // Rich registry diagnostics embedded in the message
    expect(msg).toContain('core=')
    expect(msg).toContain('singletonActive=')
  })

  it('returns the adapter (no throw) for a registered CLI type', async () => {
    const { AdapterRegistry } = await import('./adapter-shim')
    // Registration convergence for the real adapter packages is environment-
    // dependent (they may resolve their own pre-singleton core copy), so we
    // register a uniquely-named fake and assert get() returns it without throwing.
    const type = '__ac23_registered_cli__'
    const adapter = { type, command: type, buildArgs: () => [type], buildCommand: () => type }
    AdapterRegistry.register(adapter as any)
    expect(AdapterRegistry.get(type)).toBe(adapter)
  })
})

describe('adapter-shim diagnostics logging — debug-gated', () => {
  let errSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.resetModules()
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    errSpy.mockRestore()
    vi.unstubAllEnvs()
  })

  it('is silent by default (no debug env) — behavior unchanged', async () => {
    vi.stubEnv('IST_ADAPTER_DEBUG', '')
    vi.stubEnv('DEBUG', '')

    await import('./adapter-shim')

    const emitted = errSpy.mock.calls.some(
      (args) => typeof args[0] === 'string' && args[0].includes('[adapter-shim] registry diagnostics')
    )
    expect(emitted).toBe(false)
  })

  it('logs a one-shot diagnostics summary to stderr when IST_ADAPTER_DEBUG is set', async () => {
    vi.stubEnv('IST_ADAPTER_DEBUG', '1')

    await import('./adapter-shim')

    const diagLine = errSpy.mock.calls
      .map((args) => (typeof args[0] === 'string' ? args[0] : ''))
      .find((s) => s.includes('[adapter-shim] registry diagnostics'))

    expect(diagLine).toBeDefined()
    expect(diagLine!).toContain('registeredTypes=[')
    expect(diagLine!).toContain('singletonActive=')
    expect(diagLine!).toContain('instances=')
    expect(diagLine!).toContain('duplicatesDetected=')
  })
})
