/**
 * Self-registration contract (design 10 §5.2 (a)): cli-host-copilot registers
 * with registerDefault — present after import, never overwrites.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { CliHostRegistry, resetForTests } from '@ist/cli-host-core'
import { CopilotCliHost } from '../CopilotCliHost'

describe('cli-host-copilot registration', () => {
  beforeEach(() => {
    resetForTests()
    vi.resetModules()
  })

  it('import registers CopilotCliHost as the copilot host', async () => {
    const mod = await import('../index')
    const h = CliHostRegistry.get('copilot')
    expect(h).toBeInstanceOf(mod.CopilotCliHost)
    expect(CliHostRegistry.listTypes()).toContain('copilot')
  })

  it('does not overwrite a superset registered first (registerDefault → false)', async () => {
    class Superset extends CopilotCliHost {
      readonly extra = true
    }
    const sup = new Superset()
    CliHostRegistry.register(sup)
    await import('../index')
    expect(CliHostRegistry.get('copilot')).toBe(sup)
    expect(CliHostRegistry.registerDefault(new CopilotCliHost())).toBe(false)
    expect(CliHostRegistry.get('copilot')).toBe(sup)
  })

  it('explicit register() replaces the default without warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await import('../index')
    const sup = new CopilotCliHost()
    CliHostRegistry.register(sup)
    expect(CliHostRegistry.get('copilot')).toBe(sup)
    expect(warn).not.toHaveBeenCalled()
    expect(CliHostRegistry.diagnostics().duplicatesDetected).toEqual([])
    warn.mockRestore()
  })
})
