/**
 * AdapterRegistry Tests
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { AdapterRegistry } from './AdapterRegistry'
import type { IAICliAdapter, BuildCommandOptions, CliFeature, DisplayConfig, IStatusPatternProvider, ActivityDetail, StatusPattern } from '../interfaces'

// Mock adapter for testing
class MockAdapter implements IAICliAdapter {
  readonly type = 'mock'
  readonly displayName = 'Mock CLI'
  readonly command = 'mock-cli'
  readonly defaultArgs = ['--default']

  buildCommand(options: BuildCommandOptions): string {
    const args = [this.command, ...this.defaultArgs]
    if (options.sessionId) {
      args.push('--session', options.sessionId)
    }
    return args.join(' ')
  }

  getSessionIdArg(): string | undefined {
    return '--session'
  }

  supportsFeature(feature: CliFeature): boolean {
    return feature === 'session-id'
  }

  getDisplayConfig(): DisplayConfig {
    return {
      icon: '🧪',
      statusBarColor: 'gray',
      statusBarLabel: 'Mock CLI'
    }
  }

  getStatusPatternProvider(): IStatusPatternProvider {
    return {
      cliType: 'mock',
      isThinking: () => false,
      isToolRunning: () => false,
      isHookRunning: () => false,
      isStopped: () => false,
      hasPermissionPrompt: () => false,
      hasQuestionPrompt: () => false,
      detectActivityDetail: (): ActivityDetail | null => null,
      getPatterns: (): StatusPattern[] => []
    }
  }
}

class AnotherMockAdapter implements IAICliAdapter {
  readonly type = 'another'
  readonly displayName = 'Another CLI'
  readonly command = 'another-cli'
  readonly defaultArgs: string[] = []

  buildCommand(_options: BuildCommandOptions): string {
    return this.command
  }

  getSessionIdArg(): string | undefined {
    return undefined
  }

  supportsFeature(_feature: CliFeature): boolean {
    return false
  }

  getDisplayConfig(): DisplayConfig {
    return {
      icon: '🔴',
      statusBarColor: 'red',
      statusBarLabel: 'Another CLI'
    }
  }

  getStatusPatternProvider(): IStatusPatternProvider {
    return {
      cliType: 'another',
      isThinking: (c: string) => c.includes('working'),
      isToolRunning: () => false,
      isHookRunning: () => false,
      isStopped: () => false,
      hasPermissionPrompt: () => false,
      hasQuestionPrompt: () => false,
      detectActivityDetail: (): ActivityDetail | null => null,
      getPatterns: (): StatusPattern[] => []
    }
  }
}

describe('AdapterRegistry', () => {
  beforeEach(() => {
    // Clear registry before each test
    AdapterRegistry.clear()
  })

  describe('register', () => {
    it('should register an adapter', () => {
      const adapter = new MockAdapter()
      AdapterRegistry.register(adapter)

      expect(AdapterRegistry.has('mock')).toBe(true)
    })

    it('should allow registering multiple adapters', () => {
      AdapterRegistry.register(new MockAdapter())
      AdapterRegistry.register(new AnotherMockAdapter())

      expect(AdapterRegistry.listTypes()).toContain('mock')
      expect(AdapterRegistry.listTypes()).toContain('another')
    })

    it('should overwrite existing adapter with same type (with warning)', () => {
      const adapter1 = new MockAdapter()
      const adapter2 = new MockAdapter()

      AdapterRegistry.register(adapter1)
      AdapterRegistry.register(adapter2)

      expect(AdapterRegistry.get('mock')).toBe(adapter2)
    })
  })

  describe('get', () => {
    it('should return registered adapter', () => {
      const adapter = new MockAdapter()
      AdapterRegistry.register(adapter)

      expect(AdapterRegistry.get('mock')).toBe(adapter)
    })

    it('should return undefined for unregistered type', () => {
      expect(AdapterRegistry.get('nonexistent')).toBeUndefined()
    })
  })

  describe('getOrThrow', () => {
    it('should return registered adapter', () => {
      const adapter = new MockAdapter()
      AdapterRegistry.register(adapter)

      expect(AdapterRegistry.getOrThrow('mock')).toBe(adapter)
    })

    it('should throw for unregistered type', () => {
      expect(() => AdapterRegistry.getOrThrow('nonexistent')).toThrow(
        "Adapter 'nonexistent' not registered"
      )
    })
  })

  describe('getDefault', () => {
    it('should throw when default adapter not registered', () => {
      expect(() => AdapterRegistry.getDefault()).toThrow(
        "Default adapter 'claude' not registered"
      )
    })

    it('should return default adapter when registered', () => {
      // Register a claude adapter
      const claudeAdapter = {
        type: 'claude',
        displayName: 'Claude',
        command: 'claude',
        defaultArgs: [],
        buildCommand: () => 'claude',
        getSessionIdArg: () => '--session-id',
        supportsFeature: () => true,
        getDisplayConfig: () => ({ icon: '🤖', statusBarColor: 'blue', statusBarLabel: 'Claude' }),
        getStatusPatternProvider: () => ({
          cliType: 'claude',
          isThinking: () => false,
          isToolRunning: () => false,
          isHookRunning: () => false,
          isStopped: () => false,
          hasPermissionPrompt: () => false,
          hasQuestionPrompt: () => false,
          detectActivityDetail: () => null,
          getPatterns: () => []
        })
      } as IAICliAdapter

      AdapterRegistry.register(claudeAdapter)
      expect(AdapterRegistry.getDefault()).toBe(claudeAdapter)
    })
  })

  describe('setDefault', () => {
    it('should change default type', () => {
      AdapterRegistry.register(new MockAdapter())
      AdapterRegistry.setDefault('mock')

      expect(AdapterRegistry.getDefaultType()).toBe('mock')
    })

    it('should throw when setting unregistered type as default', () => {
      expect(() => AdapterRegistry.setDefault('nonexistent')).toThrow(
        "Cannot set default: Adapter 'nonexistent' not registered"
      )
    })
  })

  describe('listTypes', () => {
    it('should return empty array when no adapters registered', () => {
      expect(AdapterRegistry.listTypes()).toEqual([])
    })

    it('should return all registered types', () => {
      AdapterRegistry.register(new MockAdapter())
      AdapterRegistry.register(new AnotherMockAdapter())

      const types = AdapterRegistry.listTypes()
      expect(types).toHaveLength(2)
      expect(types).toContain('mock')
      expect(types).toContain('another')
    })
  })

  describe('has', () => {
    it('should return true for registered adapter', () => {
      AdapterRegistry.register(new MockAdapter())
      expect(AdapterRegistry.has('mock')).toBe(true)
    })

    it('should return false for unregistered adapter', () => {
      expect(AdapterRegistry.has('nonexistent')).toBe(false)
    })
  })

  describe('unregister', () => {
    it('should remove registered adapter', () => {
      AdapterRegistry.register(new MockAdapter())
      expect(AdapterRegistry.has('mock')).toBe(true)

      const result = AdapterRegistry.unregister('mock')
      expect(result).toBe(true)
      expect(AdapterRegistry.has('mock')).toBe(false)
    })

    it('should return false when adapter not found', () => {
      const result = AdapterRegistry.unregister('nonexistent')
      expect(result).toBe(false)
    })
  })

  describe('clear', () => {
    it('should remove all registered adapters', () => {
      AdapterRegistry.register(new MockAdapter())
      AdapterRegistry.register(new AnotherMockAdapter())

      AdapterRegistry.clear()

      expect(AdapterRegistry.listTypes()).toEqual([])
    })

    it('should reset default type to claude', () => {
      AdapterRegistry.register(new MockAdapter())
      AdapterRegistry.setDefault('mock')
      AdapterRegistry.clear()

      expect(AdapterRegistry.getDefaultType()).toBe('claude')
    })
  })

  describe('getAll', () => {
    it('should return copy of all adapters', () => {
      const mock = new MockAdapter()
      const another = new AnotherMockAdapter()
      AdapterRegistry.register(mock)
      AdapterRegistry.register(another)

      const all = AdapterRegistry.getAll()
      expect(all.size).toBe(2)
      expect(all.get('mock')).toBe(mock)
      expect(all.get('another')).toBe(another)
    })
  })

  describe('getAllPatternProviders', () => {
    it('should return empty array when no adapters', () => {
      expect(AdapterRegistry.getAllPatternProviders()).toEqual([])
    })

    it('should return pattern providers from all adapters', () => {
      AdapterRegistry.register(new MockAdapter())
      AdapterRegistry.register(new AnotherMockAdapter())

      const providers = AdapterRegistry.getAllPatternProviders()
      expect(providers).toHaveLength(2)
      expect(providers.map(p => p.cliType)).toContain('mock')
      expect(providers.map(p => p.cliType)).toContain('another')
    })

    it('should return functional pattern providers', () => {
      AdapterRegistry.register(new AnotherMockAdapter())

      const [provider] = AdapterRegistry.getAllPatternProviders()
      expect(provider.isThinking('working on it')).toBe(true)
      expect(provider.isThinking('idle')).toBe(false)
    })
  })
})
