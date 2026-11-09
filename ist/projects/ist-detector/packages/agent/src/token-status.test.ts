/**
 * Token expiry handling for `detector-agent login | whoami` (incident 2026-09-30:
 * an expired token made `login` answer "Already logged in").
 *
 * Pure tests — cli-auth is injected as a fake; no real ~/.ist is read or written.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { getTokenStatus, needsReauth, describeTokenStatus, decodeJwtPayload, LOGIN_EXPIRY_SKEW_SEC } from './token-status.js'
import { runAuthCommand, type AuthModule } from './auth-cli.js'

const NOW = Date.parse('2026-09-30T12:00:00Z')
const nowSec = NOW / 1000
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (payload: Record<string, unknown>) => `${b64({ alg: 'HS256' })}.${b64(payload)}.sig-not-checked`

const EXPIRED = jwt({ uid: 'u1', iat: nowSec - 30 * 86400, exp: nowSec - 3600 })
const VALID = jwt({ uid: 'u1', iat: nowSec, exp: nowSec + 20 * 86400 })
const EXPIRING = jwt({ uid: 'u1', exp: nowSec + 86400 })
const IN_SKEW = jwt({ uid: 'u1', exp: nowSec + 30 })
const NO_EXP = jwt({ uid: 'u1' })
const BROKEN = 'not-a-jwt'

describe('getTokenStatus', () => {
  it('missing', () => expect(getTokenStatus(undefined).state).toBe('missing'))
  it('malformed: not 3 parts / bad base64 JSON / array payload', () => {
    expect(getTokenStatus(BROKEN).state).toBe('malformed')
    expect(getTokenStatus('a.@@@.c').state).toBe('malformed')
    expect(getTokenStatus(`x.${b64([1, 2])}.y`).state).toBe('malformed')
    expect(decodeJwtPayload('a..c')).toBeNull()
  })
  it('no exp claim → no-exp (treated as non-expiring, like cli-auth isTokenExpired)', () => {
    expect(getTokenStatus(NO_EXP, { nowMs: NOW }).state).toBe('no-exp')
    expect(needsReauth(getTokenStatus(NO_EXP, { nowMs: NOW }))).toBe(false)
  })
  it('expired (the 2026-09-30 case)', () => {
    const st = getTokenStatus(EXPIRED, { nowMs: NOW })
    expect(st.state).toBe('expired')
    expect(st.remainingSec).toBe(-3600)
    expect(needsReauth(st)).toBe(true)
  })
  it('within login skew counts as expired only when skew is applied', () => {
    expect(getTokenStatus(IN_SKEW, { nowMs: NOW }).state).toBe('expiring')
    expect(getTokenStatus(IN_SKEW, { nowMs: NOW, skewSec: LOGIN_EXPIRY_SKEW_SEC }).state).toBe('expired')
  })
  it('expiring (≤3d) vs valid', () => {
    expect(getTokenStatus(EXPIRING, { nowMs: NOW }).state).toBe('expiring')
    expect(getTokenStatus(VALID, { nowMs: NOW }).state).toBe('valid')
    expect(needsReauth(getTokenStatus(VALID, { nowMs: NOW }))).toBe(false)
  })
  it('descriptions never contain the token value', () => {
    for (const t of [EXPIRED, VALID, EXPIRING, IN_SKEW, NO_EXP, BROKEN]) {
      const d = describeTokenStatus(getTokenStatus(t, { nowMs: NOW }))
      expect(d).not.toContain(t)
      expect(d).not.toContain('sig-not-checked')
    }
    expect(describeTokenStatus(getTokenStatus(EXPIRED, { nowMs: NOW }))).toMatch(/EXPIRED at 2026-09-30T11:00:00.000Z \(1h 0m ago\)/)
  })
})

function fakeAuth(token: string | null, opts: { username?: string } = {}) {
  let stored: string | null = token
  const calls: string[] = []
  const auth: AuthModule = {
    readCredentials: () => (stored === null ? null : { token: stored, username: opts.username ?? 'alice' }),
    login: vi.fn(async () => {
      calls.push('login')
      if (stored !== null) { process.exitCode = 1; return } // cli-auth: "Already logged in"
      stored = VALID
    }),
    whoami: vi.fn(async () => {
      calls.push('whoami')
      if (stored === null) process.exitCode = 1
    }),
    logout: vi.fn(async () => { calls.push('logout'); stored = null }),
    loginWithIdP: vi.fn(async () => { calls.push('loginWithIdP'); stored = VALID; return { uid: 'u1', username: 'alice', apiUrl: 'https://api' } }),
  }
  return { auth, calls }
}

function capture() {
  const out: string[] = []
  const err: string[] = []
  return { out, err, log: (m: string) => out.push(m), error: (m: string) => err.push(m) }
}

describe('detector-agent login', () => {
  afterEach(() => { process.exitCode = undefined })

  it('EXPIRED stored token → re-authenticates (no "already logged in")', async () => {
    const { auth, calls } = fakeAuth(EXPIRED)
    const io = capture()
    const code = await runAuthCommand('login', [], { auth, nowMs: NOW, ...io })
    expect(code).toBe(0)
    expect(calls).toEqual(['loginWithIdP'])
    expect(io.out.join('\n')).toMatch(/not usable .*EXPIRED/)
    expect(io.out.join('\n')).not.toContain(EXPIRED)
  })

  it('token inside the 60s skew → re-authenticates', async () => {
    const { auth, calls } = fakeAuth(IN_SKEW)
    expect(await runAuthCommand('login', [], { auth, nowMs: NOW, ...capture() })).toBe(0)
    expect(calls).toEqual(['loginWithIdP'])
  })

  it('BROKEN (undecodable) stored token → re-authenticates', async () => {
    const { auth, calls } = fakeAuth(BROKEN)
    expect(await runAuthCommand('login', [], { auth, nowMs: NOW, ...capture() })).toBe(0)
    expect(calls).toEqual(['loginWithIdP'])
  })

  it('VALID stored token → legacy behaviour unchanged (cli-auth login, exit 1 "already logged in")', async () => {
    const { auth, calls } = fakeAuth(VALID)
    expect(await runAuthCommand('login', [], { auth, nowMs: NOW, ...capture() })).toBe(1)
    expect(calls).toEqual(['login'])
  })

  it('NO-EXP stored token → treated as valid (legacy path)', async () => {
    const { auth, calls } = fakeAuth(NO_EXP)
    await runAuthCommand('login', [], { auth, nowMs: NOW, ...capture() })
    expect(calls).toEqual(['login'])
  })

  it('--force on a VALID token → re-authenticates', async () => {
    const { auth, calls } = fakeAuth(VALID)
    expect(await runAuthCommand('login', ['--force'], { auth, nowMs: NOW, ...capture() })).toBe(0)
    expect(calls).toEqual(['loginWithIdP'])
  })

  it('not logged in → legacy cli-auth login flow', async () => {
    const { auth, calls } = fakeAuth(null)
    expect(await runAuthCommand('login', [], { auth, nowMs: NOW, ...capture() })).toBe(0)
    expect(calls).toEqual(['login'])
  })

  it('re-auth failure → exit 1 with message', async () => {
    const { auth } = fakeAuth(EXPIRED)
    auth.loginWithIdP = vi.fn(async () => { throw new Error('browser closed') })
    const io = capture()
    expect(await runAuthCommand('login', [], { auth, nowMs: NOW, ...io })).toBe(1)
    expect(io.err.join('\n')).toMatch(/Login failed: browser closed/)
  })

  it('old cli-auth without loginWithIdP → clear hint, exit 1', async () => {
    const { auth } = fakeAuth(EXPIRED)
    delete auth.loginWithIdP
    const io = capture()
    expect(await runAuthCommand('login', [], { auth, nowMs: NOW, ...io })).toBe(1)
    expect(io.err.join('\n')).toMatch(/logout.*login/)
  })
})

describe('detector-agent whoami', () => {
  afterEach(() => { process.exitCode = undefined })

  it('EXPIRED → prints expiry and exits non-zero', async () => {
    const { auth } = fakeAuth(EXPIRED)
    const io = capture()
    expect(await runAuthCommand('whoami', [], { auth, nowMs: NOW, ...io })).toBe(1)
    expect(io.err.join('\n')).toMatch(/EXPIRED at .* ago/)
  })
  it('BROKEN → exits non-zero', async () => {
    const { auth } = fakeAuth(BROKEN)
    expect(await runAuthCommand('whoami', [], { auth, nowMs: NOW, ...capture() })).toBe(1)
  })
  it('EXPIRING → warning, exit 0', async () => {
    const { auth } = fakeAuth(EXPIRING)
    const io = capture()
    expect(await runAuthCommand('whoami', [], { auth, nowMs: NOW, ...io })).toBe(0)
    expect(io.err.join('\n')).toMatch(/expires SOON .*in 1d 0h/)
  })
  it('VALID → remaining time, exit 0', async () => {
    const { auth } = fakeAuth(VALID)
    const io = capture()
    expect(await runAuthCommand('whoami', [], { auth, nowMs: NOW, ...io })).toBe(0)
    expect(io.out.join('\n')).toMatch(/valid until .*\(in 20d 0h\)/)
  })
  it('NO-EXP → present, exit 0', async () => {
    const { auth } = fakeAuth(NO_EXP)
    const io = capture()
    expect(await runAuthCommand('whoami', [], { auth, nowMs: NOW, ...io })).toBe(0)
    expect(io.out.join('\n')).toMatch(/no expiry claim/)
  })
  it('not logged in → cli-auth exit code preserved (1), no token line', async () => {
    const { auth } = fakeAuth(null)
    const io = capture()
    expect(await runAuthCommand('whoami', [], { auth, nowMs: NOW, ...io })).toBe(1)
    expect(io.out.concat(io.err).join('')).not.toMatch(/token:/)
  })
})

describe('detector-agent logout', () => {
  it('passthrough', async () => {
    const { auth, calls } = fakeAuth(VALID)
    expect(await runAuthCommand('logout', [], { auth, ...capture() })).toBe(0)
    expect(calls).toEqual(['logout'])
  })
})
