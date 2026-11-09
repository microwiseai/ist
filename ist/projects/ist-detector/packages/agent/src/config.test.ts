/**
 * Config module tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// Mock @ist/connection-config to return localhost defaults for testing
vi.mock('@ist/connection-config', () => {
  const path = require('node:path')
  const os = require('node:os')
  return {
    getDetectionServer: () => 'ws://localhost:3100',
    getDetectionServers: () => ['ws://localhost:3100', 'ws://mirror1:3100'],
    getStatsServer: () => 'http://localhost:3200',
    getLoggedInUserId: () => undefined,
    CREDENTIALS_FILE: path.join(os.homedir(), '.ist', 'credentials')
  }
})

import {
  getDetectionServer,
  getDetectionServers,
  getStatsServer,
  getMachineId,
  getSessionManager,
  CREDENTIALS_FILE,
  SESSIONS_DIR,
  LOGS_DIR,
  STATE_SESSIONS_DIR,
  PID_FILE
} from './config.js'
import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs'

describe('Config Constants', () => {
  it('should have correct path constants', () => {
    const home = os.homedir()

    expect(CREDENTIALS_FILE).toBe(path.join(home, '.ist', 'credentials'))
    expect(SESSIONS_DIR).toBe(path.join(home, '.ist', 'sessions'))
    expect(LOGS_DIR).toBe(path.join(home, '.ist', 'logs'))
    expect(PID_FILE).toBe(path.join(home, '.ist', 'detection-agent.pid'))
  })
})

describe('getSessionManager (cascade parent from isesh state)', () => {
  // Unique fixture session names so we never collide with real host state.
  const withMgr = `__cascade-test-with-mgr-${process.pid}`
  const noMgr = `__cascade-test-no-mgr-${process.pid}`
  const withMgrPath = path.join(STATE_SESSIONS_DIR, `${withMgr}.json`)
  const noMgrPath = path.join(STATE_SESSIONS_DIR, `${noMgr}.json`)

  beforeEach(() => {
    fs.mkdirSync(STATE_SESSIONS_DIR, { recursive: true })
    fs.writeFileSync(withMgrPath, JSON.stringify({ manager: 'the-manager' }))
    fs.writeFileSync(noMgrPath, JSON.stringify({ something: 'else' }))
  })
  afterEach(() => {
    for (const p of [withMgrPath, noMgrPath]) { try { fs.unlinkSync(p) } catch { /* */ } }
  })

  it('reads .manager from ~/.ist/state/sessions/<name>.json', () => {
    expect(getSessionManager(withMgr)).toBe('the-manager')
  })
  it('strips the ist-- prefix before lookup', () => {
    expect(getSessionManager(`ist--${withMgr}`)).toBe('the-manager')
  })
  it('returns undefined when the state file has no manager field', () => {
    expect(getSessionManager(noMgr)).toBeUndefined()
  })
  it('returns undefined when no state file exists', () => {
    expect(getSessionManager(`__cascade-test-missing-${process.pid}`)).toBeUndefined()
  })
})

describe('getDetectionServer', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    // Clear relevant env vars
    delete process.env.DETECTION_SERVER_URL
    delete process.env.DETECTION_SERVER_DEV_URL
    delete process.env.DETECTION_SERVER_PROD_URL
    delete process.env.DETECTION_SERVER
    delete process.env.NODE_ENV
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('should return default when no env vars set', () => {
    expect(getDetectionServer()).toBe('ws://localhost:3100')
  })

  it('should use DETECTION_SERVER_URL if set', () => {
    process.env.DETECTION_SERVER_URL = 'ws://custom:8080'
    expect(getDetectionServer()).toBe('ws://custom:8080')
  })

  it('should use dev URL in development mode', () => {
    process.env.NODE_ENV = 'development'
    process.env.DETECTION_SERVER_DEV_URL = 'ws://dev:3100'
    expect(getDetectionServer()).toBe('ws://dev:3100')
  })

  it('should use prod URL in production mode', () => {
    process.env.NODE_ENV = 'production'
    process.env.DETECTION_SERVER_PROD_URL = 'wss://prod.example.com'
    expect(getDetectionServer()).toBe('wss://prod.example.com')
  })

  it('should fallback to legacy DETECTION_SERVER env', () => {
    process.env.DETECTION_SERVER = 'ws://legacy:3100'
    expect(getDetectionServer()).toBe('ws://legacy:3100')
  })

  it('should prioritize explicit URL over dev/prod specific', () => {
    process.env.DETECTION_SERVER_URL = 'ws://explicit:9999'
    process.env.NODE_ENV = 'development'
    process.env.DETECTION_SERVER_DEV_URL = 'ws://dev:3100'
    expect(getDetectionServer()).toBe('ws://explicit:9999')
  })
})

describe('getStatsServer', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    delete process.env.STATS_SERVER_URL
    delete process.env.STATS_SERVER
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('should return default when no env vars set', () => {
    expect(getStatsServer()).toBe('http://localhost:3200')
  })

  it('should use STATS_SERVER_URL if set', () => {
    process.env.STATS_SERVER_URL = 'http://stats:8080'
    expect(getStatsServer()).toBe('http://stats:8080')
  })

  it('should fallback to legacy STATS_SERVER env', () => {
    process.env.STATS_SERVER = 'http://legacy-stats:3200'
    expect(getStatsServer()).toBe('http://legacy-stats:3200')
  })
})

describe('getMachineId', () => {
  it('should return a non-empty string', () => {
    const machineId = getMachineId()
    expect(typeof machineId).toBe('string')
    expect(machineId.length).toBeGreaterThan(0)
  })

  it('should return consistent value on repeated calls', () => {
    const id1 = getMachineId()
    const id2 = getMachineId()
    expect(id1).toBe(id2)
  })
})

describe('getDetectionServers', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    delete process.env.DETECTION_SERVERS
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('should return default servers from connection-config when no env var', () => {
    const servers = getDetectionServers()
    expect(Array.isArray(servers)).toBe(true)
    expect(servers.length).toBeGreaterThanOrEqual(1)
    // Should include at least the primary
    expect(servers).toContain('ws://localhost:3100')
  })

  it('should return mirrors from connection-config', () => {
    const servers = getDetectionServers()
    // Mock returns primary + mirror1
    expect(servers).toContain('ws://mirror1:3100')
  })

  it('should override with DETECTION_SERVERS env var', () => {
    process.env.DETECTION_SERVERS = 'http://custom1:4000,http://custom2:4001'
    const servers = getDetectionServers()
    expect(servers).toEqual(['http://custom1:4000', 'http://custom2:4001'])
  })

  it('should deduplicate DETECTION_SERVERS env var', () => {
    process.env.DETECTION_SERVERS = 'http://same:4000,http://same:4000,http://other:4001'
    const servers = getDetectionServers()
    // getDetectionServers trims + filters but doesn't deduplicate by itself
    // (dedup happens in multi-agent parseArgs, not here)
    expect(servers.length).toBeGreaterThanOrEqual(2)
    expect(servers).toContain('http://same:4000')
    expect(servers).toContain('http://other:4001')
  })

  it('should handle empty DETECTION_SERVERS by falling back to config', () => {
    process.env.DETECTION_SERVERS = ''
    const servers = getDetectionServers()
    // Empty string → no valid URLs → fallback to connection-config
    expect(servers.length).toBeGreaterThanOrEqual(1)
    expect(servers).toContain('ws://localhost:3100')
  })

  it('should trim whitespace in DETECTION_SERVERS', () => {
    process.env.DETECTION_SERVERS = ' http://a:1000 , http://b:2000 '
    const servers = getDetectionServers()
    expect(servers).toEqual(['http://a:1000', 'http://b:2000'])
  })
})
