/**
 * Compatibility-wrapper contract (design 10 §5.2 (a), MIGRATION-per-cli.md §3):
 * whatever the import order of @ist/cli-host-copilot and @ist/adapters-copilot,
 * the legacy superset (CopilotAdapter) is what the registry hands out, with no
 * duplicate warning.
 *
 * - cli-host-copilot is loaded through Node's require with its cache entry
 *   dropped, so every "import" really re-runs its registerDefault side effect.
 * - adapters-copilot (this package's src/index) is re-evaluated via
 *   vi.resetModules() + dynamic import.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import { AdapterRegistry, getLegacyAdapter, isLegacyAdapter, resetForTests } from '@ist/adapters-core'
import { CliHostRegistry } from '@ist/cli-host-core'

const req = createRequire(__filename)

/** Fresh side-effect import of @ist/cli-host-copilot (re-runs registerDefault). */
function importCliHost(): { CopilotCliHost: new () => unknown } {
  const p = req.resolve('@ist/cli-host-copilot')
  delete req.cache[p]
  return req(p)
}

/** Fresh side-effect import of @ist/adapters-copilot (src/index). */
async function importAdapters(): Promise<typeof import('./index')> {
  vi.resetModules()
  return import('./index')
}

let warn: ReturnType<typeof vi.spyOn>

function expectLegacySuperset(mod: typeof import('./index')): void {
  const a = getLegacyAdapter('copilot')
  expect(a).toBeInstanceOf(mod.CopilotAdapter)
  expect(isLegacyAdapter(CliHostRegistry.get('copilot'))).toBe(true)
  expect(CliHostRegistry.get('copilot')).toBe(a)
  // legacy members work
  const p = a.getStatusPatternProvider()
  expect(p.cliType).toBe('copilot')
  expect(p.isThinking('Thinking...\nEsc to cancel')).toBe(true)
  expect(a.getApprovalKeys!().yes).toEqual({ keys: 'Enter', sendEnter: false })
  expect(a.getStartupPromptHandlers!()).toHaveLength(1)
  // launch/display intact through the cli-host view
  expect(CliHostRegistry.get('copilot').buildCommand({ sessionId: 's' })).toBe('copilot --session-id s')
  expect(CliHostRegistry.getDisplayConfig('copilot').icon).toBe('❖')
  // no duplicate registrants, no warning
  expect(AdapterRegistry.diagnostics().duplicatesDetected).toEqual([])
  expect(warn).not.toHaveBeenCalled()
}

describe('registration order — legacy superset always wins', () => {
  beforeEach(() => {
    resetForTests()
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => warn.mockRestore())

  it('adapters-copilot imported alone', async () => {
    const mod = await importAdapters()
    expectLegacySuperset(mod)
  })

  it('cli-host-copilot first, then adapters-copilot', async () => {
    const ch = importCliHost()
    expect(CliHostRegistry.get('copilot')).toBeInstanceOf(ch.CopilotCliHost)
    expect(isLegacyAdapter(CliHostRegistry.get('copilot'))).toBe(false)
    const mod = await importAdapters()
    expectLegacySuperset(mod)
  })

  it('adapters-copilot first, then cli-host-copilot (REVERSED — must not shadow)', async () => {
    const mod = await importAdapters()
    importCliHost()
    importCliHost()
    expectLegacySuperset(mod)
  })
})
