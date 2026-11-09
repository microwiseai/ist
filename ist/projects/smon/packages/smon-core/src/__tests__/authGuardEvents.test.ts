/**
 * AuthGuard event path: detector-client ≥0.8 `onAuthError` is feature-detected
 * and used as the primary signal. The probe becomes a fallback, and escalation
 * stays once even when event and probe overlap. Mocked clients only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@ist/connection-config', () => ({ getToken: vi.fn(() => undefined) }))

import { AuthGuard, supportsAuthEvents, type ProbeResult, type AuthErrorLike } from '../authGuard.js'

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'HS256' })}.${b64(claims)}.SIG_EVT_SECRET`
const sec = (ms: number) => Math.floor(ms / 1000)
const DAY = 86_400_000
const NOW = Date.UTC(2026, 8, 30, 12, 0, 0)

class FakeClient {
  handlers = new Set<(e: AuthErrorLike) => void>()
  onAuthError(h: (e: AuthErrorLike) => void) { this.handlers.add(h); return () => this.handlers.delete(h) }
  emit(e: AuthErrorLike = { reason: 'invalid_token', source: 'error', hadToken: true }) { for (const h of [...this.handlers]) h(e) }
}

function makeGuard(probe: () => Promise<ProbeResult> = async () => 'unknown') {
  let token: string | undefined = jwt({ iat: sec(NOW), exp: sec(NOW + 20 * DAY) })
  const notes: Array<{ type: string; msg: string }> = []
  const logs: string[] = []
  const reconnect = vi.fn(async () => {})
  const probeFn = vi.fn(probe)
  const guard = new AuthGuard(
    { getToken: () => token, probe: probeFn, pollIntervalMs: 15_000, probeIntervalMs: 5 * 60_000, eventSettleMs: 2000, confirmDelayMs: 0 },
    { serverUrl: 'wss://h/ws', log: (m) => logs.push(m), notify: (type, msg) => notes.push({ type, msg }), reconnect }
  )
  return { guard, notes, logs, reconnect, probe: probeFn, setToken: (t: string | undefined) => { token = t } }
}

describe('supportsAuthEvents', () => {
  it('feature-detects onAuthError', () => {
    expect(supportsAuthEvents(new FakeClient())).toBe(true)
    expect(supportsAuthEvents({ onStatus() {} })).toBe(false) // 0.7.x shape
    expect(supportsAuthEvents(null)).toBe(false)
    expect(supportsAuthEvents(new Proxy({}, { get() { throw new Error('x') } }))).toBe(false)
  })
})

describe('AuthGuard event path', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
  afterEach(() => vi.useRealTimers())

  it('0.7.x client (no onAuthError) → probe path unchanged', async () => {
    const h = makeGuard(async () => 'unauthorized')
    h.guard.attachClient({ onStatus() {} })
    expect(h.guard.usesAuthEvents).toBe(false)
    h.guard.onNoStatusStreak(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).toHaveBeenCalledTimes(2) // 401 + confirm re-probe (confirmDelayMs 0 here)
    expect(h.guard.authFailed).toBe(true)
  })

  it('auth event → auth-failed immediately, one ERROR naming the reader-gate reason, no probe', async () => {
    const h = makeGuard()
    const c = new FakeClient()
    h.guard.attachClient(c)
    expect(h.guard.usesAuthEvents).toBe(true)
    c.emit({ reason: 'invalid_token', source: 'auth_required', hadToken: true })
    expect(h.guard.authFailed).toBe(true)
    expect(h.probe).not.toHaveBeenCalled()
    expect(h.notes).toHaveLength(1)
    expect(h.notes[0].type).toBe('error')
    expect(h.notes[0].msg).toMatch(/reader gate: invalid_token via auth_required/)
    expect(h.notes[0].msg).toMatch(/detector-agent login/)
    c.emit() // same connection / repeat → no second escalation
    c.emit({ reason: 'token_required', source: 'error' })
    expect(h.notes).toHaveLength(1)
  })

  it('event + probe overlap → still one ERROR (either order)', async () => {
    const a = makeGuard(async () => 'unauthorized')
    const ca = new FakeClient()
    a.guard.attachClient(ca)
    a.guard.onNoStatusStreak(4) // fallback probe first
    await vi.advanceTimersByTimeAsync(0)
    ca.emit()
    expect(a.notes.filter((n) => n.type === 'error')).toHaveLength(1)

    const b = makeGuard(async () => 'unauthorized')
    const cb = new FakeClient()
    b.guard.attachClient(cb)
    cb.emit() // event first
    b.guard.start()
    await vi.advanceTimersByTimeAsync(20 * 60_000) // slow re-probes (401) meanwhile
    expect(b.probe).toHaveBeenCalled()
    expect(b.notes.filter((n) => n.type === 'error')).toHaveLength(1)
    b.guard.stop()
  })

  it('probe is a fallback with events: threshold 4 misses instead of 2', async () => {
    const h = makeGuard(async () => 'unknown')
    h.guard.attachClient(new FakeClient())
    h.guard.onNoStatusStreak(2)
    h.guard.onNoStatusStreak(3)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).not.toHaveBeenCalled()
    h.guard.onNoStatusStreak(4)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.probe).toHaveBeenCalledTimes(1)
  })

  it('expired token: expired milestone and auth event → one ERROR', async () => {
    const h = makeGuard()
    h.setToken(jwt({ exp: sec(NOW - 60_000) }))
    const c = new FakeClient()
    h.guard.attachClient(c)
    c.emit()
    h.guard.start() // expired milestone after the event → log only
    await vi.advanceTimersByTimeAsync(0)
    expect(h.notes.filter((n) => n.type === 'error')).toHaveLength(1)
    h.guard.stop()
  })

  it('re-login → reauth; a rejection during the settle window keeps auth-failed (no info, no 2nd ERROR)', async () => {
    const h = makeGuard(async () => 'ok') // REST probe would even say ok
    const c = new FakeClient()
    h.guard.attachClient(c)
    h.reconnect.mockImplementation(async () => { setTimeout(() => c.emit(), 500) }) // new conn rejected
    h.guard.start()
    c.emit()
    h.setToken(jwt({ exp: sec(NOW + 30 * DAY) }))
    await vi.advanceTimersByTimeAsync(15_000 + 2_500)
    expect(h.reconnect).toHaveBeenCalledTimes(1)
    expect(h.guard.authFailed).toBe(true)
    expect(h.notes.filter((n) => n.type === 'info')).toHaveLength(0)
    expect(h.notes.filter((n) => n.type === 'error')).toHaveLength(1)
    h.guard.stop()
  })

  it('re-login → reauth accepted → one "Re-authenticated" info', async () => {
    const h = makeGuard(async () => 'ok')
    const c = new FakeClient()
    h.guard.attachClient(c)
    h.guard.start()
    c.emit()
    h.setToken(jwt({ exp: sec(NOW + 30 * DAY) }))
    await vi.advanceTimersByTimeAsync(15_000 + 2_500)
    expect(h.reconnect).toHaveBeenCalledTimes(1)
    expect(h.guard.authFailed).toBe(false)
    const infos = h.notes.filter((n) => n.type === 'info')
    expect(infos).toHaveLength(1)
    expect(infos[0].msg).toMatch(/Re-authenticated/)
    // A later, genuinely new rejection is a new episode → escalates again (once).
    c.emit()
    expect(h.notes.filter((n) => n.type === 'error')).toHaveLength(2)
    h.guard.stop()
  })

  it('re-attach detaches the previous client; stop() detaches', () => {
    const h = makeGuard()
    const c1 = new FakeClient()
    const c2 = new FakeClient()
    h.guard.attachClient(c1)
    h.guard.attachClient(c2)
    expect(c1.handlers.size).toBe(0)
    expect(c2.handlers.size).toBe(1)
    h.guard.stop()
    expect(c2.handlers.size).toBe(0)
    c1.emit(); c2.emit()
    expect(h.guard.authFailed).toBe(false)
  })

  it('an onAuthError that throws falls back to probe mode', () => {
    const h = makeGuard()
    h.guard.attachClient({ onAuthError() { throw new Error('boom') } })
    expect(h.guard.usesAuthEvents).toBe(false)
  })

  it('never leaks the token or signature', async () => {
    const h = makeGuard(async () => 'ok')
    const c = new FakeClient()
    h.guard.attachClient(c)
    h.guard.start()
    c.emit({ reason: 'invalid_token', source: 'error', hadToken: true })
    h.setToken(jwt({ exp: sec(NOW + 30 * DAY) }))
    await vi.advanceTimersByTimeAsync(20_000)
    h.guard.stop()
    const all = [...h.logs, ...h.notes.map((n) => n.msg)].join('\n')
    expect(all).not.toContain('SIG_EVT_SECRET')
    expect(all).not.toMatch(/eyJ|Bearer/)
  })
})
