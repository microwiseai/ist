/**
 * Compatibility wrapper contract (design 10 §5.2) — adapters-core 0.4.3 as a
 * facade over @ist/cli-host-core.
 *
 * Fixes:
 *  - adapters-core re-exports cli-host-core (same objects, same store).
 *  - Registration-order risk (K2): option (a) — cli-host-<cli> uses
 *    registerDefault (never overwrites), adapters-<cli> uses register → the
 *    legacy superset wins in EVERY import order, including against a legacy
 *    adapters-core ≤0.4.2 copy writing the shared store directly.
 *  - Legacy accessors fail loudly when only a plain host is registered.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import * as cliHost from '@ist/cli-host-core'
import { BaseCliHost, CliHostRegistry } from '@ist/cli-host-core'
import * as adapters from '../index'
import {
  AdapterRegistry,
  BaseAdapter,
  getLegacyAdapter,
  tryGetLegacyAdapter,
  isLegacyAdapter,
  resetForTests,
  IAICliAdapter,
  CliFeature,
  DisplayConfig,
  IStatusPatternProvider,
  ApprovalKeyMap,
  StartupPromptHandler
} from '../index'

const STORE_SYMBOL = Symbol.for('@ist/adapters-core:registry')
const store = (): any => (globalThis as Record<symbol, any>)[STORE_SYMBOL]

const provider = { cliType: 'demo' } as unknown as IStatusPatternProvider

/** What @ist/cli-host-demo would export: launch + display only. */
class DemoCliHost extends BaseCliHost {
  readonly type = 'demo'
  readonly displayName = 'Demo'
  readonly command = 'demo'
  protected readonly displayConfig: DisplayConfig = { icon: 'D', statusBarColor: 'red', statusBarLabel: 'Demo' }
  protected readonly supportedFeatures: CliFeature[] = ['session-id']
  getSessionIdArg(): string | undefined { return '--session' }
}

/** What @ist/adapters-demo would export: the cli-host class + legacy members. */
class DemoAdapter extends DemoCliHost implements IAICliAdapter {
  getStatusPatternProvider(): IStatusPatternProvider { return provider }
  getApprovalKeys(): ApprovalKeyMap {
    return { yes: { keys: 'y', sendEnter: true }, no: { keys: 'n', sendEnter: true } }
  }
  getStartupPromptHandlers(): StartupPromptHandler[] {
    return [{ pattern: /trust/, response: '1', description: 'trust' }]
  }
}

/** Simulated side-effect import of @ist/cli-host-demo. */
const importCliHostDemo = (): void => { CliHostRegistry.registerDefault(new DemoCliHost()) }
/** Simulated side-effect import of @ist/adapters-demo (imports cli-host-demo first). */
const importAdaptersDemo = (): void => { importCliHostDemo(); AdapterRegistry.register(new DemoAdapter()) }

function expectLegacySuperset(): void {
  const a = getLegacyAdapter('demo')
  expect(a).toBeInstanceOf(DemoAdapter)
  expect(a.getStatusPatternProvider()).toBe(provider)
  expect(a.getApprovalKeys!().yes.keys).toBe('y')
  expect(a.getStartupPromptHandlers!()).toHaveLength(1)
  // launch/display still intact through the cli-host view
  expect(CliHostRegistry.get('demo').buildArgs!({ sessionId: 's' })).toEqual(['demo', '--session', 's'])
  expect(CliHostRegistry.getDisplayConfig('demo').icon).toBe('D')
}

describe('adapters-core re-exports @ist/cli-host-core', () => {
  it('every cli-host-core runtime export is available from adapters-core', () => {
    const missing = Object.keys(cliHost).filter((k) => !(k in adapters))
    expect(missing).toEqual([])
  })

  it('same classes/registry objects (no second implementation)', () => {
    expect(adapters.BaseCliHost).toBe(BaseCliHost)
    expect(adapters.CliHostRegistry).toBe(CliHostRegistry)
    expect(adapters.formatMissingAdapterError).toBe(cliHost.formatMissingAdapterError)
    expect(Object.getPrototypeOf(BaseAdapter)).toBe(BaseCliHost)
  })

  it('adapters-core AdapterRegistry is a typed view sharing the one store', () => {
    resetForTests()
    const h = new DemoCliHost()
    CliHostRegistry.register(h)
    expect(AdapterRegistry.get('demo')).toBe(h)
    AdapterRegistry.clear()
    expect(CliHostRegistry.has('demo')).toBe(false)
  })

  it('diagnostics ledger shows both packages; one impl copy → no duplicates/warn', () => {
    resetForTests()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    importAdaptersDemo()
    const diag = AdapterRegistry.diagnostics()
    const pkgs = diag.instances.map((i) => i.corePackage)
    expect(pkgs).toContain('@ist/cli-host-core')
    expect(pkgs).toContain('@ist/adapters-core')
    expect(diag.duplicatesDetected).toEqual([])
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('registration order (K2) — legacy superset always wins', () => {
  beforeEach(() => resetForTests())

  it('adapters-<cli> imported alone (it imports cli-host-<cli> first)', () => {
    importAdaptersDemo()
    expectLegacySuperset()
  })

  it('cli-host-<cli> first, then adapters-<cli>', () => {
    importCliHostDemo()
    importAdaptersDemo()
    expectLegacySuperset()
  })

  it('adapters-<cli> first, then cli-host-<cli> (REVERSED — must not shadow)', () => {
    importAdaptersDemo()
    importCliHostDemo()
    importCliHostDemo()
    expectLegacySuperset()
  })

  it('cli-host-<cli> loaded from a SECOND module copy after adapters-<cli> — still no shadow', async () => {
    importAdaptersDemo()
    vi.resetModules()
    const copy2 = await import('@ist/cli-host-core')
    copy2.CliHostRegistry.registerDefault(new DemoCliHost())
    expectLegacySuperset()
  })

  it('legacy adapters-core ≤0.4.2 copy (unconditional store write) vs cli-host default', () => {
    // old copy writes after default → superset wins (legacy last-writer-wins)
    importCliHostDemo()
    const old = { coreVersion: '0.4.2', coreModulePath: '/old/adapters-core/dist' }
    store().adapters.set('demo', { adapter: new DemoAdapter(), ...old, registrants: [old] })
    expectLegacySuperset()

    // default after old copy's write → not overwritten
    importCliHostDemo()
    expectLegacySuperset()
  })
})

describe('legacy accessors fail loudly on a plain host', () => {
  beforeEach(() => resetForTests())

  it('only cli-host-<cli> loaded → isLegacyAdapter false, getLegacyAdapter throws precise error', () => {
    importCliHostDemo()
    expect(isLegacyAdapter(AdapterRegistry.get('demo'))).toBe(false)
    expect(tryGetLegacyAdapter('demo')).toBeUndefined()
    expect(() => getLegacyAdapter('demo')).toThrow(/plain CLI host.*@ist\/adapters-demo/)
  })

  it('missing type → the standard rich not-found error', () => {
    expect(() => getLegacyAdapter('ghost')).toThrow(/Adapter 'ghost' not found/)
    expect(tryGetLegacyAdapter('ghost')).toBeUndefined()
  })
})
