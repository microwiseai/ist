/**
 * Regression tests for the hibernation flapping / register-churn / heartbeat-orphan
 * fixes (detector-mgr-detect-hibernation-rootcause-2026-07-17).
 *
 *  1) Spinner/elapsed/token animation must NOT count as a content change.
 *  2) Registration must be de-duped (already-registered guard + in-flight guard
 *     + failure backoff) so a slow/failing server can't produce register churn.
 *  3) onFileChange must re-arm the shared hibernation heartbeat if it has
 *     self-terminated (otherwise file-watched sessions get orphaned).
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { vi } from 'vitest'

vi.mock('child_process', () => ({ exec: vi.fn() }))
vi.mock('./tmux.js', () => ({ captureWithAnsi: vi.fn() }))
vi.mock('./config.js', () => ({
  getDetectionServer: () => 'http://localhost:19999',
  getDetectionServers: () => ['http://localhost:19999'],
  getStatsServer: () => 'http://localhost:19998',
  getMachineId: () => 'test-machine-id-12345',
  getLoggedInUserId: () => 'test-user',
  getToken: () => 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOiJ0ZXN0LXVzZXIiLCJleHAiOjQxMDI0NDQ4MDB9.sig', // valid IST JWT {uid:'test-user', exp:2100} — S4 fail-closed gate requires one
  getSessionProfile: () => undefined,
  getSessionDetect: () => true,
  getClaudeSessionId: () => undefined,
  getSessionManager: () => undefined,
  acquireSingletonLock: () => true,
  releaseSingletonLock: () => {}
}))

import { captureWithAnsi } from './tmux.js'
import { MultiSessionAgent } from './multi-agent.js'

const mockCapture = captureWithAnsi as ReturnType<typeof vi.fn>

/** HTTP test server that counts register requests and can delay / fail them. */
function makeServer(opts?: { registerOk?: boolean; registerDelayMs?: number }) {
  const requests: Array<{ path: string; body: any }> = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let parsed: any = null
      try { parsed = JSON.parse(body) } catch {}
      requests.push({ path: req.url || '', body: parsed })
      res.setHeader('Content-Type', 'application/json')
      const respond = () => {
        if (req.url === '/api/agent/register') {
          res.end(JSON.stringify({ ok: opts?.registerOk !== false, sessionId: parsed?.sessionId }))
        } else if (req.url === '/api/agent/capture') {
          res.end(JSON.stringify({ status: { primary: 'active' }, processingTimeMs: 1 }))
        } else if (req.url === '/api/agent/unregister') {
          res.end(JSON.stringify({ ok: true }))
        } else {
          res.statusCode = 404; res.end(JSON.stringify({ error: 'not found' }))
        }
      }
      if (opts?.registerDelayMs && req.url === '/api/agent/register') setTimeout(respond, opts.registerDelayMs)
      else respond()
    })
  })
  return {
    requests,
    start: (): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port))),
    close: (): Promise<void> => new Promise((r) => server.close(() => r())),
    registerCount: () => requests.filter(r => r.path === '/api/agent/register').length,
  }
}

function makeAgent(port: number): any {
  return new MultiSessionAgent({
    serverUrls: [`http://127.0.0.1:${port}`],
    localPort: 0,
    statsServerUrl: 'http://localhost:19998',
    userId: 'test-user',
    enableTokenTracking: false,
  })
}

function makeSession(over: Record<string, any> = {}): any {
  return {
    sessionName: 'ist--sess', displayName: 'sess', cliType: 'claude',
    registered: false, currentPollInterval: 200,
    burstUntil: 0, lastSendTime: 0, lastContentChangeTime: 0,
    ...over,
  }
}

describe('hibernation flapping fixes', () => {
  // ---- Fix #1: spinner/elapsed/token animation is not a content change ----
  describe('normalizeForCompare (false content-change suppression)', () => {
    let agent: any
    beforeEach(() => { agent = makeAgent(1) })   // no network needed
    afterEach(() => { try { agent.stop() } catch {} })

    it('treats two frames differing only in spinner + elapsed + tokens as equal', () => {
      const norm = (s: string) => agent.normalizeForCompare(s)
      const frameA = '✻ Whirring… (12s · ↑ 1.2k tokens · esc to interrupt)\n● Reading file.ts'
      const frameB = '✽ Whirring… (13s · ↑ 1.3k tokens · esc to interrupt)\n● Reading file.ts'
      expect(norm(frameA)).toBe(norm(frameB))   // <-- would be false-change without the fix
    })

    it('still detects a genuine content change', () => {
      const norm = (s: string) => agent.normalizeForCompare(s)
      const base = '✻ Whirring… (12s · ↑ 1.2k tokens · esc to interrupt)\n● Reading file.ts'
      const changed = '✽ Whirring… (13s · ↑ 1.3k tokens · esc to interrupt)\n● Reading file.ts\n● Edit applied'
      expect(norm(base)).not.toBe(norm(changed))
    })

    it('masks OSC title sequences carrying elapsed time', () => {
      const norm = (s: string) => agent.normalizeForCompare(s)
      const a = '\x1B]0;claude — 12s\x07prompt>'
      const b = '\x1B]0;claude — 99s\x07prompt>'
      expect(norm(a)).toBe(norm(b))
    })
  })

  // ---- Fix #2: registration de-dup / churn control ----
  describe('register churn guards', () => {
    let srv: ReturnType<typeof makeServer>
    let port: number
    let agent: any
    afterEach(async () => { try { agent.stop() } catch {}; await srv.close() })

    it('already-registered sessions are not re-registered (idempotency guard)', async () => {
      srv = makeServer(); port = await srv.start(); agent = makeAgent(port)
      const s = makeSession({ registered: true })
      const ok = await agent.httpRegisterSession(s)
      expect(ok).toBe(true)
      expect(srv.registerCount()).toBe(0)   // no network hit — guard short-circuits
    })

    it('force=true bypasses the guard (metadata re-register)', async () => {
      srv = makeServer(); port = await srv.start(); agent = makeAgent(port)
      const s = makeSession({ registered: true })
      await agent.httpRegisterSession(s, { force: true })
      expect(srv.registerCount()).toBe(1)
    })

    it('concurrent register calls collapse to one in-flight request', async () => {
      srv = makeServer({ registerDelayMs: 100 }); port = await srv.start(); agent = makeAgent(port)
      const s = makeSession({ registered: false })
      await Promise.all([
        agent.httpRegisterSession(s),
        agent.httpRegisterSession(s),
        agent.httpRegisterSession(s),
      ])
      expect(srv.registerCount()).toBe(1)   // thundering herd de-duped
      expect(s.registered).toBe(true)
    })

    it('applies backoff after a failed register (no immediate retry)', async () => {
      srv = makeServer({ registerOk: false }); port = await srv.start(); agent = makeAgent(port)
      const s = makeSession({ registered: false })
      const r1 = await agent.httpRegisterSession(s)
      expect(r1).toBe(false)
      expect(s.registerBackoffUntil).toBeGreaterThan(Date.now())
      const r2 = await agent.httpRegisterSession(s)   // suppressed by backoff
      expect(r2).toBe(false)
      expect(srv.registerCount()).toBe(1)             // only the first attempt hit the server
    })
  })

  // ---- Fix #3: onFileChange re-arms the self-terminated heartbeat ----
  describe('heartbeat re-arm on file change (orphan fix)', () => {
    let srv: ReturnType<typeof makeServer>
    let port: number
    let agent: any
    beforeAll(async () => { srv = makeServer(); port = await srv.start() })
    afterAll(async () => { await srv.close() })
    beforeEach(() => {
      mockCapture.mockResolvedValue({
        stripped: { content: 'hello', lineCount: 1 },
        ansi: { content: 'hello', lineCount: 1 },
      })
      agent = makeAgent(port)
    })
    afterEach(() => { try { agent.stop() } catch {} })

    it('re-arms hibernationTimer when it has self-terminated', async () => {
      agent.running = true
      const s = makeSession({ registered: true, fileWatcher: {} })
      agent.sessions.set(s.sessionName, s)

      // Simulate the self-terminated state (repro2): timer is dead.
      expect(agent.hibernationTimer).toBeNull()

      await agent.onFileChange(s.sessionName, s)

      expect(agent.hibernationTimer).not.toBeNull()   // <-- re-armed by the fix
    })

    it('is idempotent — a second file change does not create a duplicate timer', async () => {
      agent.running = true
      const s = makeSession({ registered: true, fileWatcher: {} })
      agent.sessions.set(s.sessionName, s)
      await agent.onFileChange(s.sessionName, s)
      const t1 = agent.hibernationTimer
      await agent.onFileChange(s.sessionName, s)
      expect(agent.hibernationTimer).toBe(t1)
    })
  })
})
