import { describe, it, expect } from 'vitest'
import {
  LocalConnectionProvider,
  DevLocalConnectionProvider,
  StagingConnectionProvider,
  ProductionConnectionProvider,
  createProvider
} from './providers.js'
import { LOCAL_DEFAULTS, DEV_LOCAL_DEFAULTS, STAGING_DEFAULTS, PRODUCTION_DEFAULTS } from './defaults.js'

describe('LocalConnectionProvider', () => {
  it('returns local mode', () => {
    const provider = new LocalConnectionProvider()
    expect(provider.getMode()).toBe('local')
  })

  it('returns local default endpoints', () => {
    const provider = new LocalConnectionProvider()
    const endpoints = provider.getEndpoints()

    expect(endpoints.detectionServer).toBe(LOCAL_DEFAULTS.detectionServer)
    expect(endpoints.statsServer).toBe(LOCAL_DEFAULTS.statsServer)
    expect(endpoints.authServer).toBe(LOCAL_DEFAULTS.authServer)
    expect(endpoints.dashboardWs).toBe(LOCAL_DEFAULTS.dashboardWs)
    expect(endpoints.dashboardUrl).toBe(LOCAL_DEFAULTS.dashboardUrl)
  })

  it('allows endpoint overrides', () => {
    const provider = new LocalConnectionProvider({
      detectionServer: 'ws://custom:9999'
    })

    expect(provider.getEndpoint('detectionServer')).toBe('ws://custom:9999')
    expect(provider.getEndpoint('statsServer')).toBe(LOCAL_DEFAULTS.statsServer)
  })

  it('getEndpoint returns specific endpoint', () => {
    const provider = new LocalConnectionProvider()

    expect(provider.getEndpoint('detectionServer')).toBe(LOCAL_DEFAULTS.detectionServer)
    expect(provider.getEndpoint('authServer')).toBe(LOCAL_DEFAULTS.authServer)
  })

  it('getEndpoints returns a copy', () => {
    const provider = new LocalConnectionProvider()
    const endpoints1 = provider.getEndpoints()
    const endpoints2 = provider.getEndpoints()

    expect(endpoints1).not.toBe(endpoints2)
    expect(endpoints1).toEqual(endpoints2)
  })
})

describe('DevLocalConnectionProvider', () => {
  it('returns dev-local mode', () => {
    const provider = new DevLocalConnectionProvider()
    expect(provider.getMode()).toBe('dev-local')
  })

  it('returns dev-local default endpoints', () => {
    const provider = new DevLocalConnectionProvider()
    const endpoints = provider.getEndpoints()

    expect(endpoints.detectionServer).toBe(DEV_LOCAL_DEFAULTS.detectionServer)
    expect(endpoints.statsServer).toBe(DEV_LOCAL_DEFAULTS.statsServer)
    expect(endpoints.authServer).toBe(DEV_LOCAL_DEFAULTS.authServer)
    expect(endpoints.dashboardWs).toBe(DEV_LOCAL_DEFAULTS.dashboardWs)
    expect(endpoints.dashboardUrl).toBe(DEV_LOCAL_DEFAULTS.dashboardUrl)
  })

  it('allows endpoint overrides', () => {
    const provider = new DevLocalConnectionProvider({
      dashboardUrl: 'http://localhost:9999'
    })

    expect(provider.getEndpoint('dashboardUrl')).toBe('http://localhost:9999')
    expect(provider.getEndpoint('detectionServer')).toBe(DEV_LOCAL_DEFAULTS.detectionServer)
  })
})

describe('StagingConnectionProvider', () => {
  it('returns staging mode', () => {
    const provider = new StagingConnectionProvider()
    expect(provider.getMode()).toBe('staging')
  })

  it('returns staging default endpoints', () => {
    const provider = new StagingConnectionProvider()
    const endpoints = provider.getEndpoints()

    expect(endpoints.detectionServer).toBe(STAGING_DEFAULTS.detectionServer)
    expect(endpoints.statsServer).toBe(STAGING_DEFAULTS.statsServer)
    expect(endpoints.authServer).toBe(STAGING_DEFAULTS.authServer)
    expect(endpoints.dashboardWs).toBe(STAGING_DEFAULTS.dashboardWs)
    expect(endpoints.dashboardUrl).toBe(STAGING_DEFAULTS.dashboardUrl)
  })

  it('allows endpoint overrides', () => {
    const provider = new StagingConnectionProvider({
      authServer: 'https://custom-auth.example.com'
    })

    expect(provider.getEndpoint('authServer')).toBe('https://custom-auth.example.com')
    expect(provider.getEndpoint('detectionServer')).toBe(STAGING_DEFAULTS.detectionServer)
  })
})

describe('ProductionConnectionProvider', () => {
  it('returns production mode', () => {
    const provider = new ProductionConnectionProvider()
    expect(provider.getMode()).toBe('production')
  })

  it('returns production default endpoints', () => {
    const provider = new ProductionConnectionProvider()
    const endpoints = provider.getEndpoints()

    expect(endpoints.detectionServer).toBe(PRODUCTION_DEFAULTS.detectionServer)
    expect(endpoints.statsServer).toBe(PRODUCTION_DEFAULTS.statsServer)
    expect(endpoints.authServer).toBe(PRODUCTION_DEFAULTS.authServer)
    expect(endpoints.dashboardWs).toBe(PRODUCTION_DEFAULTS.dashboardWs)
    expect(endpoints.dashboardUrl).toBe(PRODUCTION_DEFAULTS.dashboardUrl)
  })

  it('allows endpoint overrides', () => {
    const provider = new ProductionConnectionProvider({
      authServer: 'https://custom-auth.example.com'
    })

    expect(provider.getEndpoint('authServer')).toBe('https://custom-auth.example.com')
    expect(provider.getEndpoint('detectionServer')).toBe(PRODUCTION_DEFAULTS.detectionServer)
  })
})

describe('createProvider', () => {
  it('creates LocalConnectionProvider for local mode', () => {
    const provider = createProvider('local')

    expect(provider.getMode()).toBe('local')
    expect(provider.getEndpoint('detectionServer')).toBe(LOCAL_DEFAULTS.detectionServer)
  })

  it('creates DevLocalConnectionProvider for dev-local mode', () => {
    const provider = createProvider('dev-local')

    expect(provider.getMode()).toBe('dev-local')
    expect(provider.getEndpoint('detectionServer')).toBe(DEV_LOCAL_DEFAULTS.detectionServer)
  })

  it('creates StagingConnectionProvider for staging mode', () => {
    const provider = createProvider('staging')

    expect(provider.getMode()).toBe('staging')
    expect(provider.getEndpoint('detectionServer')).toBe(STAGING_DEFAULTS.detectionServer)
  })

  it('creates ProductionConnectionProvider for production mode', () => {
    const provider = createProvider('production')

    expect(provider.getMode()).toBe('production')
    expect(provider.getEndpoint('detectionServer')).toBe(PRODUCTION_DEFAULTS.detectionServer)
  })

  it('applies overrides to created provider', () => {
    const provider = createProvider('local', {
      statsServer: 'http://custom-stats:8080'
    })

    expect(provider.getEndpoint('statsServer')).toBe('http://custom-stats:8080')
  })

  it('throws (fail-loud) for unknown mode instead of falling back to production', () => {
    expect(() => {
      // @ts-expect-error Testing invalid mode
      createProvider('invalid')
    }).toThrow(/Unknown mode "invalid"/)
  })
})
