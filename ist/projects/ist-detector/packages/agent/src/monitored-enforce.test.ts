/**
 * Monitored enforcement (agent side, P1 default=ON) regression tests.
 *
 * The agent polls GET /api/monitor/monitored across all targets and caches the
 * effective-OFF skip-set (UNION of each target's `unmonitored`). scanSessions:
 *  - default ON: a session NOT in the skip-set is registered/captured (non-regression)
 *  - a session in the skip-set is never registered, and if already registered is
 *    unregistered + removed
 *  - httpGetUnmonitored parses {unmonitored:string[]}; poll unions across targets
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createServer, type IncomingMessage, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'

vi.mock('child_process', () => ({ exec: vi.fn() }))
vi.mock('./tmux.js', () => ({ captureWithAnsi: vi.fn() }))
vi.mock('./config.js', () => ({
  getDetectionServer: () => 'http://localhost:19999',
  getDetectionServers: () => ['http://localhost:19999'],
  getStatsServer: () => 'http://localhost:19998',
  getMachineId: () => 'test-machine',
  getLoggedInUserId: () => 'test-user',
  getToken: () => 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOiJ0ZXN0LXVzZXIiLCJleHAiOjQxMDI0NDQ4MDB9.sig', // valid IST JWT {uid:'test-user', exp:2100} — S4 fail-closed gate requires one
  getSessionProfile: () => undefined,
  getSessionDetect: () => true,
  getClaudeSessionId: () => undefined,
  getSessionManager: () => undefined,
  acquireSingletonLock: () => true,
  releaseSingletonLock: () => {},
}))

import { exec } from 'child_process'
import { captureWithAnsi } from './tmux.js'
import { MultiSessionAgent } from './multi-agent.js'

const mockExec = exec as unknown as ReturnType<typeof vi.fn>
const mockCapture = captureWithAnsi as ReturnType<typeof vi.fn>

function createTestServer(opts?: { unmonitored?: string[]; monitored?: string[] }) {
  const requests: Array<{ path: string; body: any; method: string }> = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      let parsed: any = null
      try { parsed = JSON.parse(body) } catch { /* */ }
      requests.push({ path: req.url || '', body: parsed, method: req.method || '' })
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/api/agent/register') res.end(JSON.stringify({ ok: true, sessionId: parsed?.sessionId }))
      else if (req.url === '/api/agent/capture') res.end(JSON.stringify({ status: { primary: 'active', health: 'ALIVE' }, processingTimeMs: 1 }))
      else if (req.url === '/api/agent/unregister') res.end(JSON.stringify({ ok: true }))
      else if (req.url === '/api/monitor/monitored' && req.method === 'GET') res.end(JSON.stringify({ monitored: opts?.monitored ?? [], unmonitored: opts?.unmonitored ?? [] }))
      else { res.statusCode = 404; res.end(JSON.stringify({ error: 'not found' })) }
    })
  })
  return {
    requests,
    start: (): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port))),
    close: (): Promise<void> => new Promise((r) => { server.close(() => r()); server.closeAllConnections() }),
  }
}

const regCount = (reqs: any[], id: string) => reqs.filter(r => r.path === '/api/agent/register' && r.body?.sessionId === id).length
const unregCount = (reqs: any[], id: string) => reqs.filter(r => r.path === '/api/agent/unregister' && r.body?.sessionId === id).length

function makeAgent(ports: number[]) {
  return new MultiSessionAgent({
    serverUrls: ports.map(p => `http://127.0.0.1:${p}`), localPort: 0,
    statsServerUrl: 'http://localhost:19998', userId: 'test-user', enableTokenTracking: false,
  })
}

describe('Monitored enforcement — agent (P1 default=ON)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockExec.mockImplementation((cmd: string, cb: Function) => {
      if (cmd.includes('list-sessions')) cb(null, { stdout: 'ist--live-session\n' })
      else cb(null, { stdout: '' })
    })
    mockCapture.mockResolvedValue({ stripped: { content: 'x', lineCount: 1 }, ansi: { content: 'x', lineCount: 1 } })
  })
  afterEach(() => vi.clearAllMocks())

  it('default ON (non-regression): a session NOT in the skip-set is registered', async () => {
    const srv = createTestServer(); const port = await srv.start()
    const agent = makeAgent([port])
    try {
      // unmonitoredSessions empty → live-session detected as before.
      await (agent as any).scanSessions()
      expect((agent as any).sessions.has('ist--live-session')).toBe(true)
      await vi.waitFor(() => {
        expect(regCount(srv.requests, 'live-session')).toBeGreaterThanOrEqual(1)
      }, { timeout: 5000, interval: 20 })
    } finally { agent.stop(); await srv.close() }
  })

  it('does NOT register a session that is OFF (new-session skip)', async () => {
    const srv = createTestServer(); const port = await srv.start()
    const agent = makeAgent([port])
    try {
      ;(agent as any).unmonitoredSessions = new Set(['live-session'])
      await (agent as any).scanSessions()
      expect(regCount(srv.requests, 'live-session')).toBe(0)
      expect((agent as any).sessions.has('ist--live-session')).toBe(false)
    } finally { agent.stop(); await srv.close() }
  })

  it('unregisters + removes a session that becomes OFF', async () => {
    const srv = createTestServer(); const port = await srv.start()
    const agent = makeAgent([port])
    try {
      await (agent as any).scanSessions()
      expect((agent as any).sessions.has('ist--live-session')).toBe(true)
      await vi.waitFor(() => {
        expect(regCount(srv.requests, 'live-session')).toBeGreaterThanOrEqual(1)
      }, { timeout: 5000, interval: 20 })

      ;(agent as any).unmonitoredSessions = new Set(['live-session'])
      srv.requests.length = 0
      await (agent as any).scanSessions()
      expect((agent as any).sessions.has('ist--live-session')).toBe(false)
      await vi.waitFor(() => {
        expect(unregCount(srv.requests, 'live-session')).toBeGreaterThanOrEqual(1)
      }, { timeout: 5000, interval: 20 })
    } finally { agent.stop(); await srv.close() }
  })

  it('httpGetUnmonitored parses {unmonitored:[]}', async () => {
    const srv = createTestServer({ unmonitored: ['x-mgr'] }); const port = await srv.start()
    const agent = makeAgent([port])
    try {
      const list = await (agent as any).httpGetUnmonitored(`http://127.0.0.1:${port}`)
      expect(list).toEqual(['x-mgr'])
    } finally { agent.stop(); await srv.close() }
  })

  it('multi-target poll unions OFF sets across targets', async () => {
    const s1 = createTestServer({ unmonitored: ['a-mgr'] }); const p1 = await s1.start()
    const s2 = createTestServer({ unmonitored: ['b-mgr'] }); const p2 = await s2.start()
    const agent = makeAgent([p1, p2])
    try {
      ;(agent as any).running = true // poll() guards on running; we don't call start()
      ;(agent as any).startMonitoredPollTimer()
      await vi.waitFor(() => {
        const set = (agent as any).unmonitoredSessions as Set<string>
        expect(set.has('a-mgr')).toBe(true)
        expect(set.has('b-mgr')).toBe(true)
      }, { timeout: 5000, interval: 20 })
    } finally { agent.stop(); await s1.close(); await s2.close() }
  })
})
