/**
 * Integration: REAL @ist/detector-client (≥0.8, event-capable) + SessionMonitor
 * + AuthGuard against a minimal monitor-server reader gate, modelled on
 * detector-client tests/auth-error.test.ts.
 *
 * Replays incident 2026-09-30 end to end:
 *   expired token → server sends auth_required / error, no init → client
 *   onAuthError → smon auth-failed + ONE ERROR, no resubscribe loop →
 *   "detector-agent login" (the token changes) → client.reauthenticate() →
 *   promoted → status flows → ONE "Re-authenticated" info.
 *
 * Runs only when the installed detector-client exposes onAuthError (the local
 * 0.8 build linked into this worktree). With the published 0.7.x it is skipped:
 * the probe path is covered by authGuard*.test.ts.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'

// tmux / pstree: session exists, AI CLI alive. Nothing else is mocked;
// connection-config and detector-client are the real modules.
vi.mock('child_process', async (orig) => ({
  ...(await orig<typeof import('child_process')>()),
  execSync: vi.fn((cmd: string) => {
    if (cmd.includes('#{pane_pid}')) return '4242'
    if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
    return ''
  }),
}))
vi.mock('@ist/messenger-inbox', () => ({ InboxProcessor: class { start() {} stop() {} } }))

import { DetectionClient } from '@ist/detector-client'
import { SessionMonitor } from '../monitor.js'

const HAS_EVENTS = typeof (DetectionClient.prototype as any).onAuthError === 'function'

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const now = () => Math.floor(Date.now() / 1000)
const EXPIRED = `${b64({ alg: 'HS256' })}.${b64({ uid: 'u-gate', iat: now() - 31 * 86400, exp: now() - 3600 })}.SIG_GATE_EXPIRED`
const GOOD = `${b64({ alg: 'HS256' })}.${b64({ uid: 'u-gate', iat: now(), exp: now() + 30 * 86400 })}.SIG_GATE_GOOD`

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout waiting for condition')
    await wait(20)
  }
}

interface Gate { url: string; connections: number; authHeaders: string[]; close: () => Promise<void> }

/** Reader gate as in MonitorServer.setupWebSocket / handleWsAuth (see detector-client tests). */
async function startGate(): Promise<Gate> {
  const { WebSocketServer } = await import('ws' as string)
  const wss = new WebSocketServer({ port: 0 })
  await new Promise<void>((r) => wss.on('listening', () => r()))
  const gate: Gate = {
    url: `ws://127.0.0.1:${wss.address().port}`,
    connections: 0,
    authHeaders: [],
    close: async () => {
      wss.clients.forEach((c: any) => c.terminate())
      await new Promise<void>((r) => wss.close(() => r()))
    },
  }
  wss.on('connection', (ws: any, req: any) => {
    gate.connections++
    let promoted = false
    const hdr = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    gate.authHeaders.push(hdr === GOOD ? 'good' : hdr ? 'bad' : 'none')
    const promote = () => {
      if (promoted) return
      promoted = true
      ws.send(JSON.stringify({ type: 'init', sessions: [] }))
    }
    if (hdr === GOOD) promote()
    else ws.send(JSON.stringify({ type: 'auth_required' }))
    ws.on('message', (d: Buffer) => {
      const m = JSON.parse(d.toString())
      if (m.type === 'auth') {
        if (m.token === GOOD) promote()
        else ws.send(JSON.stringify({ type: 'error', error: 'invalid or expired token' }))
      } else if (m.type === 'register') {
        ws.send(JSON.stringify({ type: 'registered', role: 'ui' }))
      } else if (m.type === 'subscribe' && promoted) {
        ws.send(JSON.stringify({ type: 'claude_status_updated', session: { name: 'w', claudeStatus: { primary: 'idle' } } }))
      }
    })
  })
  return gate
}

describe.skipIf(!HAS_EVENTS)('AuthGuard × real detector-client × reader gate', () => {
  let gate: Gate
  const savedEnv = process.env.IST_SESSION_TOKEN
  beforeAll(async () => { gate = await startGate() })
  afterAll(async () => {
    await gate?.close()
    if (savedEnv === undefined) delete process.env.IST_SESSION_TOKEN
    else process.env.IST_SESSION_TOKEN = savedEnv
  })

  it('expired token → one ERROR, loop stops; re-login → reauthenticate → status + one info', async () => {
    // Canonical reader order: env IST_SESSION_TOKEN wins. Both the client and the
    // guard read it through the real @ist/connection-config getToken().
    process.env.IST_SESSION_TOKEN = EXPIRED
    const probe = vi.fn(async () => 'unknown' as const) // REST probe inconclusive → proves the event path
    const monitor = new SessionMonitor(['w'], {
      notifySession: 'mgr',
      interval: 100,
      dryRun: true,
      serverUrl: gate.url,
      userId: 'u-test',
      authGuard: { probe, pollIntervalMs: 100, eventSettleMs: 300 },
    })
    const notes: Array<{ type: string; msg: string }> = []
    const logs: string[] = []
    const notifier = (monitor as any).notifier
    vi.spyOn(notifier, 'notify').mockImplementation((...a: any[]) => { notes.push({ type: a[1], msg: a[2] }) })
    vi.spyOn(notifier, 'log').mockImplementation((m: any) => { logs.push(String(m)) })
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await monitor.start()
      const guard = (monitor as any).authGuard
      expect(guard.usesAuthEvents).toBe(true)

      await until(() => guard.authFailed)
      await wait(400)
      const errors = notes.filter((n) => n.type === 'error')
      expect(errors).toHaveLength(1) // expired milestone + reader-gate event → one ERROR
      expect(errors[0].msg).toMatch(/detector-agent login/)
      expect(probe).not.toHaveBeenCalled()
      expect(gate.connections).toBe(1) // client stopped its reconnect loop
      const client = (monitor as any).client
      expect(client.authFailed).toBe(true)

      // Owner runs `detector-agent login` → new token.
      process.env.IST_SESSION_TOKEN = GOOD
      await until(() => !guard.authFailed && notes.some((n) => n.type === 'info'))
      await until(() => (monitor as any).sessions.get('w').serverStatus?.primary === 'idle')
      expect((monitor as any).client).toBe(client) // reauthenticate() on the same client
      expect(gate.connections).toBe(2)
      expect(gate.authHeaders).toEqual(['bad', 'good'])
      expect(notes.filter((n) => n.type === 'info')).toHaveLength(1)
      expect(notes.filter((n) => n.type === 'error')).toHaveLength(1)
      expect(notes.filter((n) => n.type === 'warning')).toHaveLength(0)

      const all = [...logs, ...notes.map((n) => n.msg)].join('\n')
      expect(all).not.toContain('SIG_GATE')
      expect(all).not.toContain('u-gate')
    } finally {
      monitor.stop()
      errSpy.mockRestore()
    }
  }, 20_000)
})
