/**
 * smon watch token preflight (incident 2026-09-30: expired JWT → blind smon).
 * Uses the REAL smon-core assessToken (single implementation with AuthGuard).
 */
import { describe, it, expect, vi } from 'vitest'
import * as core from '@ist/smon-core'
import { evaluateTokenPreflight, runTokenPreflight, loadAuthCore, type AuthCore } from '../cli/tokenPreflight.js'

const UID = 'SECRET-UID-77c1'
const SIG = 'SIGNATURE_SECRET_Pq3'
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.${SIG}`
const NOW = Date.UTC(2026, 8, 30, 10, 0, 0)
const sec = (ms: number) => Math.floor(ms / 1000)
const DAY = 86_400_000
const authCore = core as unknown as AuthCore

describe('evaluateTokenPreflight', () => {
  it('expired → refuse with detector-agent login guidance', () => {
    const r = evaluateTokenPreflight(jwt({ uid: UID, iat: sec(NOW - 30 * DAY), exp: sec(NOW - 60_000) }), { allowExpired: false, core: authCore, now: NOW })
    expect(r.ok).toBe(false)
    const text = r.lines.map((l) => l.text).join('\n')
    expect(r.lines.every((l) => l.level === 'error')).toBe(true)
    expect(text).toMatch(/token expired \(exp=.* iat=/)
    expect(text).toMatch(/detector-agent login/)
    expect(text).toMatch(/--allow-expired-token/)
  })

  it('expired + --allow-expired-token → start with a warning', () => {
    const r = evaluateTokenPreflight(jwt({ exp: sec(NOW - 1000) }), { allowExpired: true, core: authCore, now: NOW })
    expect(r.ok).toBe(true)
    expect(r.lines[0].level).toBe('warn')
    expect(r.lines.map((l) => l.text).join('\n')).toMatch(/EXPIRED.*--allow-expired-token/s)
  })

  it('≤3 days → warn, continue', () => {
    const r = evaluateTokenPreflight(jwt({ exp: sec(NOW + 2 * DAY + 3_600_000) }), { allowExpired: false, core: authCore, now: NOW })
    expect(r.ok).toBe(true)
    expect(r.lines).toHaveLength(1)
    expect(r.lines[0].level).toBe('warn')
    expect(r.lines[0].text).toMatch(/expires in 2d 1h/)
  })

  it('valid → one info line', () => {
    const r = evaluateTokenPreflight(jwt({ exp: sec(NOW + 20 * DAY) }), { allowExpired: false, core: authCore, now: NOW })
    expect(r).toEqual({ ok: true, lines: [{ level: 'info', text: expect.stringMatching(/^Token: +valid, expires in 20d 0h \(exp=/) }] })
  })

  it('missing / undecodable / no-exp → warn, continue', () => {
    for (const t of [undefined, 'garbage', jwt({ iat: 5 })]) {
      const r = evaluateTokenPreflight(t, { allowExpired: false, core: authCore, now: NOW })
      expect(r.ok).toBe(true)
      expect(r.lines.every((l) => l.level === 'warn')).toBe(true)
    }
  })

  it('older smon-core without the token API → warn, never refuse', () => {
    const r = evaluateTokenPreflight(jwt({ exp: sec(NOW - 1000) }), { allowExpired: false, core: null, now: NOW })
    expect(r.ok).toBe(true)
    expect(r.lines[0].text).toMatch(/preflight skipped/)
  })

  it('never prints the token, its signature, or the uid', () => {
    const tokens = [jwt({ uid: UID, exp: sec(NOW - 1) }), jwt({ uid: UID, exp: sec(NOW + DAY) }), jwt({ uid: UID, exp: sec(NOW + 9 * DAY) }), jwt({ uid: UID })]
    for (const t of tokens) {
      for (const allowExpired of [false, true]) {
        const text = evaluateTokenPreflight(t, { allowExpired, core: authCore, now: NOW }).lines.map((l) => l.text).join('\n')
        expect(text).not.toContain(SIG)
        expect(text).not.toContain(UID)
        expect(text).not.toContain(t)
        expect(text).not.toMatch(/eyJ/)
      }
    }
  })
})

describe('runTokenPreflight', () => {
  it('routes info → stdout, warn/error → stderr; returns ok', async () => {
    const out: string[] = []
    const err: string[] = []
    const ok = await runTokenPreflight({
      allowExpired: false,
      getToken: () => jwt({ exp: sec(NOW - 1) }),
      loadCore: async () => authCore,
      out: (l) => out.push(l), err: (l) => err.push(l), now: NOW,
    })
    expect(ok).toBe(false)
    expect(out).toHaveLength(0)
    expect(err.join('\n')).toMatch(/detector-agent login/)

    const out2: string[] = []
    expect(await runTokenPreflight({
      allowExpired: false, getToken: () => jwt({ exp: sec(NOW + 10 * DAY) }), loadCore: async () => authCore,
      out: (l) => out2.push(l), err: () => {}, now: NOW,
    })).toBe(true)
    expect(out2[0]).toMatch(/^Token:/)
  })

  it('a throwing token reader counts as missing (warn, continue)', async () => {
    const err: string[] = []
    const ok = await runTokenPreflight({
      allowExpired: false, getToken: () => { throw new Error('EACCES') }, loadCore: async () => authCore,
      out: () => {}, err: (l) => err.push(l), now: NOW,
    })
    expect(ok).toBe(true)
    expect(err.join('\n')).toMatch(/No IST session token/)
  })
})

describe('loadAuthCore', () => {
  it('returns the core when it exports the token API', async () => {
    expect(await loadAuthCore(async () => core)).not.toBeNull()
  })
  it('null for an older core / import failure (never throws)', async () => {
    expect(await loadAuthCore(async () => ({ SessionMonitor: class {} }))).toBeNull()
    expect(await loadAuthCore(async () => { throw new Error('boom') })).toBeNull()
    const spy = vi.fn()
    expect(await loadAuthCore(async () => new Proxy({}, { get: () => { spy(); throw new Error('x') } }))).toBeNull()
  })
})
