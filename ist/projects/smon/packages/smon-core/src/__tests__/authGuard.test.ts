/**
 * AuthGuard unit tests: claims decode, assessment, expiry milestones, 401 probe,
 * the auth-failed state machine, and the no-secret-leak invariant.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@ist/connection-config', () => ({
  getToken: vi.fn(() => undefined),
}))

import {
  AuthGuard,
  assessToken,
  decodeJwtClaims,
  describeTokenTimes,
  dueExpiryMilestone,
  formatRemaining,
  probeAuth,
  probeUrlFor,
  DAY_MS,
  DEFAULT_CONFIRM_DELAY_MS,
  OUTAGE_HINT,
  HOUR_MS,
  type ProbeResult,
} from '../authGuard.js'

const UID = 'SECRET-UID-4f9a'
const SIG = 'SIGNATURE_SECRET_q8Zx'
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
/** Fabricated JWT (not signed — decode never verifies). */
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.${SIG}`

const NOW = Date.UTC(2026, 8, 30, 12, 0, 0) // fixed clock (ms)
const sec = (ms: number) => Math.floor(ms / 1000)

describe('decodeJwtClaims', () => {
  it('returns only iat/exp — never uid/roles', () => {
    const c = decodeJwtClaims(jwt({ uid: UID, roles: ['admin'], iat: 100, exp: 200 }))
    expect(c).toEqual({ iat: 100, exp: 200 })
    expect(JSON.stringify(c)).not.toContain(UID)
  })
  it('null for malformed tokens; ignores non-numeric claims', () => {
    expect(decodeJwtClaims('not-a-jwt')).toBeNull()
    expect(decodeJwtClaims('a.b')).toBeNull()
    expect(decodeJwtClaims('a.!!!.c')).toBeNull()
    expect(decodeJwtClaims(`x.${b64([1, 2])}.y`)).toBeNull()
    expect(decodeJwtClaims(jwt({ exp: '200', iat: null }))).toEqual({})
  })
})

describe('assessToken', () => {
  it('classifies missing / undecodable / no-exp / expired / expiring / valid', () => {
    expect(assessToken(undefined, NOW).kind).toBe('missing')
    expect(assessToken('', NOW).kind).toBe('missing')
    expect(assessToken('garbage', NOW).kind).toBe('undecodable')
    expect(assessToken(jwt({ iat: 1 }), NOW)).toEqual({ kind: 'no-exp', iat: 1 })
    expect(assessToken(jwt({ exp: sec(NOW) - 1 }), NOW).kind).toBe('expired')
    expect(assessToken(jwt({ exp: sec(NOW) }), NOW).kind).toBe('expired') // exp == now → expired
    expect(assessToken(jwt({ exp: sec(NOW + 2 * DAY_MS) }), NOW).kind).toBe('expiring')
    expect(assessToken(jwt({ exp: sec(NOW + 3 * DAY_MS) }), NOW).kind).toBe('expiring') // boundary inclusive
    expect(assessToken(jwt({ exp: sec(NOW + 3 * DAY_MS) + 60 }), NOW).kind).toBe('valid')
  })
  it('describeTokenTimes prints exp/iat only', () => {
    const a = assessToken(jwt({ uid: UID, iat: sec(NOW), exp: sec(NOW + DAY_MS) }), NOW)
    const d = describeTokenTimes(a)
    expect(d).toMatch(/^exp=\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d\d:\d\d iat=/)
    expect(d).not.toContain(UID)
    expect(describeTokenTimes({ kind: 'missing' })).toBe('no token')
  })
  it('formatRemaining', () => {
    expect(formatRemaining(2 * DAY_MS + 3 * HOUR_MS)).toBe('2d 3h')
    expect(formatRemaining(5 * HOUR_MS + 12 * 60000)).toBe('5h 12m')
    expect(formatRemaining(42 * 60000)).toBe('42m')
    expect(formatRemaining(10_000)).toBe('<1m')
  })
})

describe('dueExpiryMilestone', () => {
  it('fires D-3, D-1, 1h, expired once each, in order', () => {
    const sent = new Set<string>()
    expect(dueExpiryMilestone(4 * DAY_MS, sent)).toBeNull()
    expect(dueExpiryMilestone(3 * DAY_MS, sent)?.key).toBe('D-3')
    expect(dueExpiryMilestone(2 * DAY_MS, sent)).toBeNull()
    expect(dueExpiryMilestone(DAY_MS - 1, sent)?.key).toBe('D-1')
    expect(dueExpiryMilestone(DAY_MS - 2, sent)).toBeNull()
    expect(dueExpiryMilestone(HOUR_MS, sent)?.key).toBe('1h')
    expect(dueExpiryMilestone(1, sent)).toBeNull()
    expect(dueExpiryMilestone(0, sent)?.key).toBe('expired')
    expect(dueExpiryMilestone(-5, sent)).toBeNull()
  })
  it('a late start announces only the most urgent crossed milestone', () => {
    const sent = new Set<string>()
    expect(dueExpiryMilestone(12 * HOUR_MS, sent)?.key).toBe('D-1')
    expect([...sent].sort()).toEqual(['D-1', 'D-3'])
    expect(dueExpiryMilestone(11 * HOUR_MS, sent)).toBeNull()
  })
})

describe('probe', () => {
  it('probeUrlFor maps ws(s) → http(s) /api/monitor/sessions', () => {
    expect(probeUrlFor('wss://api.ism.microwiseai.com/ws')).toBe('https://api.ism.microwiseai.com/api/monitor/sessions')
    expect(probeUrlFor('wss://api.ism.microwiseai.com')).toBe('https://api.ism.microwiseai.com/api/monitor/sessions')
    expect(probeUrlFor('ws://localhost:3100/ws?x=1')).toBe('http://localhost:3100/api/monitor/sessions')
    expect(probeUrlFor('http://h:1')).toBe('http://h:1/api/monitor/sessions')
    expect(probeUrlFor('ftp://h')).toBeNull()
    expect(probeUrlFor('::bad')).toBeNull()
  })
  it('maps status codes; sends Bearer; never throws', async () => {
    const seen: any[] = []
    const f = (status: number) => async (url: string, init: any) => { seen.push({ url, init }); return { status } }
    expect(await probeAuth('wss://h/ws', 'T', f(401))).toBe('unauthorized')
    expect(await probeAuth('wss://h/ws', 'T', f(403))).toBe('unauthorized')
    expect(await probeAuth('wss://h/ws', 'T', f(200))).toBe('ok')
    expect(await probeAuth('wss://h/ws', 'T', f(502))).toBe('unknown')
    expect(await probeAuth('wss://h/ws', 'T', async () => { throw new Error('ECONNREFUSED') })).toBe('unknown')
    expect(await probeAuth('bad url', 'T', f(200))).toBe('unknown')
    expect(seen[0].init.headers.Authorization).toBe('Bearer T')
    expect(seen[0].init.method).toBe('GET')
    await probeAuth('wss://h/ws', undefined, f(401))
    expect(seen[seen.length - 1].init.headers.Authorization).toBeUndefined()
  })
})

// ─── State machine ───

// confirmDelayMs defaults to 0 here: these tests cover the state machine AFTER a
// (confirmed) 401. The 30 s confirm re-probe itself is covered in '401 confirm re-probe'.
function makeGuard(opts: { token?: () => string | undefined; probe?: (t: string | undefined) => Promise<ProbeResult>; now?: () => number; pollIntervalMs?: number; confirmDelayMs?: number } = {}) {
  const logs: string[] = []
  const notes: Array<{ type: string; msg: string }> = []
  const reconnect = vi.fn(async () => {})
  let tokenValue: string | undefined = jwt({ uid: UID, iat: sec(NOW - DAY_MS), exp: sec(NOW + 20 * DAY_MS) })
  const probe = vi.fn(opts.probe ?? (async () => 'unauthorized' as ProbeResult))
  const guard = new AuthGuard(
    {
      getToken: opts.token ?? (() => tokenValue),
      probe,
      now: opts.now ?? (() => Date.now()),
      probeIntervalMs: 5 * 60_000,
      pollIntervalMs: opts.pollIntervalMs ?? 15_000,
      confirmDelayMs: opts.confirmDelayMs ?? 0,
    },
    { serverUrl: 'wss://h/ws', log: (m) => logs.push(m), notify: (type, msg) => notes.push({ type, msg }), reconnect }
  )
  return {
    guard, logs, notes, reconnect, probe,
    setToken: (t: string | undefined) => { tokenValue = t },
    currentToken: () => tokenValue,
  }
}

describe('AuthGuard', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
  afterEach(() => vi.useRealTimers())

  it('probes only after N consecutive misses, rate-limited to one per interval', async () => {
    const h = makeGuard({ probe: async () => 'unknown' })
    h.guard.onNoStatusStreak(1)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).not.toHaveBeenCalled()
    h.guard.onNoStatusStreak(2)
    h.guard.onNoStatusStreak(3) // concurrent / within window → coalesced
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    h.guard.onNoStatusStreak(4)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).toHaveBeenCalledTimes(1) // still inside 5 min
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    h.guard.onNoStatusStreak(5)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).toHaveBeenCalledTimes(2)
    expect(h.guard.authFailed).toBe(false)
    expect(h.notes).toHaveLength(0)
  })

  it('401 → auth-failed + exactly one ERROR escalation with the re-login hint', async () => {
    const h = makeGuard()
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.guard.authFailed).toBe(true)
    expect(h.notes).toHaveLength(1)
    expect(h.notes[0].type).toBe('error')
    expect(h.notes[0].msg).toMatch(/HTTP 401/)
    expect(h.notes[0].msg).toMatch(/detector-agent login/)
    expect(h.notes[0].msg).toMatch(/exp=/)

    // Further misses are ignored; slow re-probes that still say 401 do not re-escalate.
    h.guard.onNoStatusStreak(9)
    h.guard.start()
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(h.probe.mock.calls.length).toBeGreaterThanOrEqual(3) // backoff re-probes (5 min)
    expect(h.probe.mock.calls.length).toBeLessThanOrEqual(8)
    expect(h.notes.filter((n) => n.type === 'error')).toHaveLength(1)
    h.guard.stop()
  })

  it('names an expired/missing token as the cause', async () => {
    const h = makeGuard()
    h.setToken(jwt({ exp: sec(NOW - HOUR_MS) }))
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.notes[0].msg).toMatch(/token expired \(exp=/)

    const m = makeGuard()
    m.setToken(undefined)
    m.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(m.notes[0].msg).toMatch(/no IST session token found/)
  })

  it('credentials change while auth-failed → reconnect + one "re-authenticated" notice', async () => {
    let result: ProbeResult = 'unauthorized'
    const h = makeGuard({ probe: async () => result })
    h.guard.start()
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.guard.authFailed).toBe(true)

    // Owner runs detector-agent login → new token on disk; server now accepts.
    result = 'ok'
    h.setToken(jwt({ uid: UID, iat: sec(NOW), exp: sec(NOW + 30 * DAY_MS) }))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.reconnect).toHaveBeenCalledTimes(1)
    expect(h.guard.authFailed).toBe(false)
    const infos = h.notes.filter((n) => n.type === 'info')
    expect(infos).toHaveLength(1)
    expect(infos[0].msg).toMatch(/Re-authenticated/)

    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(h.reconnect).toHaveBeenCalledTimes(1)
    expect(h.notes.filter((n) => n.type === 'info')).toHaveLength(1)
    h.guard.stop()
  })

  it('new credentials that are expired do not trigger a reconnect; still-401 after reconnect does not re-escalate', async () => {
    let result: ProbeResult = 'unauthorized'
    const h = makeGuard({ probe: async () => result })
    h.guard.start()
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)

    h.setToken(jwt({ exp: sec(NOW - 60) }))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.reconnect).not.toHaveBeenCalled()

    h.setToken(jwt({ exp: sec(NOW + 10 * DAY_MS) }))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.reconnect).toHaveBeenCalledTimes(1)
    expect(h.guard.authFailed).toBe(true) // server still says 401
    expect(h.notes.filter((n) => n.type === 'error')).toHaveLength(1)
    expect(h.notes.filter((n) => n.type === 'info')).toHaveLength(0)
    h.guard.stop()
  })

  it('slow re-probe returning ok while auth-failed recovers by itself', async () => {
    let result: ProbeResult = 'unauthorized'
    const h = makeGuard({ probe: async () => result })
    h.guard.start()
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)
    result = 'ok'
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 15_000)
    expect(h.reconnect).toHaveBeenCalledTimes(1)
    expect(h.guard.authFailed).toBe(false)
    h.guard.stop()
  })

  it('a real status clears auth-failed (probe false positive safety)', async () => {
    const h = makeGuard()
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.guard.authFailed).toBe(true)
    h.guard.onStatusReceived()
    expect(h.guard.authFailed).toBe(false)
  })

  it('failed reconnect keeps auth-failed and does not throw', async () => {
    let result: ProbeResult = 'unauthorized'
    const h = makeGuard({ probe: async () => result })
    h.reconnect.mockRejectedValueOnce(new Error('Detection server required but unavailable'))
    h.guard.start()
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)
    result = 'ok'
    h.setToken(jwt({ exp: sec(NOW + 10 * DAY_MS) }))
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.guard.authFailed).toBe(true)
    expect(h.logs.some((l) => /reconnect after credentials updated failed/.test(l))).toBe(true)
    h.guard.stop()
  })

  it('expiry milestones: D-3, D-1, 1h, expired — each once, reset for a new token', async () => {
    const exp = sec(NOW + 3 * DAY_MS + 30 * 60_000)
    const h = makeGuard({ pollIntervalMs: 10 * 60_000 }) // coarse poll: 30 simulated days
    h.setToken(jwt({ iat: sec(NOW), exp }))
    h.guard.start()
    const warn = () => h.notes.filter((n) => n.type === 'warning').map((n) => n.msg)
    expect(warn()).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(31 * 60_000) // → D-3
    expect(warn()).toHaveLength(1)
    expect(warn()[0]).toMatch(/\(D-3; exp=/)
    await vi.advanceTimersByTimeAsync(DAY_MS) // still before D-1
    expect(warn()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(DAY_MS) // → D-1
    expect(warn()).toHaveLength(2)
    expect(warn()[1]).toMatch(/D-1/)
    await vi.advanceTimersByTimeAsync(23 * HOUR_MS) // → 1h
    expect(warn()).toHaveLength(3)
    expect(warn()[2]).toMatch(/1h/)
    await vi.advanceTimersByTimeAsync(HOUR_MS) // → expired
    const errs = h.notes.filter((n) => n.type === 'error')
    expect(errs).toHaveLength(1)
    expect(errs[0].msg).toMatch(/EXPIRED/)
    await vi.advanceTimersByTimeAsync(DAY_MS)
    expect(h.notes).toHaveLength(4) // nothing repeated

    // re-login → fresh token, far from expiry → no notices, milestones re-armed
    h.setToken(jwt({ iat: sec(Date.now()), exp: sec(Date.now() + 30 * DAY_MS) }))
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(h.notes).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(27 * DAY_MS + HOUR_MS)
    expect(h.notes.filter((n) => n.type === 'warning')).toHaveLength(4) // new D-3
    h.guard.stop()
  })

  it('default reader uses @ist/connection-config getToken', async () => {
    const cc = await import('@ist/connection-config')
    const token = jwt({ exp: sec(NOW + 2 * DAY_MS) })
    vi.mocked(cc.getToken).mockReturnValue(token)
    const notes: string[] = []
    const g = new AuthGuard({ probe: async () => 'ok' }, { serverUrl: 'wss://h', log: () => {}, notify: (_t, m) => notes.push(m), reconnect: async () => {} })
    g.start()
    expect(cc.getToken).toHaveBeenCalled()
    expect(notes[0]).toMatch(/D-3/)
    g.stop()
  })

  it('never leaks the token, its signature, or the uid into logs/notifications', async () => {
    let result: ProbeResult = 'unauthorized'
    const h = makeGuard({ probe: async () => result })
    h.setToken(jwt({ uid: UID, iat: sec(NOW), exp: sec(NOW + 2 * DAY_MS) }))
    h.guard.start()
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)
    result = 'ok'
    h.setToken(jwt({ uid: UID, iat: sec(NOW), exp: sec(NOW + 30 * DAY_MS) }))
    await vi.advanceTimersByTimeAsync(15_000)
    h.guard.stop()
    const all = [...h.logs, ...h.notes.map((n) => n.msg)].join('\n')
    expect(h.notes.length).toBeGreaterThanOrEqual(3) // D-3 warning, ERROR, info
    expect(all).not.toContain(SIG)
    expect(all).not.toContain(UID)
    expect(all).not.toContain(h.currentToken()!)
    expect(all).not.toMatch(/Bearer/i)
    expect(all).not.toMatch(/eyJ/) // no base64 JSON segments
  })
})

describe('AuthGuard — 401 confirm re-probe (A-1)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
  afterEach(() => vi.useRealTimers())

  it('default confirm delay is 30 s', () => expect(DEFAULT_CONFIRM_DELAY_MS).toBe(30_000))

  it('401 → 200 on re-probe → no ERROR, not auth-failed', async () => {
    let n = 0
    const h = makeGuard({ probe: async () => (n++ === 0 ? 'unauthorized' : 'ok'), confirmDelayMs: 30_000 })
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).toHaveBeenCalledTimes(1)
    expect(h.guard.authFailed).toBe(false)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(h.probe).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.probe).toHaveBeenCalledTimes(2)
    expect(h.guard.authFailed).toBe(false)
    expect(h.notes).toHaveLength(0)
  })

  it('401 → 401 on re-probe → auth-failed + exactly 1 ERROR (with the outage hint)', async () => {
    const h = makeGuard({ confirmDelayMs: 30_000 })
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.probe).toHaveBeenCalledTimes(2)
    expect(h.guard.authFailed).toBe(true)
    const errors = h.notes.filter((n) => n.type === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0].msg).toContain(OUTAGE_HINT)
    expect(errors[0].msg).toMatch(/HTTP 401, confirmed 30s later/)
  })

  it('401 → unknown on re-probe → no ERROR; later probes stay rate-limited', async () => {
    let n = 0
    const h = makeGuard({ probe: async () => (n++ === 0 ? 'unauthorized' : 'unknown'), confirmDelayMs: 30_000 })
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.notes).toHaveLength(0)
    h.guard.onNoStatusStreak(3)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).toHaveBeenCalledTimes(2) // within 5 min of the confirm probe
  })

  it('single-flight: misses during the confirm window do not probe or schedule again', async () => {
    const h = makeGuard({ confirmDelayMs: 30_000 })
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 3; i < 10; i++) h.guard.onNoStatusStreak(i)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.probe).toHaveBeenCalledTimes(1)
    expect(h.logs.filter((l) => /re-probing in 30s/.test(l))).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.probe).toHaveBeenCalledTimes(2)
    expect(h.notes.filter((n) => n.type === 'error')).toHaveLength(1)
  })

  it('stop() cancels a pending confirm (no probe, no ERROR after stop)', async () => {
    const h = makeGuard({ confirmDelayMs: 30_000 })
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)
    h.guard.stop()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.probe).toHaveBeenCalledTimes(1)
    expect(h.notes).toHaveLength(0)
  })

  it('never logs the token or auth headers during confirm', async () => {
    const h = makeGuard({ confirmDelayMs: 30_000 })
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(30_000)
    const all = [...h.logs, ...h.notes.map((n) => n.msg)].join('\n')
    expect(all).not.toContain(h.currentToken()!)
    expect(all).not.toMatch(/Bearer|Authorization/)
  })
})
