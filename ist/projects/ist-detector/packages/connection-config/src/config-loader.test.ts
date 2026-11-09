import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LOCAL_DEFAULTS, PRODUCTION_DEFAULTS } from './defaults.js'

// Store original env
const originalEnv = { ...process.env }

// The config path follows os.homedir(). Tests swap the process.env object, which
// the real os.homedir() never sees (it reads the OS environment), so route it
// through process.env.HOME to keep the real ~/.ist out of reach.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  const homedir = () => process.env.HOME ?? '/nonexistent'
  return { ...actual, homedir, default: { ...actual, homedir } }
})

describe('config-loader', () => {
  beforeEach(() => {
    // Reset env before each test
    process.env = { ...originalEnv }
    // Clear HOME to avoid loading real config
    process.env.HOME = '/nonexistent'
    vi.resetModules()
  })

  afterEach(() => {
    process.env = originalEnv
  })

  describe('getProvider', () => {
    it('returns singleton provider', async () => {
      process.env.IST_MODE = 'production'
      const { getProvider, resetProvider } = await import('./config-loader.js')
      resetProvider()

      const provider1 = getProvider()
      const provider2 = getProvider()

      expect(provider1).toBe(provider2)
    })

    it('defaults to production when no mode can be determined, and prints nothing', async () => {
      delete process.env.IST_MODE
      delete process.env.DETECTION_SERVER
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const { getProvider, getConfig, resetProvider } = await import('./config-loader.js')
      resetProvider()

      // No IST_MODE, no config (HOME=/nonexistent), no localhost DETECTION_SERVER.
      expect(getProvider().getMode()).toBe('production')
      expect(getConfig().detectionServer).toBe(PRODUCTION_DEFAULTS.detectionServer)
      expect(warn).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
      expect(log).not.toHaveBeenCalled()
      vi.restoreAllMocks()
    })
  })

  describe('mode priority: IST_MODE > config mode > localhost DETECTION_SERVER > production', () => {
    let home: string

    beforeEach(() => {
      delete process.env.IST_MODE
      delete process.env.DETECTION_SERVER
      home = mkdtempSync(join(tmpdir(), 'cc-mode-'))
      process.env.HOME = home
    })
    afterEach(() => { rmSync(home, { recursive: true, force: true }) })

    const writeConfig = (cfg: object): void => {
      mkdirSync(join(home, '.ist'), { recursive: true })
      writeFileSync(join(home, '.ist', 'config.json'), JSON.stringify(cfg))
    }
    const detected = async (): Promise<string> => {
      const { getProvider, resetProvider } = await import('./config-loader.js')
      resetProvider()
      return getProvider().getMode()
    }

    it('IST_MODE beats the default', async () => {
      process.env.IST_MODE = 'staging'
      expect(await detected()).toBe('staging')
    })

    it('config mode beats the default', async () => {
      writeConfig({ mode: 'staging' })
      expect(await detected()).toBe('staging')
    })

    it('a localhost DETECTION_SERVER beats the default', async () => {
      process.env.DETECTION_SERVER = 'ws://localhost:3456/ws'
      expect(await detected()).toBe('local')
    })

    it('a config without mode gets the default too', async () => {
      writeConfig({ mirrors: [] })
      expect(await detected()).toBe('production')
    })

    it('a non-localhost DETECTION_SERVER does not choose a mode: production, with that server', async () => {
      process.env.DETECTION_SERVER = 'wss://example.test/ws'
      const { getConfig, resetProvider } = await import('./config-loader.js')
      resetProvider()
      expect(getConfig().mode).toBe('production')
      expect(getConfig().detectionServer).toBe('wss://example.test/ws')
    })

    it('IST_MODE beats config mode, config mode beats localhost', async () => {
      writeConfig({ mode: 'staging' })
      process.env.DETECTION_SERVER = 'ws://localhost:3456/ws'
      expect(await detected()).toBe('staging')
      process.env.IST_MODE = 'dev-local'
      expect(await detected()).toBe('dev-local')
    })
  })

  describe('invalid mode values are not the default case (unchanged)', () => {
    it('createProvider still throws', async () => {
      const { createProvider } = await import('./providers.js')
      // @ts-expect-error Testing invalid mode
      expect(() => createProvider('invalid')).toThrow(/Unknown mode "invalid"/)
    })

    it('setMode with an invalid value still throws', async () => {
      const { setMode } = await import('./config-loader.js')
      // @ts-expect-error Testing invalid mode
      expect(() => setMode('invalid')).toThrow(/Unknown mode "invalid"/)
    })

    it('an invalid IST_MODE keeps its warning and production fallback (normalizeMode never threw)', async () => {
      process.env.IST_MODE = 'invalid'
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { getProvider, resetProvider } = await import('./config-loader.js')
      resetProvider()
      expect(getProvider().getMode()).toBe('production')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Unknown mode "invalid"'))
      vi.restoreAllMocks()
    })
  })

  describe('setMode', () => {
    it('sets mode to local', async () => {
      const { setMode, getProvider } = await import('./config-loader.js')

      setMode('local')

      expect(getProvider().getMode()).toBe('local')
    })

    it('sets mode to production', async () => {
      const { setMode, getProvider } = await import('./config-loader.js')

      setMode('production')

      expect(getProvider().getMode()).toBe('production')
    })

    it('sets mode to dev-local', async () => {
      const { setMode, getProvider } = await import('./config-loader.js')

      setMode('dev-local')

      expect(getProvider().getMode()).toBe('dev-local')
    })

    it('sets mode to staging', async () => {
      const { setMode, getProvider } = await import('./config-loader.js')

      setMode('staging')

      expect(getProvider().getMode()).toBe('staging')
    })

    it('returns the new provider', async () => {
      const { setMode } = await import('./config-loader.js')

      const provider = setMode('local')

      expect(provider.getMode()).toBe('local')
    })
  })

  describe('resetProvider', () => {
    it('clears cached provider', async () => {
      const { getProvider, resetProvider, setMode } = await import('./config-loader.js')

      setMode('local')
      expect(getProvider().getMode()).toBe('local')

      resetProvider()
      // After reset, it re-detects mode. With no env/config: the production default.
      delete process.env.IST_MODE
      delete process.env.DETECTION_SERVER
      expect(getProvider().getMode()).toBe('production')
    })
  })

  describe('getConfig', () => {
    it('returns full config with mode', async () => {
      const { getConfig, setMode } = await import('./config-loader.js')

      setMode('local')
      const config = getConfig()

      expect(config.mode).toBe('local')
      expect(config.isDevelopment).toBe(true)
      expect(config.detectionServer).toBe(LOCAL_DEFAULTS.detectionServer)
    })

    it('isDevelopment is true for local mode', async () => {
      const { getConfig, setMode } = await import('./config-loader.js')

      setMode('local')

      expect(getConfig().isDevelopment).toBe(true)
    })

    it('isDevelopment is true for dev-local mode', async () => {
      const { getConfig, setMode } = await import('./config-loader.js')

      setMode('dev-local')

      expect(getConfig().isDevelopment).toBe(true)
    })

    it('isDevelopment is false for production mode', async () => {
      const { getConfig, setMode } = await import('./config-loader.js')

      setMode('production')

      expect(getConfig().isDevelopment).toBe(false)
    })

    it('isDevelopment is false for staging mode', async () => {
      const { getConfig, setMode } = await import('./config-loader.js')

      setMode('staging')

      expect(getConfig().isDevelopment).toBe(false)
    })
  })

  describe('environment variable detection', () => {
    it('respects IST_MODE=local', async () => {
      process.env.IST_MODE = 'local'

      const { getProvider, resetProvider } = await import('./config-loader.js')
      resetProvider()

      expect(getProvider().getMode()).toBe('local')
    })

    it('respects IST_MODE=production', async () => {
      process.env.IST_MODE = 'production'

      const { getProvider, resetProvider } = await import('./config-loader.js')
      resetProvider()

      expect(getProvider().getMode()).toBe('production')
    })

    it('respects IST_MODE=dev-local', async () => {
      process.env.IST_MODE = 'dev-local'

      const { getProvider, resetProvider } = await import('./config-loader.js')
      resetProvider()

      expect(getProvider().getMode()).toBe('dev-local')
    })

    it('respects IST_MODE=staging', async () => {
      process.env.IST_MODE = 'staging'

      const { getProvider, resetProvider } = await import('./config-loader.js')
      resetProvider()

      expect(getProvider().getMode()).toBe('staging')
    })

    it('maps IST_MODE=saas to production (backward compat)', async () => {
      process.env.IST_MODE = 'saas'

      const { getProvider, resetProvider } = await import('./config-loader.js')
      resetProvider()

      expect(getProvider().getMode()).toBe('production')
    })

    it('uses endpoint from DETECTION_SERVER env var', async () => {
      // A non-localhost endpoint override does not imply a mode; set the mode
      // explicitly, then verify the override is applied.
      process.env.IST_MODE = 'production'
      process.env.DETECTION_SERVER = 'ws://custom:9999'

      const { getProvider, resetProvider } = await import('./config-loader.js')
      resetProvider()

      expect(getProvider().getEndpoint('detectionServer')).toBe('ws://custom:9999')
    })

    it('auto-detects local mode from localhost in DETECTION_SERVER', async () => {
      process.env.DETECTION_SERVER = 'ws://localhost:3100'

      const { getProvider, resetProvider } = await import('./config-loader.js')
      resetProvider()

      expect(getProvider().getMode()).toBe('local')
    })
  })
})
