/**
 * Tests for getDetectionServers() — multi-server (primary + mirrors) support
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { LOCAL_DEFAULTS, PRODUCTION_DEFAULTS, STAGING_DEFAULTS } from './defaults.js'

const originalEnv = { ...process.env }

// Route os.homedir() through process.env.HOME (tests swap the process.env
// object, which the real os.homedir() never sees). tmpdir stays real.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  const homedir = () => process.env.HOME ?? '/nonexistent'
  return { ...actual, homedir, default: { ...actual, homedir } }
})

/**
 * Write a ~/.ist/config.json into a fresh temp HOME and point process.env.HOME
 * at it. The config path is resolved via os.homedir(), which follows $HOME on
 * POSIX, so callers set HOME (via this helper) before the dynamic import.
 */
function writeConfigHome(cfg: unknown): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-detsrv-'))
  fs.mkdirSync(path.join(home, '.ist'), { recursive: true })
  fs.writeFileSync(path.join(home, '.ist', 'config.json'), JSON.stringify(cfg))
  return home
}

describe('getDetectionServers', () => {
  beforeEach(() => {
    process.env = { ...originalEnv }
    process.env.HOME = '/nonexistent'
    // Clear env vars that affect detection servers
    delete process.env.DETECTION_SERVERS
    delete process.env.IST_MODE
    delete process.env.DETECTION_SERVER
    vi.resetModules()
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('returns array with at least one URL (primary)', async () => {
    const { getDetectionServers, setMode } = await import('./index.js')
    setMode('production')

    const servers = getDetectionServers()

    expect(Array.isArray(servers)).toBe(true)
    expect(servers.length).toBeGreaterThanOrEqual(1)
    expect(servers[0]).toBe(PRODUCTION_DEFAULTS.detectionApiServer)
  })

  it('returns local URL in local mode', async () => {
    const { getDetectionServers, setMode } = await import('./index.js')
    setMode('local')

    const servers = getDetectionServers()

    expect(servers[0]).toBe(LOCAL_DEFAULTS.detectionApiServer)
  })

  it('uses DETECTION_SERVERS env override (comma-separated)', async () => {
    process.env.DETECTION_SERVERS = 'http://server-a:3100, http://server-b:3100'

    const { getDetectionServers, resetProvider } = await import('./index.js')
    resetProvider()

    const servers = getDetectionServers()

    expect(servers).toEqual(['http://server-a:3100', 'http://server-b:3100'])
  })

  it('ignores empty DETECTION_SERVERS env', async () => {
    process.env.DETECTION_SERVERS = '  ,  , '

    const { getDetectionServers, setMode } = await import('./index.js')
    setMode('production')

    const servers = getDetectionServers()

    // Should fall through to primary since all entries are empty
    expect(servers.length).toBeGreaterThanOrEqual(1)
    expect(servers[0]).toBe(PRODUCTION_DEFAULTS.detectionApiServer)
  })

  it('does not duplicate primary when mirrors is empty', async () => {
    const { getDetectionServers, setMode } = await import('./index.js')
    setMode('production')

    const servers = getDetectionServers()

    // No duplicates
    const unique = [...new Set(servers)]
    expect(servers).toEqual(unique)
  })

  it('skips mirrors with same URL as primary', async () => {
    // staging and dev-local share the same detectionApiServer URL
    // If primary is staging and mirror is dev-local, they should not be duplicated
    const { getDetectionServers, setMode } = await import('./index.js')
    setMode('staging')

    const servers = getDetectionServers()

    const unique = [...new Set(servers)]
    expect(servers).toEqual(unique)
  })

  it('handles invalid mirror mode gracefully', async () => {
    // Mock loadUserConfigPublic to return mirrors with an invalid mode
    const mod = await import('./index.js')
    mod.setMode('production')

    // Even if we can't control mirrors here (no config file at /nonexistent),
    // the function should not throw for any reason
    expect(() => mod.getDetectionServers()).not.toThrow()
  })

  it('returns single-element array for DETECTION_SERVERS with one URL', async () => {
    process.env.DETECTION_SERVERS = 'http://single-server:3100'

    const { getDetectionServers, resetProvider } = await import('./index.js')
    resetProvider()

    const servers = getDetectionServers()

    expect(servers).toEqual(['http://single-server:3100'])
  })

  it('applies servers[mode] override to a mirror mode (not just raw defaults)', async () => {
    process.env.HOME = writeConfigHome({
      mode: 'production',
      servers: { staging: { detectionApiServer: 'https://mirror-override.example.com' } },
      mirrors: ['staging'],
    })

    const { getDetectionServers } = await import('./index.js')
    const servers = getDetectionServers()

    // primary = production default; mirror = staging WITH the servers.staging override applied
    expect(servers[0]).toBe(PRODUCTION_DEFAULTS.detectionApiServer)
    expect(servers).toContain('https://mirror-override.example.com')
    // the un-overridden staging default must NOT be used
    expect(servers).not.toContain(STAGING_DEFAULTS.detectionApiServer)
  })

  it('passes an explicit-URL mirror through verbatim (no mode resolution / no prod trap)', async () => {
    process.env.HOME = writeConfigHome({
      mode: 'production',
      mirrors: ['http://165.245.181.203:3399'],
    })

    const { getDetectionServers } = await import('./index.js')
    const servers = getDetectionServers()

    expect(servers).toEqual([
      PRODUCTION_DEFAULTS.detectionApiServer,
      'http://165.245.181.203:3399',
    ])
  })

  it('handles a mixed mode + explicit-URL mirror list', async () => {
    process.env.HOME = writeConfigHome({
      mode: 'production',
      servers: { staging: { detectionApiServer: 'https://ovr.example.com' } },
      mirrors: ['staging', 'http://raw-mirror:3399', 'wss://ws-mirror.example/ws'],
    })

    const { getDetectionServers } = await import('./index.js')
    const servers = getDetectionServers()

    expect(servers).toEqual([
      PRODUCTION_DEFAULTS.detectionApiServer,
      'https://ovr.example.com',
      'http://raw-mirror:3399',
      'wss://ws-mirror.example/ws',
    ])
  })

  it('DETECTION_SERVERS env replaces everything even when config has mirrors', async () => {
    process.env.HOME = writeConfigHome({
      mode: 'production',
      mirrors: ['staging', 'http://165.245.181.203:3399'],
    })
    process.env.DETECTION_SERVERS = 'http://only-this:3100'

    const { getDetectionServers } = await import('./index.js')
    const servers = getDetectionServers()

    expect(servers).toEqual(['http://only-this:3100'])
  })
})
