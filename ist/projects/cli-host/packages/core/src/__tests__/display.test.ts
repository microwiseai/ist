import { describe, it, expect, beforeEach } from 'vitest'
import * as display from '../display'
import { CliHostRegistry, resetForTests } from '../registry'
import { TestHost } from './helpers'

describe('display module', () => {
  beforeEach(() => resetForTests())

  it('exposes only display helpers', () => {
    expect(Object.keys(display).sort()).toEqual(['getDisplayConfig', 'tryGetDisplayConfig'])
  })

  it('resolves display config through the shared registry', () => {
    CliHostRegistry.registerDefault(new TestHost('claude'))
    expect(display.getDisplayConfig('claude')).toEqual({
      icon: '*', statusBarColor: 'blue', statusBarLabel: 'Test claude'
    })
    expect(display.tryGetDisplayConfig('ghost')).toBeUndefined()
    expect(() => display.getDisplayConfig('ghost')).toThrow(/not found/)
  })
})
