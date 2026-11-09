/**
 * Unit tests for the S4 auth helpers (pure functions) + the start/restart preflight.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({ token: undefined as string | undefined, uid: 'u1' as string | undefined }))
vi.mock('./config.js', () => ({
  getToken: () => state.token,
  getLoggedInUserId: () => state.uid,
}))

import {
  decodeJwtExp, decodeJwtUid, resolveAuth, classifyAuthResponse, expiringSoonMs,
  authFatalMessage, tokenSource, EXPIRY_WARN_WINDOW_MS,
  parseRetryAfterMs, sanitizeLoginCommand, RETRY_AFTER_MAX_MS,
} from './auth.js'
import { preflightAuth } from './auth-preflight.js'

function makeJwt(payload: object): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`
}
const NOW = 1_900_000_000_000

describe('decode', () => {
  it('decodeJwtExp / decodeJwtUid read the payload; uid falls back to sub', () => {
    expect(decodeJwtExp(makeJwt({ exp: 5 }))).toBe(5)
    expect(decodeJwtUid(makeJwt({ uid: 'a', sub: 'b' }))).toBe('a')
    expect(decodeJwtUid(makeJwt({ sub: 'b' }))).toBe('b')
    expect(decodeJwtUid(makeJwt({}))).toBeNull()
    expect(decodeJwtUid('garbage')).toBeNull()
  })
})

describe('resolveAuth', () => {
  it('missing / expired / boundary / valid / undecodable', () => {
    expect(resolveAuth(() => undefined, NOW, {})).toEqual({ ok: false, reason: 'missing', source: 'file' })
    expect(resolveAuth(() => makeJwt({ exp: NOW / 1000 - 1 }), NOW, {})).toMatchObject({ ok: false, reason: 'expired' })
    expect(resolveAuth(() => makeJwt({ exp: NOW / 1000 }), NOW, {})).toMatchObject({ ok: false, reason: 'expired' })
    expect(resolveAuth(() => makeJwt({ uid: 'x', exp: NOW / 1000 + 1 }), NOW, {})).toMatchObject({ ok: true, uid: 'x' })
    expect(resolveAuth(() => 'opaque', NOW, {})).toMatchObject({ ok: true, exp: null, uid: null })
  })
  it('source = env when IST_SESSION_TOKEN is set', () => {
    expect(tokenSource({ IST_SESSION_TOKEN: 't' })).toBe('env')
    expect(tokenSource({ IST_SESSION_TOKEN: '  ' })).toBe('file')
    expect(resolveAuth(() => undefined, NOW, { IST_SESSION_TOKEN: 't' })).toMatchObject({ source: 'env' })
  })
})

describe('token-status is the SSOT for expiry', () => {
  it('auth.ts reuses token-status decoding + warn window', async () => {
    const ts = await import('./token-status.js')
    const auth = await import('./auth.js')
    expect(auth.decodeJwtPayload).toBe(ts.decodeJwtPayload)
    expect(auth.EXPIRY_WARN_WINDOW_MS).toBe(ts.EXPIRY_WARN_WINDOW_SEC * 1000)
  })
  it('daemon verdict agrees with getTokenStatus (expired ⇔ not ok; expiring ⇔ warn)', async () => {
    const { getTokenStatus } = await import('./token-status.js')
    for (const off of [-3600, -1, 0, 1, 3600, 2 * 86400, 10 * 86400]) {
      const tok = makeJwt({ exp: NOW / 1000 + off })
      const st = getTokenStatus(tok, { nowMs: NOW })
      const a = resolveAuth(() => tok, NOW, {})
      expect(a.ok).toBe(st.state !== 'expired')
      expect(expiringSoonMs(a, NOW) !== null).toBe(st.state === 'expiring')
    }
  })
})

describe('expiringSoonMs (D-3)', () => {
  it('only inside the 3-day window', () => {
    const at = (s: number) => resolveAuth(() => makeJwt({ exp: (NOW + s) / 1000 }), NOW, {})
    expect(expiringSoonMs(at(EXPIRY_WARN_WINDOW_MS + 60_000), NOW)).toBeNull()
    expect(expiringSoonMs(at(EXPIRY_WARN_WINDOW_MS - 60_000), NOW)).toBe(EXPIRY_WARN_WINDOW_MS - 60_000)
    expect(expiringSoonMs(resolveAuth(() => 'opaque', NOW, {}), NOW)).toBeNull()
  })
})

describe('classifyAuthResponse (server contract)', () => {
  it.each([
    [401, { error: 'auth_required' }, { kind: 'fatal', reason: 'auth_required' }],
    [401, { error: 'token_expired' }, { kind: 'fatal', reason: 'token_expired' }],
    [401, { error: 'token_invalid' }, { kind: 'fatal', reason: 'token_invalid' }],
    [401, { code: 'token_expired' }, { kind: 'fatal', reason: 'token_expired' }],
    [403, { error: 'uid_mismatch' }, { kind: 'fatal', reason: 'uid_mismatch' }],
    [403, { code: 'uid_mismatch' }, { kind: 'fatal', reason: 'uid_mismatch' }],
    [503, { error: 'auth_unavailable' }, { kind: 'unavailable' }],
    [401, { error: 'Unauthorized: invalid or expired token' }, { kind: 'uncoded401' }],
    [401, undefined, { kind: 'uncoded401' }],
    [403, { error: 'session_limit' }, { kind: 'other' }],
    [403, undefined, { kind: 'other' }],
    [500, { error: 'token_expired' }, { kind: 'other' }],
  ])('%i %j → %j', (status, body, expected) => {
    expect(classifyAuthResponse(status as number, body)).toEqual(expected)
  })
})

describe('parseRetryAfterMs / sanitizeLoginCommand', () => {
  it('delta-seconds, HTTP-date, invalid, clamped', () => {
    expect(parseRetryAfterMs('30', NOW)).toBe(30_000)
    expect(parseRetryAfterMs(new Date(NOW + 5_000).toUTCString(), NOW)).toBe(5_000)
    expect(parseRetryAfterMs(new Date(NOW - 5_000).toUTCString(), NOW)).toBe(0)
    expect(parseRetryAfterMs('soon', NOW)).toBeNull()
    expect(parseRetryAfterMs(null, NOW)).toBeNull()
    expect(parseRetryAfterMs('999999', NOW)).toBe(RETRY_AFTER_MAX_MS)
  })
  it('loginCommand: plain commands only', () => {
    expect(sanitizeLoginCommand('detector-agent login')).toBe('detector-agent login')
    expect(sanitizeLoginCommand('ist login')).toBe('ist login')
    expect(sanitizeLoginCommand('a; rm -rf ~')).toBeUndefined()
    expect(sanitizeLoginCommand('x\u001b[2J')).toBeUndefined()
    expect(sanitizeLoginCommand(42)).toBeUndefined()
  })
  it('classifyAuthResponse carries a sanitised loginCommand', () => {
    expect(classifyAuthResponse(401, { error: 'token_expired', loginCommand: 'ist login' }))
      .toEqual({ kind: 'fatal', reason: 'token_expired', loginCommand: 'ist login' })
    expect(classifyAuthResponse(401, { error: 'token_expired', loginCommand: '$(evil)' }))
      .toEqual({ kind: 'fatal', reason: 'token_expired' })
  })
})

describe('authFatalMessage', () => {
  it('always names detector-agent login; env source adds env hint; preflight context', () => {
    const m = authFatalMessage('token_expired', 'env').join('\n')
    expect(m).toContain("IST login expired — run 'detector-agent login'")
    expect(m).toContain('IST_SESSION_TOKEN')
    expect(authFatalMessage('missing', 'file', 'not-started').join('\n')).toContain('was not started')
  })
})

describe('preflightAuth (detector-agent start|restart)', () => {
  beforeEach(() => { state.uid = 'u1'; state.token = undefined })
  it('no login → blocks', () => {
    state.uid = undefined
    expect(preflightAuth()?.join('\n')).toContain('IST login required')
  })
  it('no token / expired → blocks', () => {
    expect(preflightAuth()?.join('\n')).toContain('IST login required')
    state.token = makeJwt({ uid: 'u1', exp: Date.now() / 1000 - 1 })
    expect(preflightAuth()?.join('\n')).toContain('IST login expired')
  })
  it('uid mismatch → blocks; valid → null', () => {
    state.token = makeJwt({ uid: 'other', exp: Date.now() / 1000 + 3600 })
    expect(preflightAuth()?.join('\n')).toContain('uid_mismatch')
    state.token = makeJwt({ uid: 'u1', exp: Date.now() / 1000 + 3600 })
    expect(preflightAuth()).toBeNull()
  })
})
