/**
 * Self-registration contract (design 10 §5.2 (a)): cli-host-agy registers
 * with registerDefault — present after import, never overwrites.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { CliHostRegistry, resetForTests } from '@ist/cli-host-core'
import { AgyCliHost } from '../AgyCliHost'

describe('cli-host-agy registration', () => {
  beforeEach(() => {
    resetForTests()
    vi.resetModules()
  })

  it('import registers AgyCliHost as the agy host', async () => {
    const mod = await import('../index')
    const h = CliHostRegistry.get('agy')
    expect(h).toBeInstanceOf(mod.AgyCliHost)
    expect(CliHostRegistry.listTypes()).toContain('agy')
  })

  it('does not overwrite a superset registered first (registerDefault → false)', async () => {
    class Superset extends AgyCliHost {
      readonly extra = true
    }
    const sup = new Superset()
    CliHostRegistry.register(sup)
    await import('../index')
    expect(CliHostRegistry.get('agy')).toBe(sup)
    expect(CliHostRegistry.registerDefault(new AgyCliHost())).toBe(false)
    expect(CliHostRegistry.get('agy')).toBe(sup)
  })

  it('explicit register() replaces the default without warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await import('../index')
    const sup = new AgyCliHost()
    CliHostRegistry.register(sup)
    expect(CliHostRegistry.get('agy')).toBe(sup)
    expect(warn).not.toHaveBeenCalled()
    expect(CliHostRegistry.diagnostics().duplicatesDetected).toEqual([])
    warn.mockRestore()
  })
})
