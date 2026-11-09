import { describe, it, expect, beforeEach } from 'vitest'
import { AdapterRegistry, getAdapter, tryGetAdapter } from '../registry'
import { IAICliAdapter } from '../BaseAdapter'
import { DisplayConfig, CliFeature, IStatusPatternProvider, StatusPattern, StatusDetail } from '../types'

/**
 * Mock status pattern provider for testing
 */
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

/**
 * Mock adapter for testing
 */
class MockAdapter implements IAICliAdapter {
  readonly type: string
  readonly displayName: string
  readonly command: string
  readonly defaultArgs: string[] = []

  private displayConfig: DisplayConfig
  private patternProvider = new MockPatternProvider()

  constructor(type: string, displayName: string = `Mock ${type}`) {
    this.type = type
    this.displayName = displayName
    this.command = type
    this.displayConfig = {
      icon: '*',
      statusBarColor: 'blue',
      statusBarLabel: displayName
    }
  }

  buildCommand(): string {
    return this.command
  }

  getSessionIdArg(): string | undefined {
    return undefined
  }

  supportsFeature(_feature: CliFeature): boolean {
    return false
  }

  getDisplayConfig(): DisplayConfig {
    return { ...this.displayConfig }
  }

  getStatusPatternProvider(): IStatusPatternProvider {
    return this.patternProvider
  }

  async generateSessionId(): Promise<string> {
    return crypto.randomUUID()
  }
}

describe('AdapterRegistry', () => {
  beforeEach(() => {
    // Clear registry before each test
    AdapterRegistry.clear()
  })

  describe('register()', () => {
    it('should register an adapter', () => {
      const adapter = new MockAdapter('test')

      AdapterRegistry.register(adapter)

      expect(AdapterRegistry.has('test')).toBe(true)
    })

    it('should overwrite existing adapter with same type', () => {
      const adapter1 = new MockAdapter('test', 'First')
      const adapter2 = new MockAdapter('test', 'Second')

      AdapterRegistry.register(adapter1)
      AdapterRegistry.register(adapter2)

      const retrieved = AdapterRegistry.get('test')
      expect(retrieved.displayName).toBe('Second')
    })
  })

  describe('get()', () => {
    it('should return registered adapter', () => {
      const adapter = new MockAdapter('claude')
      AdapterRegistry.register(adapter)

      const retrieved = AdapterRegistry.get('claude')

      expect(retrieved).toBe(adapter)
      expect(retrieved.type).toBe('claude')
    })

    it('should throw error for unregistered adapter', () => {
      expect(() => AdapterRegistry.get('nonexistent')).toThrow(
        /Adapter 'nonexistent' not found/
      )
    })

    it('should include available adapters in error message', () => {
      AdapterRegistry.register(new MockAdapter('claude'))
      AdapterRegistry.register(new MockAdapter('cursor'))

      expect(() => AdapterRegistry.get('nonexistent')).toThrow(
        /Available: claude, cursor/
      )
    })
  })

  describe('tryGet()', () => {
    it('should return registered adapter', () => {
      const adapter = new MockAdapter('claude')
      AdapterRegistry.register(adapter)

      const retrieved = AdapterRegistry.tryGet('claude')

      expect(retrieved).toBe(adapter)
    })

    it('should return undefined for unregistered adapter', () => {
      const retrieved = AdapterRegistry.tryGet('nonexistent')

      expect(retrieved).toBeUndefined()
    })
  })

  describe('has()', () => {
    it('should return true for registered adapter', () => {
      AdapterRegistry.register(new MockAdapter('claude'))

      expect(AdapterRegistry.has('claude')).toBe(true)
    })

    it('should return false for unregistered adapter', () => {
      expect(AdapterRegistry.has('nonexistent')).toBe(false)
    })
  })

  describe('listTypes()', () => {
    it('should return empty array when no adapters registered', () => {
      expect(AdapterRegistry.listTypes()).toEqual([])
    })

    it('should list all registered adapter types', () => {
      AdapterRegistry.register(new MockAdapter('claude'))
      AdapterRegistry.register(new MockAdapter('cursor'))
      AdapterRegistry.register(new MockAdapter('codex'))

      const types = AdapterRegistry.listTypes()

      expect(types).toContain('claude')
      expect(types).toContain('cursor')
      expect(types).toContain('codex')
      expect(types).toHaveLength(3)
    })
  })

  describe('clear()', () => {
    it('should clear all registered adapters', () => {
      AdapterRegistry.register(new MockAdapter('claude'))
      AdapterRegistry.register(new MockAdapter('cursor'))

      expect(AdapterRegistry.listTypes()).toHaveLength(2)

      AdapterRegistry.clear()

      expect(AdapterRegistry.listTypes()).toHaveLength(0)
      expect(AdapterRegistry.has('claude')).toBe(false)
      expect(AdapterRegistry.has('cursor')).toBe(false)
    })
  })

  describe('convenience functions', () => {
    it('getAdapter() should delegate to AdapterRegistry.get()', () => {
      const adapter = new MockAdapter('claude')
      AdapterRegistry.register(adapter)

      const retrieved = getAdapter('claude')

      expect(retrieved).toBe(adapter)
    })

    it('tryGetAdapter() should delegate to AdapterRegistry.tryGet()', () => {
      const adapter = new MockAdapter('claude')
      AdapterRegistry.register(adapter)

      expect(tryGetAdapter('claude')).toBe(adapter)
      expect(tryGetAdapter('nonexistent')).toBeUndefined()
    })
  })
})
