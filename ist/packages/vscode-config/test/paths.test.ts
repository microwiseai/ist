import { describe, expect, it } from 'vitest'
import { resolveUserSettingsPath } from '../src/paths.js'

const HOME = '/home/tester'

describe('resolveUserSettingsPath — platforms', () => {
  it('linux → ~/.config/Code/User/settings.json', () => {
    const p = resolveUserSettingsPath({ platform: 'linux', home: HOME, env: {} })
    expect(p).toBe('/home/tester/.config/Code/User/settings.json')
  })

  it('linux respects XDG_CONFIG_HOME', () => {
    const p = resolveUserSettingsPath({
      platform: 'linux',
      home: HOME,
      env: { XDG_CONFIG_HOME: '/xdg' },
    })
    expect(p).toBe('/xdg/Code/User/settings.json')
  })

  it('macOS → ~/Library/Application Support/Code/User/settings.json', () => {
    const p = resolveUserSettingsPath({ platform: 'darwin', home: HOME, env: {} })
    expect(p).toBe('/home/tester/Library/Application Support/Code/User/settings.json')
  })

  it('windows uses %APPDATA%', () => {
    const p = resolveUserSettingsPath({
      platform: 'win32',
      home: 'C:\\Users\\tester',
      env: { APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' },
    })
    expect(p).toContain('Code')
    expect(p).toContain('settings.json')
    expect(p).toContain('AppData')
  })

  it('windows falls back to home/AppData/Roaming when APPDATA absent', () => {
    const p = resolveUserSettingsPath({ platform: 'win32', home: 'C:\\Users\\tester', env: {} })
    expect(p).toContain('AppData')
    expect(p).toContain('Roaming')
  })
})

describe('resolveUserSettingsPath — variants', () => {
  it('code-insiders → "Code - Insiders"', () => {
    const p = resolveUserSettingsPath({
      platform: 'linux',
      home: HOME,
      env: {},
      variant: 'code-insiders',
    })
    expect(p).toBe('/home/tester/.config/Code - Insiders/User/settings.json')
  })

  it('vscodium → "VSCodium"', () => {
    const p = resolveUserSettingsPath({
      platform: 'linux',
      home: HOME,
      env: {},
      variant: 'vscodium',
    })
    expect(p).toBe('/home/tester/.config/VSCodium/User/settings.json')
  })

  it('explicit settingsPath bypasses resolution', () => {
    const p = resolveUserSettingsPath({ settingsPath: '/custom/settings.json', platform: 'win32' })
    expect(p).toBe('/custom/settings.json')
  })

  it('unknown variant throws', () => {
    expect(() =>
      resolveUserSettingsPath({ variant: 'nope' as never, home: HOME, platform: 'linux' }),
    ).toThrow(/Unknown VSCode variant/)
  })
})
