/**
 * SessionMonitor with an event-capable detection client (detector-client ≥0.8
 * shape, mocked): onAuthError drives auth-failed, recovery uses
 * client.reauthenticate() on the SAME client (no new client).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('child_process', () => ({ execSync: vi.fn(() => '') }))
vi.mock('@ist/messenger-inbox', () => ({ InboxProcessor: class { start() {} stop() {} } }))
vi.mock('@ist/connection-config', () => ({
  getDetectionServer: vi.fn(() => 'wss://example.test/ws'),
  getLoggedInUserId: vi.fn(() => 'test-user'),
  getToken: vi.fn(() => undefined),
}))

const clients: any[] = []
vi.mock('@ist/detector-client', () => ({
  DetectionClient: class {
    isConnected = true
    authHandlers = new Set<(e: any) => void>()
    connectCb: (() => void) | null = null
    statusCb: ((s: any) => void) | null = null
    subscribes = 0
    reauths = 0
    constructor() { clients.push(this) }
    onStatus(_n: string, cb: (s: any) => void) { this.statusCb = cb; this.subscribes++; return () => {} }
    onConnect(cb: () => void) { this.connectCb = cb; setTimeout(cb, 0) }
    onDisconnect() {}
    onError() {}
    onAuthError(h: (e: any) => void) { this.authHandlers.add(h); return () => this.authHandlers.delete(h) }
    getStatus() { return undefined }
    async connect() {}
    async reauthenticate() { this.reauths++; setTimeout(() => this.connectCb?.(), 0) }
    disconnect() {}
    emitAuth(e = { reason: 'invalid_token', source: 'error', hadToken: true }) { for (const h of [...this.authHandlers]) h(e) }
  },
}))

import { SessionMonitor } from '../monitor.js'
import { execSync } from 'child_process'

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: 'HS256' })}.${b64(claims)}.SIG_MON_EVT`
const sec = (ms: number) => Math.floor(ms / 1000)
const DAY = 86_400_000

describe('SessionMonitor × event-capable client', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    clients.length = 0
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
      return ''
    }) as any)
  })
  afterEach(() => vi.useRealTimers())

  it('auth event → one ERROR, no resubscribe loop; re-login → reauthenticate() on the same client + one info', async () => {
    const rejected = jwt({ exp: sec(Date.now() + 10 * DAY) }) // locally valid, but server rejects (e.g. revoked)
    let token = rejected
    // REST side consistent with the WS gate: the rejected token is 401 there too.
    const probe = vi.fn(async (t: string | undefined) => (t === rejected ? 'unauthorized' as const : 'ok' as const))
    const monitor = new SessionMonitor(['w'], { notifySession: 'm', interval: 1500, dryRun: true, authGuard: { getToken: () => token, probe } })
    const notes: Array<{ type: string; msg: string }> = []
    const logs: string[] = []
    const notifier = (monitor as any).notifier
    vi.spyOn(notifier, 'notify').mockImplementation((...a: any[]) => { notes.push({ type: a[1], msg: a[2] }) })
    vi.spyOn(notifier, 'log').mockImplementation((m: any) => { logs.push(String(m)) })

    await monitor.start(); await vi.advanceTimersByTimeAsync(10)
    const client = clients[0]
    expect((monitor as any).authGuard.usesAuthEvents).toBe(true)

    client.emitAuth()
    expect((monitor as any).authGuard.authFailed).toBe(true)
    expect(probe).not.toHaveBeenCalled() // the event alone switched state
    const subs = client.subscribes
    await vi.advanceTimersByTimeAsync(20 * 31_500)
    expect(client.subscribes).toBe(subs) // resubscribes paused
    expect(notes.filter((n) => n.type === 'error')).toHaveLength(1)
    expect(notes.filter((n) => n.type === 'error')[0].msg).toMatch(/reader gate: invalid_token/)
    expect(notes.filter((n) => n.type === 'warning')).toHaveLength(0)

    token = jwt({ exp: sec(Date.now() + 30 * DAY) })
    await vi.advanceTimersByTimeAsync(15_000 + 2_500)
    expect(clients).toHaveLength(1)        // same client, no full reconnect
    expect(client.reauths).toBe(1)
    expect((monitor as any).authGuard.authFailed).toBe(false)
    expect(notes.filter((n) => n.type === 'info')).toHaveLength(1)
    expect(client.subscribes).toBeGreaterThan(subs) // onConnect → resubscribeAll

    client.statusCb({ primary: 'idle' })
    expect((monitor as any).sessions.get('w').serverStatus).toEqual({ primary: 'idle' })
    expect([...logs, ...notes.map((n) => n.msg)].join('\n')).not.toContain('SIG_MON_EVT')
    monitor.stop()
    expect(client.authHandlers.size).toBe(0) // detached on stop
  })
})
