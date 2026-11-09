import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  CliHostRegistry,
  AdapterRegistry,
  createCliHostRegistryView,
  getCliHost,
  tryGetCliHost,
  getAdapter,
  tryGetAdapter,
  resetForTests,
  attachCoreCopy,
  formatMissingAdapterError
} from '../registry'
import { TestHost } from './helpers'

const STORE_SYMBOL = Symbol.for('@ist/adapters-core:registry')
const store = (): any => (globalThis as Record<symbol, any>)[STORE_SYMBOL]

describe('CliHostRegistry — API (inherited from AdapterRegistry)', () => {
  beforeEach(() => resetForTests())

  it('AdapterRegistry is an alias of CliHostRegistry (same object)', () => {
    expect(AdapterRegistry).toBe(CliHostRegistry)
    expect(getAdapter).toBe(getCliHost)
    expect(tryGetAdapter).toBe(tryGetCliHost)
  })

  it('register / get / tryGet / has / listTypes / listAll', () => {
    const h = new TestHost('claude')
    CliHostRegistry.register(h)
    expect(CliHostRegistry.has('claude')).toBe(true)
    expect(CliHostRegistry.get('claude')).toBe(h)
    expect(CliHostRegistry.tryGet('claude')).toBe(h)
    expect(CliHostRegistry.tryGet('nope')).toBeUndefined()
    expect(CliHostRegistry.listTypes()).toEqual(['claude'])
    expect(CliHostRegistry.listAll()).toEqual([h])
    expect(getCliHost('claude')).toBe(h)
    expect(tryGetCliHost('x')).toBeUndefined()
  })

  it('getDisplayConfig / tryGetDisplayConfig', () => {
    CliHostRegistry.register(new TestHost('codex'))
    expect(CliHostRegistry.getDisplayConfig('codex').statusBarLabel).toBe('Test codex')
    expect(CliHostRegistry.tryGetDisplayConfig('ghost')).toBeUndefined()
    expect(() => CliHostRegistry.getDisplayConfig('ghost')).toThrow(/Adapter 'ghost' not found/)
  })

  it('missing type → rich error (legacy phrasing kept)', () => {
    CliHostRegistry.register(new TestHost('claude'))
    const diag = CliHostRegistry.diagnostics()
    let msg = ''
    try { CliHostRegistry.get('ghost') } catch (e) { msg = (e as Error).message }
    expect(msg).toContain("Adapter 'ghost' not found")
    expect(msg).toMatch(/Did you import the adapter package/)
    expect(msg).toContain("@ist/cli-host-ghost")
    expect(msg).toContain('claude')
    expect(msg).toContain(diag.coreModulePath)
    expect(msg).toContain(diag.coreVersion)
    expect(formatMissingAdapterError('x', diag)).toContain('duplicatesDetected=')
  })

  it('clear() empties registrations but keeps ledger', () => {
    CliHostRegistry.register(new TestHost('claude'))
    CliHostRegistry.clear()
    expect(CliHostRegistry.listTypes()).toEqual([])
    expect(CliHostRegistry.diagnostics().instances.length).toBeGreaterThanOrEqual(1)
  })
})

describe('CliHostRegistry — shared globalThis store (same key as adapters-core)', () => {
  beforeEach(() => resetForTests())

  it('uses the legacy key Symbol.for("@ist/adapters-core:registry"), contract v1', () => {
    CliHostRegistry.register(new TestHost('claude'))
    expect(store()).toBeDefined()
    expect(store().contractVersion).toBe(1)
    expect(store().adapters.get('claude').adapter.type).toBe('claude')
  })

  it('sees entries written by a legacy adapters-core ≤0.4.2 copy (store-shape compat)', () => {
    const legacy = new TestHost('legacy-cli')
    // Exactly the shape adapters-core 0.4.2 writes (no `tier`).
    store().adapters.set('legacy-cli', {
      adapter: legacy,
      coreVersion: '0.4.2',
      coreModulePath: '/x/node_modules/@ist/adapters-core/dist',
      registrants: [{ coreVersion: '0.4.2', coreModulePath: '/x/node_modules/@ist/adapters-core/dist' }]
    })
    expect(CliHostRegistry.get('legacy-cli')).toBe(legacy)
    expect(CliHostRegistry.listTypes()).toContain('legacy-cli')
  })

  it('two module evaluations share one store', async () => {
    const h = new TestHost('claude')
    CliHostRegistry.register(h)
    vi.resetModules()
    const mod2 = await import('../registry')
    expect(mod2.CliHostRegistry).not.toBe(CliHostRegistry)
    expect(mod2.CliHostRegistry.get('claude')).toBe(h)
    expect(mod2.CliHostRegistry.diagnostics().instances.length).toBeGreaterThanOrEqual(2)
  })

  it('views created by createCliHostRegistryView share the store', () => {
    const view = createCliHostRegistryView<TestHost>()
    expect(view).not.toBe(CliHostRegistry)
    const h = new TestHost('gemini')
    view.register(h)
    expect(CliHostRegistry.get('gemini')).toBe(h)
  })

  it('upward-only contract migration (never downgrade / wipe)', () => {
    CliHostRegistry.register(new TestHost('claude'))
    store().contractVersion = 99
    CliHostRegistry.register(new TestHost('cursor'))
    expect(store().contractVersion).toBe(99)
    expect(CliHostRegistry.has('claude')).toBe(true)
    store().contractVersion = 0
    CliHostRegistry.has('claude')
    expect(store().contractVersion).toBe(1)
  })

  it('diagnostics: ledger records corePackage; attachCoreCopy adds facades', () => {
    attachCoreCopy({ corePackage: '@ist/adapters-core', coreVersion: '0.4.3', coreModulePath: '/f' })
    const diag = CliHostRegistry.diagnostics()
    expect(diag.singletonActive).toBe(true)
    expect(diag.contractVersion).toBe(1)
    const pkgs = diag.instances.map((i) => i.corePackage)
    expect(pkgs).toContain('@ist/cli-host-core')
    expect(pkgs).toContain('@ist/adapters-core')
    expect(diag.storeOwnerCore?.coreModulePath).toBe(diag.coreModulePath)
  })
})

describe('CliHostRegistry — registration tiers (design 10 §5.2 option (a))', () => {
  beforeEach(() => resetForTests())

  it('registerDefault registers when absent', () => {
    const h = new TestHost('claude')
    expect(CliHostRegistry.registerDefault(h)).toBe(true)
    expect(CliHostRegistry.get('claude')).toBe(h)
  })

  it('registerDefault never overwrites an explicit registration', () => {
    const superset = new TestHost('claude')
    CliHostRegistry.register(superset)
    expect(CliHostRegistry.registerDefault(new TestHost('claude'))).toBe(false)
    expect(CliHostRegistry.get('claude')).toBe(superset)
  })

  it('registerDefault never overwrites another default', () => {
    const first = new TestHost('claude')
    CliHostRegistry.registerDefault(first)
    expect(CliHostRegistry.registerDefault(new TestHost('claude'))).toBe(false)
    expect(CliHostRegistry.get('claude')).toBe(first)
  })

  it('explicit register replaces a default silently (no warn, no duplicate)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    CliHostRegistry.registerDefault(new TestHost('claude'))
    // Simulate the default having come from a DIFFERENT core copy.
    const e = store().adapters.get('claude')
    e.coreVersion = '0.1.0-other'
    e.coreModulePath = '/other/copy'
    e.registrants = [{ coreVersion: '0.1.0-other', coreModulePath: '/other/copy' }]
    const superset = new TestHost('claude')
    CliHostRegistry.register(superset)
    expect(CliHostRegistry.get('claude')).toBe(superset)
    expect(warn).not.toHaveBeenCalled()
    expect(CliHostRegistry.diagnostics().duplicatesDetected).toEqual([])
    warn.mockRestore()
  })

  it('explicit/explicit keeps legacy last-writer-wins + duplicate diagnostics', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    CliHostRegistry.register(new TestHost('claude'))
    const e = store().adapters.get('claude')
    e.coreVersion = '0.4.2'
    e.coreModulePath = '/legacy/adapters-core/dist'
    e.registrants = [{ coreVersion: '0.4.2', coreModulePath: '/legacy/adapters-core/dist' }]
    const next = new TestHost('claude')
    CliHostRegistry.register(next)
    expect(CliHostRegistry.get('claude')).toBe(next)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(CliHostRegistry.diagnostics().duplicatesDetected[0].count).toBe(2)
    warn.mockRestore()
  })

  it('order independence: default-then-explicit and explicit-then-default both end with explicit', () => {
    const a1 = new TestHost('claude')
    const b1 = new TestHost('claude')
    CliHostRegistry.registerDefault(a1)
    CliHostRegistry.register(b1)
    expect(CliHostRegistry.get('claude')).toBe(b1)

    resetForTests()
    const a2 = new TestHost('claude')
    const b2 = new TestHost('claude')
    CliHostRegistry.register(b2)
    CliHostRegistry.registerDefault(a2)
    expect(CliHostRegistry.get('claude')).toBe(b2)
  })
})
