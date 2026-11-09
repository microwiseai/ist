/**
 * globalThis-singleton registry tests (S2 contract).
 *
 * Covers:
 *  - AC2.1: two adapters-core module evaluations (register-instance != read-
 *    instance) share ONE globalThis store → listTypes() is identical.
 *  - AC2.3: get() on an unregistered type throws a rich error containing the
 *    registeredTypes and coreModulePath.
 *  - Upward-only migration: a lower contractVersion loader must NOT reset or
 *    downgrade an existing higher-version store; a higher one upgrades in place.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  AdapterRegistry,
  resetForTests,
  formatMissingAdapterError
} from '../registry'
import { IAICliAdapter } from '../BaseAdapter'
import {
  DisplayConfig,
  CliFeature,
  IStatusPatternProvider,
  StatusPattern,
  StatusDetail
} from '../types'

const STORE_SYMBOL = Symbol.for('@ist/adapters-core:registry')

class MockPatternProvider implements IStatusPatternProvider {
  readonly cliType = 'mock'
  isThinking(): boolean { return false }
  isToolRunning(): boolean { return false }
  isHookRunning(): boolean { return false }
  isStopped(): boolean { return false }
  hasPermissionPrompt(): boolean { return false }
  hasQuestionPrompt(): boolean { return false }
  detectDetail(): StatusDetail { return null }
  getPatterns(): StatusPattern[] { return [] }
}

class MockAdapter implements IAICliAdapter {
  readonly type: string
  readonly displayName: string
  readonly command: string
  readonly defaultArgs: string[] = []
  private displayConfig: DisplayConfig
  private patternProvider = new MockPatternProvider()

  constructor(type: string, displayName = `Mock ${type}`) {
    this.type = type
    this.displayName = displayName
    this.command = type
    this.displayConfig = { icon: '*', statusBarColor: 'blue', statusBarLabel: displayName }
  }
  buildCommand(): string { return this.command }
  getSessionIdArg(): string | undefined { return undefined }
  supportsFeature(_f: CliFeature): boolean { return false }
  getDisplayConfig(): DisplayConfig { return { ...this.displayConfig } }
  getStatusPatternProvider(): IStatusPatternProvider { return this.patternProvider }
  async generateSessionId(): Promise<string> { return 'mock-session-id' }
}

describe('AdapterRegistry — globalThis singleton', () => {
  beforeEach(() => {
    resetForTests()
  })

  it('AC2.1: two core evaluations share one store (register-instance != read-instance)', async () => {
    resetForTests()

    // "Copy 1": the statically-imported registry module registers an adapter.
    const adapter = new MockAdapter('claude')
    AdapterRegistry.register(adapter)
    const registrarInstance = AdapterRegistry

    // "Copy 2": force a fresh module evaluation → a DIFFERENT AdapterRegistry
    // instance that nonetheless shares the same globalThis store.
    vi.resetModules()
    const mod2 = await import('../registry')
    const readerInstance = mod2.AdapterRegistry

    // Distinct impl instances (proves register-copy != read-copy)...
    expect(readerInstance).not.toBe(registrarInstance)
    // ...yet the same store: identical listTypes() and same adapter object.
    expect(readerInstance.listTypes()).toEqual(registrarInstance.listTypes())
    expect(readerInstance.listTypes()).toContain('claude')
    expect(readerInstance.get('claude')).toBe(adapter)

    // Two core copies are recorded in the shared instance ledger.
    expect(mod2.AdapterRegistry.diagnostics().instances.length).toBeGreaterThanOrEqual(2)
  })

  it('AC2.3: get() on missing type throws rich error with registeredTypes + coreModulePath', () => {
    resetForTests()
    AdapterRegistry.register(new MockAdapter('claude'))
    AdapterRegistry.register(new MockAdapter('cursor'))

    const diag = AdapterRegistry.diagnostics()
    let message = ''
    try {
      AdapterRegistry.get('ghost')
      throw new Error('expected get() to throw')
    } catch (e) {
      message = (e as Error).message
    }

    expect(message).toContain("Adapter 'ghost' not found")
    // registeredTypes present
    expect(message).toContain('claude')
    expect(message).toContain('cursor')
    // coreModulePath present
    expect(message).toContain(diag.coreModulePath)
    // remediation hint (backward-compatible phrasing)
    expect(message).toMatch(/Did you import the adapter package/)
    // coreVersion + singleton signal present
    expect(message).toContain(diag.coreVersion)
    expect(message).toContain('singletonActive=true')
  })

  it('formatMissingAdapterError includes the full diagnostic contract', () => {
    resetForTests()
    AdapterRegistry.register(new MockAdapter('claude'))
    const diag = AdapterRegistry.diagnostics()
    const msg = formatMissingAdapterError('nope', diag)
    expect(msg).toContain("Adapter 'nope' not found")
    expect(msg).toContain('claude')
    expect(msg).toContain(diag.coreModulePath)
    expect(msg).toContain(diag.coreVersion)
    expect(msg).toContain('duplicatesDetected=')
  })

  it('upward-only: a LOWER contractVersion loader does not reset/downgrade a higher store', () => {
    resetForTests()
    AdapterRegistry.register(new MockAdapter('claude'))

    const store = (globalThis as Record<symbol, any>)[STORE_SYMBOL]
    // Simulate a newer core having bumped the store's contract version.
    store.contractVersion = 99

    // Our (contractVersion=1) core keeps operating: it must NOT wipe or downgrade.
    AdapterRegistry.register(new MockAdapter('cursor'))

    expect(store.contractVersion).toBe(99) // not downgraded to 1
    expect(AdapterRegistry.has('claude')).toBe(true) // not wiped
    expect(AdapterRegistry.has('cursor')).toBe(true)
  })

  it('upward migration: a HIGHER contractVersion loader upgrades in place without wiping', () => {
    resetForTests()
    AdapterRegistry.register(new MockAdapter('claude'))

    const store = (globalThis as Record<symbol, any>)[STORE_SYMBOL]
    // Simulate an OLDER store that our core is newer than.
    store.contractVersion = 0

    // Any store access triggers the in-place upgrade path.
    AdapterRegistry.has('claude')

    expect(store.contractVersion).toBe(1) // upgraded to our contract version
    expect(AdapterRegistry.has('claude')).toBe(true) // adapters preserved
  })

  it('diagnostics(): reports singletonActive, contractVersion, owner, instances', () => {
    resetForTests()
    AdapterRegistry.register(new MockAdapter('claude'))
    const diag = AdapterRegistry.diagnostics()

    expect(diag.singletonActive).toBe(true)
    expect(diag.contractVersion).toBe(1)
    expect(diag.registeredTypes).toContain('claude')
    expect(diag.storeOwnerCore).not.toBeNull()
    expect(diag.instances.length).toBeGreaterThanOrEqual(1)
    expect(diag.coreModulePath.length).toBeGreaterThan(0)
    expect(diag.duplicatesDetected).toEqual([])
  })

  it('duplicatesDetected: distinct core copies registering the same type are recorded', () => {
    resetForTests()
    AdapterRegistry.register(new MockAdapter('claude'))

    // Simulate a second, DIFFERENT core copy having registered 'claude' by
    // seeding a foreign registrant directly into the shared store entry.
    const store = (globalThis as Record<symbol, any>)[STORE_SYMBOL]
    const entry = store.adapters.get('claude')
    entry.registrants.push({ coreVersion: '0.3.62', coreModulePath: '/nested/copy/adapters-core/dist' })

    const diag = AdapterRegistry.diagnostics()
    const dup = diag.duplicatesDetected.find((d) => d.type === 'claude')
    expect(dup).toBeDefined()
    expect(dup!.count).toBe(2)
    expect(dup!.registrants.map((r) => r.coreVersion)).toContain('0.3.62')
  })
})
