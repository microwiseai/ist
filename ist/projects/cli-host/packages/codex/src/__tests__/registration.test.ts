/**
 * Self-registration contract (design 10 §5.2 (a)): @ist/cli-host-codex uses
 * registerDefault — it fills an empty 'codex' slot, never overwrites one.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { CliHostRegistry, resetForTests, BaseCliHost } from '@ist/cli-host-core'
import type { CliFeature, DisplayConfig } from '@ist/cli-host-core'

/** Stand-in for a legacy superset (e.g. @ist/adapters-codex's CodexAdapter). */
class OtherCodex extends BaseCliHost {
  readonly type = 'codex'
  readonly displayName = 'Other'
  readonly command = 'other'
  protected readonly displayConfig: DisplayConfig = { icon: 'O', statusBarColor: 'red', statusBarLabel: 'Other' }
  protected readonly supportedFeatures: CliFeature[] = []
}

describe('CodexCliHost self-registration', () => {
  beforeEach(() => {
    resetForTests()
    vi.resetModules()
  })

  it('import registers CodexCliHost as the default for "codex"', async () => {
    const mod = await import('../index')
    const h = CliHostRegistry.get('codex')
    expect(h).toBeInstanceOf(mod.CodexCliHost)
    expect(h.type).toBe('codex')
    expect(CliHostRegistry.listTypes()).toContain('codex')
  })

  it('does NOT overwrite a host registered earlier with register()', async () => {
    const other = new OtherCodex()
    CliHostRegistry.register(other)
    const mod = await import('../index')
    expect(CliHostRegistry.get('codex')).toBe(other)
    expect(CliHostRegistry.registerDefault(new mod.CodexCliHost())).toBe(false)
    expect(CliHostRegistry.get('codex')).toBe(other)
  })

  it('an explicit register() after import replaces the default', async () => {
    await import('../index')
    const other = new OtherCodex()
    CliHostRegistry.register(other)
    expect(CliHostRegistry.get('codex')).toBe(other)
  })

  it('registerDefault returns true on an empty slot', async () => {
    const mod = await import('../CodexCliHost')
    expect(CliHostRegistry.registerDefault(new mod.CodexCliHost())).toBe(true)
  })
})
