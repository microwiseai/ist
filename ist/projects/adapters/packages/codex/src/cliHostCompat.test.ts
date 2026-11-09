/**
 * Compatibility-wrapper contract (design 10 §5.2 (a)) with the REAL packages:
 * @ist/cli-host-codex registers its plain host via registerDefault, this
 * package registers the legacy superset via register → CodexAdapter wins in
 * every import order, with no duplicate-core warning.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import os from 'node:os'
import path from 'node:path'
import * as adaptersCore from '@ist/adapters-core'

type Mods = { core: typeof adaptersCore; CodexAdapter: new () => unknown }

let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  adaptersCore.resetForTests()
  vi.resetModules()
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => warn.mockRestore())

async function importAdapters(): Promise<Mods> {
  const mod = await import('./index')
  const core = await import('@ist/adapters-core')
  return { core, CodexAdapter: mod.CodexAdapter }
}
async function importCliHost(): Promise<void> {
  await import('@ist/cli-host-codex')
}

async function expectLegacySuperset({ core, CodexAdapter }: Mods): Promise<void> {
  const a = core.getLegacyAdapter('codex')
  expect(a).toBeInstanceOf(CodexAdapter)
  expect(core.isLegacyAdapter(a)).toBe(true)
  // legacy members work
  const p = a.getStatusPatternProvider()
  expect(p.cliType).toBe('codex')
  expect(p.hasPermissionPrompt('Press enter to confirm or esc to cancel')).toBe(true)
  expect(a.getStartupPromptHandlers!()).toHaveLength(4)
  expect(a.getApprovalKeys!().yes).toEqual({ keys: 'y', sendEnter: false })
  // launch/display intact through the cli-host view (same object)
  const { CliHostRegistry } = await import('@ist/cli-host-core')
  expect(CliHostRegistry.get('codex')).toBe(a)
  expect(CliHostRegistry.get('codex').buildArgs!({ profile: { name: 'p', permissionMode: 'bypassPermissions' } }))
    .toEqual(expect.arrayContaining(['--no-daemon', '--ask-for-approval', 'never']))
  expect(CliHostRegistry.get('codex').buildArgs!({})).toContain(path.join(os.homedir(), '.ist'))
  expect(CliHostRegistry.getDisplayConfig('codex').icon).toBe('◇')
  // one registry, no duplicate-core warnings
  expect(core.AdapterRegistry.diagnostics().duplicatesDetected).toEqual([])
  expect(warn).not.toHaveBeenCalled()
}

describe('registration order — legacy CodexAdapter always wins', () => {
  it('adapters-codex imported alone', async () => {
    await expectLegacySuperset(await importAdapters())
  })

  it('cli-host-codex first, then adapters-codex', async () => {
    await importCliHost()
    await expectLegacySuperset(await importAdapters())
  })

  it('adapters-codex first, then cli-host-codex (REVERSED — must not shadow)', async () => {
    const mods = await importAdapters()
    // fresh module copy → cli-host-codex's registerDefault runs again after us
    vi.resetModules()
    await importCliHost()
    const { CodexCliHost } = await import('@ist/cli-host-codex')
    expect(mods.core.CliHostRegistry.registerDefault(new CodexCliHost())).toBe(false)
    await expectLegacySuperset(mods)
  })
})
