/**
 * Self-registration contract (design 10 §5.2 (a)): @ist/cli-host-claude uses
 * registerDefault — it fills an empty 'claude' slot, never overwrites one.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { CliHostRegistry, resetForTests, BaseCliHost } from '@ist/cli-host-core'
import type { CliFeature, DisplayConfig } from '@ist/cli-host-core'

/** Stand-in for a legacy superset (e.g. @ist/adapters-claude's ClaudeAdapter). */
class OtherClaude extends BaseCliHost {
  readonly type = 'claude'
  readonly displayName = 'Other'
  readonly command = 'other'
  protected readonly displayConfig: DisplayConfig = { icon: 'O', statusBarColor: 'red', statusBarLabel: 'Other' }
  protected readonly supportedFeatures: CliFeature[] = []
}

describe('ClaudeCliHost self-registration', () => {
  beforeEach(() => {
    resetForTests()
    vi.resetModules()
  })

  it('import registers ClaudeCliHost as the default for "claude"', async () => {
    const mod = await import('../index')
    const h = CliHostRegistry.get('claude')
    expect(h).toBeInstanceOf(mod.ClaudeCliHost)
    expect(h.type).toBe('claude')
    expect(CliHostRegistry.listTypes()).toContain('claude')
  })

  it('does NOT overwrite a host registered earlier with register()', async () => {
    const other = new OtherClaude()
    CliHostRegistry.register(other)
    const mod = await import('../index')
    expect(CliHostRegistry.get('claude')).toBe(other)
    expect(CliHostRegistry.registerDefault(new mod.ClaudeCliHost())).toBe(false)
    expect(CliHostRegistry.get('claude')).toBe(other)
  })

  it('an explicit register() after import replaces the default', async () => {
    await import('../index')
    const other = new OtherClaude()
    CliHostRegistry.register(other)
    expect(CliHostRegistry.get('claude')).toBe(other)
  })

  it('registerDefault returns true on an empty slot', async () => {
    const mod = await import('../ClaudeCliHost')
    expect(CliHostRegistry.registerDefault(new mod.ClaudeCliHost())).toBe(true)
  })
})
