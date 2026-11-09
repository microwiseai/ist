import { describe, it, expect } from 'vitest'
import { LOCAL_DEFAULTS, DEV_LOCAL_DEFAULTS, STAGING_DEFAULTS, PRODUCTION_DEFAULTS, LOCAL_PORTS } from './defaults.js'

describe('LOCAL_DEFAULTS', () => {
  it('has all required endpoints', () => {
    expect(LOCAL_DEFAULTS).toHaveProperty('detectionServer')
    expect(LOCAL_DEFAULTS).toHaveProperty('statsServer')
    expect(LOCAL_DEFAULTS).toHaveProperty('authServer')
    expect(LOCAL_DEFAULTS).toHaveProperty('dashboardWs')
    expect(LOCAL_DEFAULTS).toHaveProperty('dashboardUrl')
  })

  it('uses localhost for local services', () => {
    expect(LOCAL_DEFAULTS.detectionServer).toContain('localhost')
    expect(LOCAL_DEFAULTS.authServer).toContain('localhost')
    expect(LOCAL_DEFAULTS.dashboardWs).toContain('localhost')
    expect(LOCAL_DEFAULTS.dashboardUrl).toContain('localhost')
  })

  it('uses ws:// protocol for websocket', () => {
    expect(LOCAL_DEFAULTS.detectionServer).toMatch(/^ws:\/\//)
    expect(LOCAL_DEFAULTS.dashboardWs).toMatch(/^ws:\/\//)
  })

  it('uses http:// protocol for http services', () => {
    expect(LOCAL_DEFAULTS.authServer).toMatch(/^http:\/\//)
    expect(LOCAL_DEFAULTS.dashboardUrl).toMatch(/^http:\/\//)
  })
})

describe('DEV_LOCAL_DEFAULTS', () => {
  it('has all required endpoints', () => {
    expect(DEV_LOCAL_DEFAULTS).toHaveProperty('detectionServer')
    expect(DEV_LOCAL_DEFAULTS).toHaveProperty('statsServer')
    expect(DEV_LOCAL_DEFAULTS).toHaveProperty('authServer')
    expect(DEV_LOCAL_DEFAULTS).toHaveProperty('dashboardWs')
    expect(DEV_LOCAL_DEFAULTS).toHaveProperty('dashboardUrl')
  })

  it('uses dev-api domain for remote services', () => {
    expect(DEV_LOCAL_DEFAULTS.detectionServer).toContain('dev-api.ism.microwiseai.com')
    expect(DEV_LOCAL_DEFAULTS.statsServer).toContain('dev-api.ism.microwiseai.com')
  })

  it('uses localhost for dashboard', () => {
    expect(DEV_LOCAL_DEFAULTS.dashboardUrl).toContain('localhost:5180')
  })

  it('uses secure protocols for remote services', () => {
    expect(DEV_LOCAL_DEFAULTS.detectionServer).toMatch(/^wss:\/\//)
    expect(DEV_LOCAL_DEFAULTS.statsServer).toMatch(/^https:\/\//)
  })
})

describe('STAGING_DEFAULTS', () => {
  it('has all required endpoints', () => {
    expect(STAGING_DEFAULTS).toHaveProperty('detectionServer')
    expect(STAGING_DEFAULTS).toHaveProperty('statsServer')
    expect(STAGING_DEFAULTS).toHaveProperty('authServer')
    expect(STAGING_DEFAULTS).toHaveProperty('dashboardWs')
    expect(STAGING_DEFAULTS).toHaveProperty('dashboardUrl')
  })

  it('uses dev-api domain for detection services', () => {
    expect(STAGING_DEFAULTS.detectionServer).toContain('dev-api.ism.microwiseai.com')
    expect(STAGING_DEFAULTS.detectionApiServer).toContain('dev-api.ism.microwiseai.com')
    expect(STAGING_DEFAULTS.dashboardWs).toContain('dev-api.ism.microwiseai.com')
  })

  it('uses staging token-worker for stats (not dev-api monitor-server)', () => {
    expect(STAGING_DEFAULTS.statsServer).toBe('https://ist-token-worker-staging.sisung-kim1.workers.dev')
  })

  it('uses staging pages.dev for dashboard', () => {
    expect(STAGING_DEFAULTS.dashboardUrl).toBe('https://ist-monitor-staging.pages.dev')
  })

  it('uses secure protocols', () => {
    expect(STAGING_DEFAULTS.detectionServer).toMatch(/^wss:\/\//)
    expect(STAGING_DEFAULTS.statsServer).toMatch(/^https:\/\//)
    expect(STAGING_DEFAULTS.dashboardUrl).toMatch(/^https:\/\//)
  })
})

describe('PRODUCTION_DEFAULTS', () => {
  it('has all required endpoints', () => {
    expect(PRODUCTION_DEFAULTS).toHaveProperty('detectionServer')
    expect(PRODUCTION_DEFAULTS).toHaveProperty('statsServer')
    expect(PRODUCTION_DEFAULTS).toHaveProperty('authServer')
    expect(PRODUCTION_DEFAULTS).toHaveProperty('dashboardWs')
    expect(PRODUCTION_DEFAULTS).toHaveProperty('dashboardUrl')
  })

  it('uses production domain', () => {
    expect(PRODUCTION_DEFAULTS.detectionServer).toContain('microwiseai.com')
    expect(PRODUCTION_DEFAULTS.statsServer).toContain('microwiseai.com')
    expect(PRODUCTION_DEFAULTS.dashboardUrl).toContain('microwiseai.com')
  })

  it('uses wss:// protocol for secure websocket', () => {
    expect(PRODUCTION_DEFAULTS.detectionServer).toMatch(/^wss:\/\//)
    expect(PRODUCTION_DEFAULTS.dashboardWs).toMatch(/^wss:\/\//)
  })

  it('uses https:// protocol for secure http', () => {
    expect(PRODUCTION_DEFAULTS.statsServer).toMatch(/^https:\/\//)
    expect(PRODUCTION_DEFAULTS.authServer).toMatch(/^https:\/\//)
    expect(PRODUCTION_DEFAULTS.dashboardUrl).toMatch(/^https:\/\//)
  })
})

describe('LOCAL_PORTS', () => {
  it('has expected port values', () => {
    expect(LOCAL_PORTS.detectionServer).toBe(3100)
    expect(LOCAL_PORTS.statsServer).toBe(3200)
    expect(LOCAL_PORTS.authServer).toBe(3300)
    expect(LOCAL_PORTS.dashboard).toBe(5173)
  })

  it('ports match LOCAL_DEFAULTS URLs', () => {
    expect(LOCAL_DEFAULTS.detectionServer).toContain(`:${LOCAL_PORTS.detectionServer}`)
    expect(LOCAL_DEFAULTS.authServer).toContain(`:${LOCAL_PORTS.authServer}`)
    expect(LOCAL_DEFAULTS.dashboardUrl).toContain(`:${LOCAL_PORTS.dashboard}`)
  })
})
