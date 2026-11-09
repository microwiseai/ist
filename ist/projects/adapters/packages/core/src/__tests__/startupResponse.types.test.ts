/**
 * StartupPromptHandler.response: legacy string + cli-startup 0.3.0 object forms,
 * plus requireSelection. Additive only — string handlers keep compiling/working.
 */
import { describe, it, expect, expectTypeOf } from 'vitest'
import type { StartupPromptHandler, StartupResponse, IStatusPatternProvider, DisplayConfig, CliFeature } from '../index'
import { BaseAdapter } from '../index'

describe('StartupResponse / StartupPromptHandler types', () => {
  it('accepts string, {text}, {keys}, {text,keys} and requireSelection', () => {
    const handlers: StartupPromptHandler[] = [
      { pattern: /trust/, response: '1', description: 'legacy string' },
      { pattern: /enter/, response: '', description: 'Enter only' },
      { pattern: /a/, response: { text: '1' }, description: 'text' },
      { pattern: /b/, response: { keys: ['Down', 'Enter'] }, description: 'keys' },
      { pattern: /c/, response: { text: 'y', keys: ['Enter'] }, description: 'both', delayAfter: 100 },
      { pattern: /d/, response: { keys: ['Enter'] }, description: 'sel', requireSelection: true }
    ]
    expect(handlers).toHaveLength(6)
    expectTypeOf<string>().toMatchTypeOf<StartupResponse>()
    expectTypeOf<{ text: string }>().toMatchTypeOf<StartupResponse>()
    expectTypeOf<{ keys: string[] }>().toMatchTypeOf<StartupResponse>()
    expectTypeOf<StartupPromptHandler['requireSelection']>().toEqualTypeOf<boolean | undefined>()
  })

  it('rejects wrong shapes at compile time', () => {
    // @ts-expect-error number is not a response
    const a: StartupResponse = 1
    // @ts-expect-error keys must be strings
    const b: StartupResponse = { keys: [1] }
    // @ts-expect-error text must be a string
    const c: StartupResponse = { text: 1 }
    expect([a, b, c]).toHaveLength(3)
  })

  it('structurally matches @ist/cli-startup 0.3.0 StartupResponse', () => {
    type CliStartupResponse = string | { text?: string; keys?: readonly string[] }
    expectTypeOf<StartupResponse>().toEqualTypeOf<CliStartupResponse>()
  })

  it('legacy string handler from a BaseAdapter subclass still works unchanged', () => {
    class A extends BaseAdapter {
      readonly type = 'x'
      readonly displayName = 'X'
      readonly command = 'x'
      protected readonly displayConfig: DisplayConfig = { icon: 'x', statusBarColor: 'blue', statusBarLabel: 'X' }
      protected readonly supportedFeatures: CliFeature[] = []
      protected readonly statusPatternProvider: IStatusPatternProvider = {} as IStatusPatternProvider
      getStartupPromptHandlers(): StartupPromptHandler[] {
        return [{ pattern: /trust/i, response: '1', description: 'trust' }]
      }
    }
    const [h] = new A().getStartupPromptHandlers()
    expect(h.response).toBe('1')
    expect(typeof h.response === 'string' && h.response.length).toBe(1)
  })
})
