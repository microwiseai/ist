import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  getModeFromHostname,
  getEndpointsForHostname,
  LOCAL_DEFAULTS,
  STAGING_DEFAULTS,
  PRODUCTION_DEFAULTS,
} from './browser.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('getModeFromHostname', () => {
  it('maps localhost / 127.0.0.1 to local', () => {
    expect(getModeFromHostname('localhost')).toBe('local')
    expect(getModeFromHostname('127.0.0.1')).toBe('local')
  })

  it('maps the staging pages.dev host to staging', () => {
    expect(getModeFromHostname('ist-monitor-staging.pages.dev')).toBe('staging')
  })

  it('maps the staging-v2 (paywall) pages.dev host to staging', () => {
    expect(getModeFromHostname('ist-monitor-staging-v2.pages.dev')).toBe('staging')
  })

  it('fail-loud: staging deploy previews and look-alike hosts are NOT staging', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    // Previews are not accepted for the existing staging host, so not for v2 either.
    expect(getModeFromHostname('abc123.ist-monitor-staging.pages.dev')).toBe('local')
    expect(getModeFromHostname('abc123.ist-monitor-staging-v2.pages.dev')).toBe('local')
    expect(getModeFromHostname('ist-monitor-staging-v3.pages.dev')).toBe('local')
    expect(getModeFromHostname('ist-monitor-staging-v2.pages.dev.evil.com')).toBe('local')
    expect(err).toHaveBeenCalledTimes(4)
  })

  it('maps the production allowlist hosts to production', () => {
    expect(getModeFromHostname('ism.microwiseai.com')).toBe('production')
    expect(getModeFromHostname('isession-monitor.pages.dev')).toBe('production')
  })

  it('fail-loud: unrecognized host does NOT fall back to production', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})

    // Retired experimental room hosts (and any other unknown host) are NOT in the prod allowlist.
    expect(getModeFromHostname('room-dashboard-staging.pages.dev')).toBe('local')
    expect(getModeFromHostname('room-dashboard.pages.dev')).toBe('local')
    expect(getModeFromHostname('some-random-preview.pages.dev')).toBe('local')

    expect(getModeFromHostname('room-dashboard.pages.dev')).not.toBe('production')
    expect(err).toHaveBeenCalled()
  })
})

describe('getEndpointsForHostname', () => {
  it('returns local defaults for localhost', () => {
    expect(getEndpointsForHostname('localhost')).toEqual(LOCAL_DEFAULTS)
  })

  it('returns staging defaults for the staging host', () => {
    expect(getEndpointsForHostname('ist-monitor-staging.pages.dev')).toEqual(STAGING_DEFAULTS)
  })

  it('returns staging defaults for the staging-v2 (paywall) host', () => {
    expect(getEndpointsForHostname('ist-monitor-staging-v2.pages.dev')).toEqual(STAGING_DEFAULTS)
  })

  it('returns production defaults for production hosts', () => {
    expect(getEndpointsForHostname('ism.microwiseai.com')).toEqual(PRODUCTION_DEFAULTS)
    expect(getEndpointsForHostname('isession-monitor.pages.dev')).toEqual(PRODUCTION_DEFAULTS)
  })

  it('fail-loud: unrecognized host returns safe non-prod (local) endpoints, never production', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const endpoints = getEndpointsForHostname('room-dashboard-staging.pages.dev')
    expect(endpoints).toEqual(LOCAL_DEFAULTS)
    expect(endpoints).not.toEqual(PRODUCTION_DEFAULTS)
  })
})
