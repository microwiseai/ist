/**
 * SessionMonitor × AuthGuard wiring (incident 2026-09-30 regression).
 *
 * The server refuses the reader connection (expired token) → no status ever
 * arrives. Before: resubscribe every 30s forever + manager WARNING noise, and
 * the auth error was never surfaced. Now: probe after 2 misses → 401 → one
 * ERROR, no more resubscribes/WARNINGs; re-login → reconnect + one info notice.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('child_process', () => ({ execSync: vi.fn(() => '') }))
vi.mock('@ist/messenger-inbox', () => ({ InboxProcessor: class { start() {} stop() {} } }))
vi.mock('@ist/connection-config', () => ({
  getDetectionServer: vi.fn(() => 'wss://example.test/ws'),
  getLoggedInUserId: vi.fn(() => 'test-user'),
  getToken: vi.fn(() => undefined),
}))
let statusCb: ((s: any) => void) | null = null
let subscribeCount = 0
let clientsCreated = 0
vi.mock('@ist/detector-client', () => ({
  DetectionClient: class {
    isConnected = true
    constructor() { clientsCreated++ }
    onStatus(_n: string, cb: (s: any) => void) { statusCb = cb; subscribeCount++; return () => {} }
    onConnect(cb: () => void) { setTimeout(cb, 0) }
    onDisconnect() {}
    onError() {}
    getStatus() { return undefined }
    async connect() {}
    disconnect() {}
  },
}))

import { SessionMonitor } from '../monitor.js'
import { execSync } from 'child_process'
import type { ProbeResult } from '../authGuard.js'

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'HS256' })}.${b64(claims)}.SIG_SECRET`
const sec = (ms: number) => Math.floor(ms / 1000)
const DAY = 86_400_000

function harness(authGuard: any) {
  const monitor = new SessionMonitor(['w'], { notifySession: 'm', interval: 1500, dryRun: true, authGuard })
  const notes: Array<{ session: string; type: string; msg: string }> = []
  const logs: string[] = []
  const notifier = (monitor as any).notifier
  vi.spyOn(notifier, 'notify').mockImplementation((...a: any[]) => { notes.push({ session: a[0], type: a[1], msg: a[2] }) })
  vi.spyOn(notifier, 'log').mockImplementation((m: any) => { logs.push(String(m)) })
  return { monitor, notes, logs }
}

describe('SessionMonitor auth guard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statusCb = null
    subscribeCount = 0
    clientsCreated = 0
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
      return ''
    }) as any)
  })
  afterEach(() => vi.useRealTimers())

  it('401 → one ERROR, resubscribe loop + 30s WARNINGs stop; re-login → reconnect + one info', async () => {
    let token = jwt({ iat: sec(Date.now() - 30 * DAY), exp: sec(Date.now() - 60_000) }) // expired
    let probeResult: ProbeResult = 'unauthorized'
    const probe = vi.fn(async () => probeResult)
    const h = harness({ getToken: () => token, probe })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)

    // The token is already expired at start → the 'expired' milestone ERROR (once).
    expect(h.notes.filter((n) => n.type === 'error')).toHaveLength(1)
    expect(h.notes[0].msg).toMatch(/EXPIRED/)
    expect(h.notes[0].session).toBe('smon(w)')

    await vi.advanceTimersByTimeAsync(2 * 31_500) // 2 no-status resubscribes → probe → 401
    expect(probe).toHaveBeenCalledTimes(1)
    expect((h.monitor as any).authGuard.authFailed).toBe(false) // A-1: first 401 is confirmed first
    await vi.advanceTimersByTimeAsync(30_000) // confirm re-probe → 401 again
    expect(probe).toHaveBeenCalledTimes(2)
    expect((h.monitor as any).authGuard.authFailed).toBe(true)
    const errors = () => h.notes.filter((n) => n.type === 'error')
    // Same root cause (this expired token) → still ONE ERROR for the incident.
    expect(errors()).toHaveLength(1)
    expect(errors()[0].msg).toMatch(/blind.*detector-agent login/s)

    const subsAtFailure = subscribeCount
    await vi.advanceTimersByTimeAsync(20 * 31_500) // ~10 min of blindness
    expect(subscribeCount).toBe(subsAtFailure) // no more resubscribes
    expect(h.notes.filter((n) => n.type === 'warning')).toHaveLength(0) // no 5-streak / 30s WARNING
    expect(errors()).toHaveLength(1) // no re-escalation

    // Owner re-logs in → credentials change → reconnect (new client) + one info notice.
    probeResult = 'ok'
    token = jwt({ iat: sec(Date.now()), exp: sec(Date.now() + 30 * DAY) })
    const clientsBefore = clientsCreated
    await vi.advanceTimersByTimeAsync(15_000)
    expect(clientsCreated).toBe(clientsBefore + 1)
    expect((h.monitor as any).authGuard.authFailed).toBe(false)
    const infos = h.notes.filter((n) => n.type === 'info')
    expect(infos).toHaveLength(1)
    expect(infos[0].msg).toMatch(/Re-authenticated/)

    // Status flows again → normal operation.
    statusCb!({ primary: 'idle' })
    await vi.advanceTimersByTimeAsync(1500)
    expect((h.monitor as any).sessions.get('w').serverStatus).toEqual({ primary: 'idle' })

    const all = [...h.logs, ...h.notes.map((n) => n.msg)].join('\n')
    expect(all).not.toContain('SIG_SECRET')
    expect(all).not.toContain(token)
    h.monitor.stop()
  })

  it('token not locally expired but rejected (revoked / secret rotated) → exactly one 401 ERROR', async () => {
    const token = jwt({ exp: sec(Date.now() + 10 * DAY) })
    const h = harness({ getToken: () => token, probe: async () => 'unauthorized' as ProbeResult })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(20 * 31_500)
    const errors = h.notes.filter((n) => n.type === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0].msg).toMatch(/HTTP 401.*token rejected.*detector-agent login/s)
    expect(h.notes.filter((n) => n.type === 'warning')).toHaveLength(0)
    h.monitor.stop()
  })

  // A-1 (qa): requireVerifiedUid also answers 401 when identity-api is unreachable.
  it('A-1 401 then 200 on the 30s confirm re-probe → no ERROR, no auth-failed', async () => {
    const token = jwt({ exp: sec(Date.now() + 10 * DAY) })
    let n = 0
    const probe = vi.fn(async () => (n++ === 0 ? 'unauthorized' : 'ok') as ProbeResult)
    const h = harness({ getToken: () => token, probe })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(2 * 31_500 + 30_000)
    expect(probe).toHaveBeenCalledTimes(2)
    expect((h.monitor as any).authGuard.authFailed).toBe(false)
    expect(h.notes.filter((n) => n.type === 'error')).toHaveLength(0)
    expect(h.logs.some((l) => /earlier 401 was transient/.test(l))).toBe(true)
    h.monitor.stop()
  })

  it('A-1 401 → 401 on the confirm re-probe → exactly one ERROR with the outage hint', async () => {
    const token = jwt({ exp: sec(Date.now() + 10 * DAY) })
    const probe = vi.fn(async () => 'unauthorized' as ProbeResult)
    const h = harness({ getToken: () => token, probe })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(2 * 31_500 + 30_000)
    expect(probe).toHaveBeenCalledTimes(2)
    const errors = h.notes.filter((n) => n.type === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0].msg).toMatch(/HTTP 401, confirmed 30s later/)
    expect(errors[0].msg).toMatch(/identity-api\/server outage; if login does not help, check the server/)
    const all = [...h.logs, ...h.notes.map((n) => n.msg)].join('\n')
    expect(all).not.toContain(token)
    expect(all).not.toMatch(/Bearer|Authorization/)
    h.monitor.stop()
  })

  it('probe ok (auth fine) keeps the existing resubscribe alert behavior', async () => {
    const token = jwt({ exp: sec(Date.now() + 30 * DAY) })
    const probe = vi.fn(async () => 'ok' as ProbeResult)
    const h = harness({ getToken: () => token, probe })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(6 * 31_500)
    expect(probe).toHaveBeenCalledTimes(1) // rate-limited (5 min)
    const warns = h.notes.filter((n) => n.type === 'warning')
    expect(warns).toHaveLength(1)
    expect(warns[0].msg).toMatch(/after 5 consecutive resubscribes/)
    expect(h.notes.filter((n) => n.type === 'error')).toHaveLength(0)
    h.monitor.stop()
  })

  it('authGuard off (core default) → no probe, no auth timers', async () => {
    const h = harness(undefined)
    expect((h.monitor as any).authGuard).toBeNull()
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    await vi.advanceTimersByTimeAsync(6 * 31_500)
    expect(h.notes.filter((n) => n.type === 'warning')).toHaveLength(1)
    h.monitor.stop()
  })

  it('stop() stops the guard timer', async () => {
    const getToken = vi.fn(() => jwt({ exp: sec(Date.now() + 30 * DAY) }))
    const h = harness({ getToken, probe: async () => 'ok' })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    h.monitor.stop()
    const n = getToken.mock.calls.length
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(getToken.mock.calls.length).toBe(n)
  })
})
