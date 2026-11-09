/**
 * adapters-core 0.4.5: IAICliAdapter/BaseAdapter expose cli-host-core 0.1.1's
 * resolveLaunchPrefix()/getInheritedEnvToClear() (defaults [command] / []), and an
 * adapter that wraps a cli-host class inherits the host's overrides unchanged.
 */
import { describe, it, expect, expectTypeOf, vi } from 'vitest'
import { BaseCliHost } from '@ist/cli-host-core'
import { BaseAdapter } from '../index'
import type { IAICliAdapter, IStatusPatternProvider, DisplayConfig, CliFeature, StartupPromptHandler } from '../index'

const dc: DisplayConfig = { icon: 'x', statusBarColor: 'blue', statusBarLabel: 'X' }
const provider = {} as IStatusPatternProvider

class Plain extends BaseAdapter {
  readonly type = 'plain'
  readonly displayName = 'Plain'
  readonly command = 'plain-cli'
  protected readonly displayConfig = dc
  protected readonly supportedFeatures: CliFeature[] = []
  protected readonly statusPatternProvider = provider
}

class Host extends BaseCliHost {
  readonly type = 'h'
  readonly displayName = 'H'
  readonly command = 'h'
  protected readonly displayConfig = dc
  protected readonly supportedFeatures: CliFeature[] = []
  resolveLaunchPrefix(): string[] { return ['/abs/node', '/abs/loader.js'] }
  getInheritedEnvToClear(): string[] { return ['H_CHILD'] }
}
class WrappingAdapter extends Host implements IAICliAdapter {
  getStatusPatternProvider(): IStatusPatternProvider { return provider }
}

describe('resolveLaunchPrefix / getInheritedEnvToClear', () => {
  it('BaseAdapter defaults: [command] / [] and no buildArgs call', () => {
    const a = new Plain()
    const spy = vi.spyOn(a, 'buildArgs')
    expect(a.resolveLaunchPrefix()).toEqual(['plain-cli'])
    expect(a.getInheritedEnvToClear()).toEqual([])
    expect(spy).not.toHaveBeenCalled()
  })

  it('adapter wrapping a cli-host inherits the host overrides', () => {
    const a: IAICliAdapter = new WrappingAdapter()
    expect(a.resolveLaunchPrefix!()).toEqual(['/abs/node', '/abs/loader.js'])
    expect(a.getInheritedEnvToClear!()).toEqual(['H_CHILD'])
  })

  it('interface members are optional string[] methods', () => {
    expectTypeOf<IAICliAdapter['resolveLaunchPrefix']>().toEqualTypeOf<(() => string[]) | undefined>()
    expectTypeOf<IAICliAdapter['getInheritedEnvToClear']>().toEqualTypeOf<(() => string[]) | undefined>()
  })

  it('StartupPromptHandler.confirmIfStillShown (cli-startup 0.3.1)', () => {
    const h: StartupPromptHandler = { pattern: /update/, response: { text: '2' }, description: 'skip', confirmIfStillShown: ['Enter'] }
    expect(h.confirmIfStillShown).toEqual(['Enter'])
    expectTypeOf<StartupPromptHandler['confirmIfStillShown']>().toEqualTypeOf<readonly string[] | undefined>()
  })
})
