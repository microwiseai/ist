/**
 * E2E Test: New Provider Integration
 *
 * This test proves that adding a new AI CLI provider is as simple as:
 * 1. Create an adapter class extending BaseAdapter
 * 2. Import the module (auto-registers via side-effect)
 * 3. Use it via AdapterRegistry
 *
 * 새 provider 추가 시 import만 하면 바로 사용 가능
 */

import { describe, it, expect, beforeEach } from 'vitest'
import {
  AdapterRegistry,
  BaseAdapter,
  BuildCommandOptions,
  CliFeature,
  DisplayConfig,
  IExtendedPatternProvider,
  IStatusPatternProvider,
  StatusPattern,
  StatusDetail
} from '../index'

/**
 * Mock status pattern provider for test CLI
 */
class TestCliPatterns implements IExtendedPatternProvider {
  readonly cliType = 'test-cli'

  isThinking(_content: string): boolean {
    return _content.includes('[thinking]')
  }

  isToolRunning(_content: string): boolean {
    return _content.includes('[tool]')
  }

  isHookRunning(_content: string): boolean {
    return false
  }

  isStopped(_content: string): boolean {
    return _content.includes('[stopped]')
  }

  hasPermissionPrompt(_content: string): boolean {
    return _content.includes('[permission?]')
  }

  hasQuestionPrompt(_content: string): boolean {
    return _content.includes('[question?]')
  }

  detectDetail(_content: string): StatusDetail {
    if (_content.includes('[thinking]')) return 'thinking'
    return null
  }

  getPatterns(): StatusPattern[] {
    return [
      { name: 'thinking', pattern: /\[thinking\]/, description: 'Test thinking' }
    ]
  }
}

/**
 * Mock adapter for a hypothetical 'test-cli' AI tool
 * This simulates what a real adapter package would look like
 */
class TestCliAdapter extends BaseAdapter {
  readonly type = 'test-cli'
  readonly displayName = 'Test CLI'
  readonly command = 'test-cli'

  protected readonly displayConfig: DisplayConfig = {
    icon: '🧪',
    statusBarColor: 'yellow',
    statusBarLabel: 'Test CLI'
  }

  protected readonly supportedFeatures: CliFeature[] = [
    'session-id',
    'system-prompt'
  ]

  protected readonly statusPatternProvider: IStatusPatternProvider = new TestCliPatterns()

  getSessionIdArg(): string | undefined {
    return '--session'
  }

  buildCommand(options: BuildCommandOptions): string {
    const args: string[] = [this.command, ...this.defaultArgs]

    if (options.sessionId) {
      args.push('--session', options.sessionId)
    }

    if (options.profile?.systemPrompt) {
      args.push('--prompt', `"${options.profile.systemPrompt}"`)
    }

    if (options.extraArgs) {
      args.push(...options.extraArgs)
    }

    return args.join(' ')
  }
}

describe('E2E: New Provider Integration', () => {
  beforeEach(() => {
    // Clear registry before each test to ensure clean state
    AdapterRegistry.clear()
  })

  it('demonstrates complete new provider integration flow', () => {
    // Step 1: Verify adapter doesn't exist yet
    expect(AdapterRegistry.has('test-cli')).toBe(false)
    expect(AdapterRegistry.tryGet('test-cli')).toBeUndefined()
    expect(AdapterRegistry.listTypes()).not.toContain('test-cli')

    // Step 2: Create and register the adapter (simulates import side-effect)
    const adapter = new TestCliAdapter()
    AdapterRegistry.register(adapter)

    // Step 3: Verify adapter is now available
    expect(AdapterRegistry.has('test-cli')).toBe(true)
    expect(AdapterRegistry.listTypes()).toContain('test-cli')

    // Step 4: Get adapter and verify it works
    const retrieved = AdapterRegistry.get('test-cli')
    expect(retrieved).toBe(adapter)
    expect(retrieved.type).toBe('test-cli')
    expect(retrieved.displayName).toBe('Test CLI')

    // Step 5: Verify getDisplayConfig() returns correct values
    const config = retrieved.getDisplayConfig()
    expect(config.icon).toBe('🧪')
    expect(config.statusBarColor).toBe('yellow')
    expect(config.statusBarLabel).toBe('Test CLI')

    // Step 6: Verify buildCommand() works
    const command = retrieved.buildCommand({
      sessionId: 'my-session',
      profile: {
        name: 'test',
        systemPrompt: 'You are helpful'
      },
      extraArgs: ['--verbose']
    })
    expect(command).toBe('test-cli --session my-session --prompt "You are helpful" --verbose')
  })

  it('proves import-only registration pattern works', () => {
    // This simulates what happens when you do:
    // import '@ist/adapters-test-cli'
    //
    // The adapter package's index.ts would contain:
    // import { AdapterRegistry } from '@ist/adapters-core'
    // import { TestCliAdapter } from './TestCliAdapter'
    // AdapterRegistry.register(new TestCliAdapter())

    // Before "import"
    expect(AdapterRegistry.has('test-cli')).toBe(false)

    // Simulate the side-effect import
    const simulateImport = () => {
      AdapterRegistry.register(new TestCliAdapter())
    }
    simulateImport()

    // After "import" - adapter is immediately available
    expect(AdapterRegistry.has('test-cli')).toBe(true)

    const adapter = AdapterRegistry.get('test-cli')
    expect(adapter.getDisplayConfig().icon).toBe('🧪')
  })

  it('supports multiple providers coexisting', () => {
    // Register multiple mock adapters
    AdapterRegistry.register(new TestCliAdapter())

    // Create another mock adapter
    class AnotherCliAdapter extends BaseAdapter {
      readonly type = 'another-cli'
      readonly displayName = 'Another CLI'
      readonly command = 'another'
      protected readonly displayConfig: DisplayConfig = {
        icon: '🔧',
        statusBarColor: 'green',
        statusBarLabel: 'Another'
      }
      protected readonly supportedFeatures: CliFeature[] = []
      protected readonly statusPatternProvider = new TestCliPatterns()
    }
    AdapterRegistry.register(new AnotherCliAdapter())

    // Both should be available
    expect(AdapterRegistry.listTypes()).toContain('test-cli')
    expect(AdapterRegistry.listTypes()).toContain('another-cli')
    expect(AdapterRegistry.listAll()).toHaveLength(2)

    // Each returns correct config
    expect(AdapterRegistry.getDisplayConfig('test-cli').icon).toBe('🧪')
    expect(AdapterRegistry.getDisplayConfig('another-cli').icon).toBe('🔧')
  })

  it('throws helpful error for unregistered adapter', () => {
    expect(() => AdapterRegistry.get('nonexistent')).toThrow(
      /Adapter 'nonexistent' not found/
    )
    expect(() => AdapterRegistry.get('nonexistent')).toThrow(
      /Did you import the adapter package/
    )
  })

  it('verifies feature support checking', () => {
    AdapterRegistry.register(new TestCliAdapter())
    const adapter = AdapterRegistry.get('test-cli')

    expect(adapter.supportsFeature('session-id')).toBe(true)
    expect(adapter.supportsFeature('system-prompt')).toBe(true)
    expect(adapter.supportsFeature('hooks')).toBe(false)
    expect(adapter.supportsFeature('mcp')).toBe(false)
  })

  it('verifies status pattern provider integration', () => {
    AdapterRegistry.register(new TestCliAdapter())
    const adapter = AdapterRegistry.get('test-cli')
    const patterns = adapter.getStatusPatternProvider()

    expect(patterns.cliType).toBe('test-cli')
    expect(patterns.isThinking('[thinking] processing...')).toBe(true)
    expect(patterns.isThinking('normal output')).toBe(false)
    expect((patterns as IExtendedPatternProvider).detectDetail('[thinking]')).toBe('thinking')
  })
})
