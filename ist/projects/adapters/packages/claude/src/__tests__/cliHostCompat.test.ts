/**
 * Compatibility-wrapper contract (design 10 §5.2 (a)) with the REAL packages:
 * @ist/cli-host-claude registers its plain host via registerDefault, this
 * package registers the legacy superset via register → ClaudeAdapter wins in
 * every import order, with no duplicate-core warning.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as adaptersCore from '@ist/adapters-core'
import { ClaudePatterns } from '@ist/patterns-claude'

type Mods = { core: typeof adaptersCore; ClaudeAdapter: new () => unknown }

let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  adaptersCore.resetForTests()
  vi.resetModules()
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => warn.mockRestore())

async function importAdapters(): Promise<Mods> {
  const mod = await import('../index')
  const core = await import('@ist/adapters-core')
  return { core, ClaudeAdapter: mod.ClaudeAdapter }
}
async function importCliHost(): Promise<void> {
  await import('@ist/cli-host-claude')
}

async function expectLegacySuperset({ core, ClaudeAdapter }: Mods): Promise<void> {
  const a = core.getLegacyAdapter('claude')
  expect(a).toBeInstanceOf(ClaudeAdapter)
  expect(core.isLegacyAdapter(a)).toBe(true)
  // legacy members work
  expect(a.getStatusPatternProvider()).toBeInstanceOf(ClaudePatterns)
  expect(a.getStartupPromptHandlers!()).toEqual([])
  // launch/display intact through the cli-host view (same object)
  const { CliHostRegistry } = await import('@ist/cli-host-core')
  expect(CliHostRegistry.get('claude')).toBe(a)
  const argv = CliHostRegistry.get('claude').buildArgs!({ sessionId: 's' })
  expect(argv.slice(0, 3)).toEqual(['claude', '--session-id', 's'])
  // cli-host-claude >= 0.1.2: one --settings carrying the default session env
  expect(argv.filter((x: string) => x === '--settings')).toHaveLength(1)
  if (process.platform !== 'win32') {
    expect(JSON.parse(argv[argv.indexOf('--settings') + 1]).env).toMatchObject({
      CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1',
      CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1'
    })
  }
  expect(CliHostRegistry.getDisplayConfig('claude').icon).toBe('✽')
  // one registry, no duplicate-core warnings
  expect(core.AdapterRegistry.diagnostics().duplicatesDetected).toEqual([])
  expect(warn).not.toHaveBeenCalled()
}

describe('registration order — legacy ClaudeAdapter always wins', () => {
  it('adapters-claude imported alone', async () => {
    await expectLegacySuperset(await importAdapters())
  })

  it('cli-host-claude first, then adapters-claude', async () => {
    await importCliHost()
    await expectLegacySuperset(await importAdapters())
  })

  it('adapters-claude first, then cli-host-claude (REVERSED — must not shadow)', async () => {
    const mods = await importAdapters()
    // fresh module copy → cli-host-claude's registerDefault runs again after us
    vi.resetModules()
    await importCliHost()
    const { ClaudeCliHost } = await import('@ist/cli-host-claude')
    expect(mods.core.CliHostRegistry.registerDefault(new ClaudeCliHost())).toBe(false)
    await expectLegacySuperset(mods)
  })
})
