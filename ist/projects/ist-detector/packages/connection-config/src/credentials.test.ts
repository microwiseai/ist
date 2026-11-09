/**
 * credentials.getToken() tests (S1)
 *
 * Resolution order:
 *   1. env IST_SESSION_TOKEN
 *   2. canonical ~/.ist/credentials.json `.token`
 *   3. legacy ~/.ist/credentials `.token`
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Controllable fake filesystem keyed by path.
const fakeFiles = vi.hoisted(() => ({ map: new Map<string, string>() }))

vi.mock('node:fs', () => ({
  existsSync: (p: string) => fakeFiles.map.has(p),
  readFileSync: (p: string) => {
    const v = fakeFiles.map.get(p)
    if (v === undefined) throw new Error('ENOENT')
    return v
  },
}))

import {
  getToken,
  getCredentials,
  CREDENTIALS_FILE,
  CREDENTIALS_JSON_FILE,
  TOKEN_ENV_VAR,
} from './credentials.js'

const ORIGINAL_ENV = process.env[TOKEN_ENV_VAR]

beforeEach(() => {
  fakeFiles.map.clear()
  delete process.env[TOKEN_ENV_VAR]
})

afterEach(() => {
  if (ORIGINAL_ENV === undefined) delete process.env[TOKEN_ENV_VAR]
  else process.env[TOKEN_ENV_VAR] = ORIGINAL_ENV
})

describe('getToken', () => {
  it('returns env IST_SESSION_TOKEN override first (trimmed)', () => {
    process.env[TOKEN_ENV_VAR] = '  env.jwt.value  '
    // even if files exist, env wins
    fakeFiles.map.set(CREDENTIALS_JSON_FILE, JSON.stringify({ uid: 'u', token: 'file.jwt' }))
    expect(getToken()).toBe('env.jwt.value')
  })

  it('ignores empty/whitespace env override', () => {
    process.env[TOKEN_ENV_VAR] = '   '
    fakeFiles.map.set(CREDENTIALS_JSON_FILE, JSON.stringify({ uid: 'u', token: 'file.jwt' }))
    expect(getToken()).toBe('file.jwt')
  })

  it('reads .token from canonical credentials.json', () => {
    fakeFiles.map.set(
      CREDENTIALS_JSON_FILE,
      JSON.stringify({ uid: 'u1', token: 'canonical.jwt', username: 'x' })
    )
    expect(getToken()).toBe('canonical.jwt')
  })

  it('falls back to legacy extension-less file .token (transitional)', () => {
    fakeFiles.map.set(
      CREDENTIALS_FILE,
      JSON.stringify({ uid: 'u1', idToken: 'fb', refreshToken: 'r', token: 'legacy.jwt' })
    )
    expect(getToken()).toBe('legacy.jwt')
  })

  it('prefers canonical .token over legacy when both exist', () => {
    fakeFiles.map.set(CREDENTIALS_JSON_FILE, JSON.stringify({ uid: 'u1', token: 'canonical.jwt' }))
    fakeFiles.map.set(CREDENTIALS_FILE, JSON.stringify({ uid: 'u1', token: 'legacy.jwt' }))
    expect(getToken()).toBe('canonical.jwt')
  })

  it('returns undefined when no token anywhere', () => {
    fakeFiles.map.set(CREDENTIALS_FILE, JSON.stringify({ uid: 'u1', idToken: 'fb' }))
    expect(getToken()).toBeUndefined()
  })

  it('returns undefined when not logged in at all', () => {
    expect(getToken()).toBeUndefined()
  })
})

describe('getCredentials merge', () => {
  it('merges legacy under canonical (canonical wins)', () => {
    fakeFiles.map.set(
      CREDENTIALS_FILE,
      JSON.stringify({ uid: 'legacy-uid', idToken: 'fb', token: 'legacy.jwt', expiresAt: 123 })
    )
    fakeFiles.map.set(
      CREDENTIALS_JSON_FILE,
      JSON.stringify({ uid: 'canonical-uid', token: 'canonical.jwt' })
    )
    const c = getCredentials()
    expect(c?.uid).toBe('canonical-uid')
    expect(c?.token).toBe('canonical.jwt')
    // legacy-only field still visible
    expect(c?.idToken).toBe('fb')
    expect(c?.expiresAt).toBe(123)
  })
})
