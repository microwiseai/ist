/**
 * Surface behavior — VSCodeSurface (runtime channel + provisioning store), NoopSurface, slots, and
 * pickSessionSurface routing. No live VSCode: the channel is a fake recorder, the store is memory.
 */
import { describe, it, expect } from 'vitest'
import {
  VSCodeSurface,
  NoopSurface,
  SeparateUISurface,
  JetBrainsSurface,
  MemorySettingsStore,
  listProfileLabels,
  pickSessionSurface,
  SurfaceFeatureUnsupportedError,
  type VSCodeCommandChannel,
  type VSCodeDetection,
} from '../src/index.js'

const HIGH: VSCodeDetection = {
  isVSCode: true,
  confidence: 'high',
  runningInIntegratedTerminal: true,
  vscodeInstalled: true,
  signals: {},
}
const LOW: VSCodeDetection = {
  isVSCode: true,
  confidence: 'low',
  runningInIntegratedTerminal: false,
  vscodeInstalled: true,
  signals: {},
}

function fakeChannel() {
  const renamed: string[] = []
  let terminals = [
    { name: 'pwsh', active: true, index: 0 },
  ]
  const channel: VSCodeCommandChannel = {
    async renameActiveTerminal(name) {
      renamed.push(name)
      terminals = terminals.map((t) => (t.active ? { ...t, name } : t))
    },
    async listTerminals() {
      return terminals
    },
  }
  return { channel, renamed, setTerminals: (t: typeof terminals) => (terminals = t) }
}

describe('VSCodeSurface — runtime (Terminal: Rename → overrideName)', () => {
  it('setLabel (default method) renames the active terminal via the channel', async () => {
    const { channel, renamed } = fakeChannel()
    const s = new VSCodeSurface({ channel, detection: HIGH, platform: 'linux' })
    await s.setLabel('claude-main', 'isesh-claude-main')
    expect(renamed).toEqual(['isesh-claude-main'])
  })

  it('listSurface maps VSCode terminals to SurfaceEntry[]', async () => {
    const { channel, setTerminals } = fakeChannel()
    setTerminals([
      { name: 'isesh-claude-main', active: true, index: 0 },
      { name: 'isesh-worker-a', active: false, index: 1 },
    ])
    const s = new VSCodeSurface({ channel, detection: HIGH, platform: 'linux' })
    expect(await s.listSurface()).toEqual([
      { id: '0', label: 'isesh-claude-main', active: true },
      { id: '1', label: 'isesh-worker-a', active: false },
    ])
  })

  it('supportsFeature: live-update true only with channel + integrated terminal', async () => {
    const { channel } = fakeChannel()
    const live = new VSCodeSurface({ channel, detection: HIGH, platform: 'linux' })
    expect(live.supportsFeature('live-update')).toBe(true)
    expect(live.supportsFeature('set-label')).toBe(true)

    // channel present but only 'low' confidence (not in integrated terminal) → no live-update
    const lowConf = new VSCodeSurface({ channel, detection: LOW, platform: 'linux' })
    expect(lowConf.supportsFeature('live-update')).toBe(false)
  })

  it('runtime method without a channel throws (transparent, no silent no-op)', async () => {
    const s = new VSCodeSurface({ settings: new MemorySettingsStore(), detection: LOW, platform: 'linux' })
    await expect(s.setLabel('x', 'isesh-x', { method: 'runtime' })).rejects.toBeInstanceOf(
      SurfaceFeatureUnsupportedError
    )
  })
})

describe('VSCodeSurface — provisioning (settings.json profiles key=label)', () => {
  it('setLabel writes terminal.integrated.profiles.<platform>[label]', async () => {
    const store = new MemorySettingsStore()
    const s = new VSCodeSurface({ settings: store, detection: LOW, platform: 'win32' })
    await s.setLabel('claude-main', 'isesh-claude-main', { method: 'provision' })
    const profiles = store.data['terminal.integrated.profiles.windows'] as Record<string, unknown>
    expect(Object.keys(profiles)).toContain('isesh-claude-main')
    expect(profiles['isesh-claude-main']).toEqual({ path: 'powershell.exe', icon: 'terminal' })
    expect(store.data['terminal.integrated.tabs.enabled']).toBe(true)
  })

  it('listSurface (no channel) enumerates profile label keys', async () => {
    const store = new MemorySettingsStore()
    const s = new VSCodeSurface({ settings: store, detection: LOW, platform: 'linux' })
    await s.setLabel('a', 'isesh-a', { method: 'provision' })
    await s.setLabel('b', 'isesh-b', { method: 'provision' })
    const labels = (await s.listSurface()).map((e) => e.label)
    expect(labels).toEqual(['isesh-a', 'isesh-b'])
    expect(listProfileLabels(store.data, 'linux')).toEqual(['isesh-a', 'isesh-b'])
  })
})

describe('NoopSurface — transparent unsupported, no fallback', () => {
  it('setLabel throws SurfaceFeatureUnsupportedError; listSurface returns []', async () => {
    const s = new NoopSurface()
    expect(await s.isAvailable()).toBe(false)
    expect(s.supportsFeature('set-label')).toBe(false)
    await expect(s.setLabel('x', 'y')).rejects.toBeInstanceOf(SurfaceFeatureUnsupportedError)
    expect(await s.listSurface()).toEqual([])
  })
})

describe('extension slots — unimplemented, throw on op', () => {
  it('SeparateUISurface and a JetBrains slot are unavailable and throw', async () => {
    for (const s of [new SeparateUISurface(), JetBrainsSurface()]) {
      expect(await s.isAvailable()).toBe(false)
      expect(s.supportsFeature('set-label')).toBe(false)
      await expect(s.setLabel('x', 'y')).rejects.toBeInstanceOf(SurfaceFeatureUnsupportedError)
      await expect(s.listSurface()).rejects.toBeInstanceOf(SurfaceFeatureUnsupportedError)
    }
  })
})

describe('pickSessionSurface — env router (no fallback chain)', () => {
  it('VSCode detection → VSCodeSurface (channel forwarded)', () => {
    const { channel } = fakeChannel()
    const surface = pickSessionSurface({ detection: HIGH, channel })
    expect(surface.type).toBe('vscode')
  })

  it('clean env → NoopSurface', () => {
    const surface = pickSessionSurface({ env: { TERM_PROGRAM: 'xterm' }, platform: 'linux' })
    expect(surface.type).toBe('noop')
  })

  it('does NOT auto-route SeparateUISurface (opt-in only)', () => {
    const surface = pickSessionSurface({ env: {}, platform: 'linux' })
    expect(surface.type).not.toBe('separate-ui')
  })
})
