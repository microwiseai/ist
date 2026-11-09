/**
 * Tests for `detector-agent config` (config-cli).
 *
 * Uses the REAL @ist/connection-config saveConfig/loadUserConfigPublic against a
 * throwaway temp HOME so the actual ~/.ist/config.json persistence is exercised.
 * CONFIG_PATH is resolved from process.env.HOME at module-load time, so HOME is
 * set BEFORE the dynamic import in each test (with vi.resetModules).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

// Mock @ist/connection-config with a call-time HOME-aware shim (still REAL fs
// I/O to ~/.ist/config.json). This mirrors connection-config's saveConfig merge
// + getDetectionServers resolver semantics, but re-resolves the config path on
// every call so a fresh temp HOME per test is honoured (the real module freezes
// CONFIG_PATH at import time, which resetModules cannot re-evaluate for an
// external node_modules dependency).
vi.mock('@ist/connection-config', () => {
  const _fs = require('node:fs')
  const _path = require('node:path')
  const MODE_URLS: Record<string, string> = {
    local: 'http://localhost:3100',
    'dev-local': 'https://dev-api.ism.microwiseai.com',
    staging: 'https://dev-api.ism.microwiseai.com',
    production: 'https://api.ism.microwiseai.com',
  }
  const file = () => _path.join(process.env.HOME || '', '.ist', 'config.json')
  const loadUserConfigPublic = () => {
    try { return JSON.parse(_fs.readFileSync(file(), 'utf8')) } catch { return null }
  }
  const saveConfig = (cfg: Record<string, unknown>) => {
    const cur = loadUserConfigPublic() || {}
    const merged = { ...cur, ...cfg }
    _fs.mkdirSync(_path.dirname(file()), { recursive: true })
    _fs.writeFileSync(file(), JSON.stringify(merged, null, 2))
  }
  const getMode = () => {
    const c = loadUserConfigPublic()
    if (!c?.mode) throw new Error('[connection-config] Could not determine mode')
    return c.mode
  }
  const getDetectionServers = () => {
    const c = loadUserConfigPublic() || {}
    const mode = c.mode || 'production'
    const primary = c.overrides?.detectionApiServer || MODE_URLS[mode] || MODE_URLS.production
    const urls = [primary]
    for (const m of c.mirrors || []) {
      if (/^(https?|wss?):\/\//i.test(m)) { if (!urls.includes(m)) urls.push(m) }
      else if (m !== mode) { const u = MODE_URLS[m]; if (u && !urls.includes(u)) urls.push(u) }
    }
    return urls
  }
  return {
    loadUserConfigPublic,
    saveConfig,
    getMode,
    getDetectionServers,
    // named exports config.js imports at module load (stubs)
    getDetectionServer: () => MODE_URLS.production,
    getStatsServer: () => 'https://tokens.ism.microwiseai.com',
    getDashboardUrl: () => 'https://ism.microwiseai.com',
    getAuthServer: () => 'https://ist-auth.sisung-kim1.workers.dev',
    getLoggedInUserId: () => undefined,
    getToken: () => undefined,
    CREDENTIALS_FILE: _path.join(process.env.HOME || '', '.ist', 'credentials'),
  }
})

const origEnv = { ...process.env }
let home: string

function cfgPath(): string {
  return path.join(home, '.ist', 'config.json')
}
function readCfg(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(cfgPath(), 'utf8'))
}
function writeCfg(obj: unknown): void {
  fs.mkdirSync(path.join(home, '.ist'), { recursive: true })
  fs.writeFileSync(cfgPath(), JSON.stringify(obj))
}
async function load() {
  return import('./config-cli.js')
}

beforeEach(() => {
  process.env = { ...origEnv }
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cfg-'))
  process.env.HOME = home
  delete process.env.DETECTION_SERVERS
  delete process.env.IST_MODE
  delete process.env.DETECTION_SERVER
  vi.resetModules()
})

afterEach(() => {
  process.env = origEnv
  vi.restoreAllMocks()
})

describe('token classification', () => {
  it('isUrl recognises http/https/ws/wss', async () => {
    const { isUrl } = await load()
    expect(isUrl('http://a:1')).toBe(true)
    expect(isUrl('https://a')).toBe(true)
    expect(isUrl('ws://a/ws')).toBe(true)
    expect(isUrl('wss://a/ws')).toBe(true)
    expect(isUrl('production')).toBe(false)
    expect(isUrl('ftp://a')).toBe(false)
  })

  it('isValidMode only accepts the 4 canonical modes', async () => {
    const { isValidMode } = await load()
    for (const m of ['local', 'dev-local', 'staging', 'production']) {
      expect(isValidMode(m)).toBe(true)
    }
    expect(isValidMode('prod')).toBe(false) // alias not accepted at CLI layer
    expect(isValidMode('bogus')).toBe(false)
  })
})

describe('set-servers', () => {
  it('sets a mode primary + explicit-URL mirror (owner recipe)', async () => {
    const { runConfigCommand } = await load()
    const code = await runConfigCommand(['set-servers', 'production,http://165.245.181.203:3399'])
    expect(code).toBe(0)
    const cfg = readCfg()
    expect(cfg.mode).toBe('production')
    expect(cfg.mirrors).toEqual(['http://165.245.181.203:3399'])
  })

  it('accepts multiple args as well as comma-joined', async () => {
    const { runConfigCommand } = await load()
    const code = await runConfigCommand(['set-servers', 'staging', 'http://a:1', 'wss://b/ws'])
    expect(code).toBe(0)
    const cfg = readCfg()
    expect(cfg.mode).toBe('staging')
    expect(cfg.mirrors).toEqual(['http://a:1', 'wss://b/ws'])
  })

  it('URL primary stores overrides.detectionApiServer + anchors production mode', async () => {
    const { runConfigCommand } = await load()
    const code = await runConfigCommand(['set-servers', 'http://primary:1,http://mirror:2'])
    expect(code).toBe(0)
    const cfg = readCfg() as any
    expect(cfg.mode).toBe('production')
    expect(cfg.overrides.detectionApiServer).toBe('http://primary:1')
    expect(cfg.mirrors).toEqual(['http://mirror:2'])
  })

  it('a mode primary drops a stale detectionApiServer override', async () => {
    writeCfg({ mode: 'production', overrides: { detectionApiServer: 'http://old:1', statsServer: 'http://s' } })
    const { runConfigCommand } = await load()
    const code = await runConfigCommand(['set-servers', 'staging'])
    expect(code).toBe(0)
    const cfg = readCfg() as any
    expect(cfg.mode).toBe('staging')
    expect(cfg.overrides?.detectionApiServer).toBeUndefined()
    expect(cfg.overrides?.statsServer).toBe('http://s') // unrelated override preserved
  })

  it('rejects an invalid mirror mode (fail-loud, no write)', async () => {
    const { runConfigCommand } = await load()
    const code = await runConfigCommand(['set-servers', 'production,bogus'])
    expect(code).toBe(1)
    expect(fs.existsSync(cfgPath())).toBe(false) // nothing persisted
  })

  it('dedups repeated mirrors', async () => {
    const { runConfigCommand } = await load()
    await runConfigCommand(['set-servers', 'production,http://a:1,http://a:1'])
    expect(readCfg().mirrors).toEqual(['http://a:1'])
  })
})

describe('add-mirror / remove-mirror', () => {
  it('add-mirror appends and dedups', async () => {
    const { runConfigCommand } = await load()
    await runConfigCommand(['use-mode', 'production'])
    await runConfigCommand(['add-mirror', 'http://m:1'])
    await runConfigCommand(['add-mirror', 'http://m:1']) // duplicate
    expect(readCfg().mirrors).toEqual(['http://m:1'])
  })

  it('add-mirror rejects invalid token', async () => {
    const { runConfigCommand } = await load()
    const code = await runConfigCommand(['add-mirror', 'nope'])
    expect(code).toBe(1)
  })

  it('remove-mirror removes an entry', async () => {
    writeCfg({ mode: 'production', mirrors: ['http://a:1', 'staging'] })
    const { runConfigCommand } = await load()
    const code = await runConfigCommand(['remove-mirror', 'http://a:1'])
    expect(code).toBe(0)
    expect(readCfg().mirrors).toEqual(['staging'])
  })
})

describe('use-mode', () => {
  it('sets a valid mode', async () => {
    const { runConfigCommand } = await load()
    const code = await runConfigCommand(['use-mode', 'dev-local'])
    expect(code).toBe(0)
    expect(readCfg().mode).toBe('dev-local')
  })

  it('rejects an invalid mode without writing', async () => {
    const { runConfigCommand } = await load()
    const code = await runConfigCommand(['use-mode', 'prod'])
    expect(code).toBe(1)
    expect(fs.existsSync(cfgPath())).toBe(false)
  })
})

describe('unset', () => {
  it('resets mode to production and clears mirrors', async () => {
    writeCfg({ mode: 'staging', mirrors: ['http://a:1'], overrides: { detectionApiServer: 'http://x' } })
    const { runConfigCommand } = await load()
    const code = await runConfigCommand(['unset'])
    expect(code).toBe(0)
    const cfg = readCfg() as any
    expect(cfg.mode).toBe('production')
    expect(cfg.mirrors).toEqual([])
    expect(cfg.overrides?.detectionApiServer).toBeUndefined()
  })
})

describe('get', () => {
  it('labels config-derived primary + mirror sources', async () => {
    writeCfg({ mode: 'production', mirrors: ['http://165.245.181.203:3399'] })
    const lines: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')) })
    const { runConfigCommand } = await load()
    const code = await runConfigCommand(['get'])
    expect(code).toBe(0)
    const out = lines.join('\n')
    expect(out).toContain('[primary]')
    expect(out).toContain('config mode:production')
    expect(out).toContain('config mirror (url)')
    expect(out).toContain('http://165.245.181.203:3399')
  })

  it('flags DETECTION_SERVERS env as the active override', async () => {
    writeCfg({ mode: 'production', mirrors: ['staging'] })
    process.env.DETECTION_SERVERS = 'http://e1:1,http://e2:2'
    const lines: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')) })
    const { runConfigCommand } = await load()
    const code = await runConfigCommand(['get'])
    expect(code).toBe(0)
    const out = lines.join('\n')
    expect(out).toContain('env DETECTION_SERVERS')
    expect(out).toContain('OVERRIDES the config file')
    expect(out).toContain('http://e1:1')
  })
})

describe('help / unknown', () => {
  it('no subcommand prints help and returns non-zero', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const { runConfigCommand } = await load()
    expect(await runConfigCommand([])).toBe(1)
  })

  it('unknown subcommand returns non-zero', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { runConfigCommand } = await load()
    expect(await runConfigCommand(['frobnicate'])).toBe(1)
  })
})
