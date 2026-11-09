/**
 * Compatibility-wrapper contract (design 10 §5.2 (a), MIGRATION-per-cli.md §3):
 * whatever the import order of @ist/cli-host-agy and @ist/adapters-agy, the
 * legacy superset (AgyAdapter) is what the registry hands out, with no
 * duplicate warning.
 *
 * - cli-host-agy is loaded through Node's require with its cache entry
 *   dropped, so every "import" really re-runs its registerDefault side effect.
 * - adapters-agy (this package's src/index) is re-evaluated via
 *   vi.resetModules() + dynamic import.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'node:module'
import { AdapterRegistry, getLegacyAdapter, isLegacyAdapter, resetForTests } from '@ist/adapters-core'
import { CliHostRegistry } from '@ist/cli-host-core'

const req = createRequire(__filename)

/** Fresh side-effect import of @ist/cli-host-agy (re-runs registerDefault). */
function importCliHost(): { AgyCliHost: new () => unknown } {
  const p = req.resolve('@ist/cli-host-agy')
  delete req.cache[p]
  return req(p)
}

/** Fresh side-effect import of @ist/adapters-agy (src/index). */
async function importAdapters(): Promise<typeof import('./index')> {
  vi.resetModules()
  return import('./index')
}

let warn: ReturnType<typeof vi.spyOn>

const PERMISSION_FRAME = [
  'Requesting permission for:',
  '   echo hi',
  'Run this command?',
  '> 1. Yes, run command',
  '  4. No, cancel'
].join('\n')

function expectLegacySuperset(mod: typeof import('./index')): void {
  const a = getLegacyAdapter('agy')
  expect(a).toBeInstanceOf(mod.AgyAdapter)
  expect(isLegacyAdapter(CliHostRegistry.get('agy'))).toBe(true)
  expect(CliHostRegistry.get('agy')).toBe(a)
  // legacy members work
  const p = a.getStatusPatternProvider()
  expect(p.cliType).toBe('agy')
  expect(p.hasPermissionPrompt(PERMISSION_FRAME)).toBe(true)
  expect(a.getApprovalKeys!(PERMISSION_FRAME).yes).toEqual({ keys: '1', sendEnter: true })
  expect(a.getStartupPromptHandlers!()).toHaveLength(1)
  // launch/display intact through the cli-host view
  expect(CliHostRegistry.get('agy').buildArgs!({ sessionId: 's' })).toEqual(['agy', '--settings', '{"altScreenMode":"never"}', '--conversation', 's'])
  expect(CliHostRegistry.getDisplayConfig('agy').icon).toBe('△')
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

  it('adapters-agy imported alone', async () => {
    const mod = await importAdapters()
    expectLegacySuperset(mod)
  })

  it('cli-host-agy first, then adapters-agy', async () => {
    const ch = importCliHost()
    expect(CliHostRegistry.get('agy')).toBeInstanceOf(ch.AgyCliHost)
    expect(isLegacyAdapter(CliHostRegistry.get('agy'))).toBe(false)
    const mod = await importAdapters()
    expectLegacySuperset(mod)
  })

  it('adapters-agy first, then cli-host-agy (REVERSED — must not shadow)', async () => {
    const mod = await importAdapters()
    importCliHost()
    importCliHost()
    expectLegacySuperset(mod)
  })
})
