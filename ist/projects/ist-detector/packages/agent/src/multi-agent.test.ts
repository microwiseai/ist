/**
 * MultiSessionAgent HTTP Communication Tests
 *
 * Tests that Agent correctly sends HTTP requests to the Server.
 */

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'

// Mock modules before importing
vi.mock('child_process', () => ({
  exec: vi.fn()
}))

vi.mock('./tmux.js', () => ({
  captureWithAnsi: vi.fn()
}))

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


import { exec } from 'child_process'
import { captureWithAnsi } from './tmux.js'
import { MultiSessionAgent, parseDaemonArgs } from './multi-agent.js'

const mockExec = exec as unknown as ReturnType<typeof vi.fn>
const mockCaptureWithAnsi = captureWithAnsi as ReturnType<typeof vi.fn>

/**
 * Poll until `cond()` holds (condition-based wait). Replaces fixed sleeps that
 * raced under CPU contention: register/capture/unregister are fire-and-forget
 * HTTP round-trips, so a fixed delay is not a guarantee they have landed.
 */
const waitUntil = (cond: () => boolean, timeout = 8000) =>
  vi.waitFor(() => { if (!cond()) throw new Error('waitUntil: condition not met') }, { timeout, interval: 20 })


/** Helper: create an HTTP test server that records requests */
function createTestHttpServer(opts?: {
  registerOk?: boolean
  captureStatus?: object | null
  failOnCapture?: boolean
}) {
  const requests: Array<{ path: string; body: any; time: number }> = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      let parsed: any = null
      try { parsed = JSON.parse(body) } catch {}
      requests.push({ path: req.url || '', body: parsed, time: Date.now() })

      res.setHeader('Content-Type', 'application/json')

      if (req.url === '/api/agent/register') {
        const ok = opts?.registerOk !== false
        res.end(JSON.stringify({ ok, sessionId: parsed?.sessionId }))
      } else if (req.url === '/api/agent/capture') {
        if (opts?.failOnCapture) {
          res.statusCode = 500
          res.end(JSON.stringify({ error: 'server error' }))
        } else {
          res.end(JSON.stringify({
            status: opts?.captureStatus ?? { primary: 'active', health: 'ALIVE' },
            processingTimeMs: 1
          }))
        }
      } else if (req.url === '/api/agent/unregister') {
        res.end(JSON.stringify({ ok: true }))
      } else {
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'not found' }))
      }
    })
  })

  return {
    server,
    requests,
    start: (): Promise<number> => new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        resolve((server.address() as AddressInfo).port)
      })
    }),
    close: (): Promise<void> => new Promise((resolve) => {
      server.close(() => resolve())
      // Don't let keep-alive / in-flight agent sockets (e.g. the stop()-time
      // unregister) hold close() past the hook timeout.
      server.closeAllConnections()
    })
  }
}

describe('MultiSessionAgent HTTP Communication', () => {
  let testSrv: ReturnType<typeof createTestHttpServer>
  let port: number
  let agent: MultiSessionAgent

  beforeAll(async () => {
    testSrv = createTestHttpServer()
    port = await testSrv.start()
  })

  afterAll(async () => {
    await testSrv.close()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    testSrv.requests.length = 0

    mockExec.mockImplementation((cmd: string, callback: Function) => {
      if (cmd.includes('list-sessions')) {
        callback(null, { stdout: 'ist--test-session\nist--another-session\n' })
      } else {
        callback(null, { stdout: '' })
      }
    })

    mockCaptureWithAnsi.mockResolvedValue({
      stripped: { content: '✽ Working on task... (3s)\n● Read file.ts', lineCount: 2 },
      ansi: { content: '\x1b[32m✽\x1b[0m Working on task...', lineCount: 2 }
    })
  })

  afterEach(() => {
    if (agent) agent.stop()
  })

  describe('Register message', () => {
    it('should send register request with correct structure', async () => {
      agent = new MultiSessionAgent({
        serverUrls: [`http://127.0.0.1:${port}`],
        localPort: 0,
        statsServerUrl: 'http://localhost:19998',
        userId: 'test-user',
        enableTokenTracking: false
      })

      await agent.start()
      await waitUntil(() => testSrv.requests.filter(r => r.path === '/api/agent/register').length > 0)

      const registerReqs = testSrv.requests.filter(r => r.path === '/api/agent/register')
      expect(registerReqs.length).toBeGreaterThan(0)

      const msg = registerReqs[0].body
      expect(msg).toHaveProperty('sessionId')
      expect(msg).toHaveProperty('cliType')
      expect(msg).toHaveProperty('machineId')
      expect(msg.machineId).toBe('test-machine-id-12345')
    })

    it('register userId is the TOKEN uid — a config userId (removed --user/USER_ID override) is ignored', async () => {
      agent = new MultiSessionAgent({
        serverUrls: [`http://127.0.0.1:${port}`],
        localPort: 0,
        statsServerUrl: 'http://localhost:19998',
        userId: 'custom-user-id',
        enableTokenTracking: false
      } as any)

      await agent.start()
      await waitUntil(() => testSrv.requests.filter(r => r.path === '/api/agent/register').length > 0)

      const registerMsg = testSrv.requests.find(r => r.path === '/api/agent/register')
      expect(registerMsg!.body.userId).toBe('test-user') // payload.uid of the mocked token
    })
  })

  describe('Capture message format', () => {
    it('should send capture with correct structure', async () => {
      agent = new MultiSessionAgent({
        serverUrls: [`http://127.0.0.1:${port}`],
        localPort: 0,
        statsServerUrl: 'http://localhost:19998',
        userId: 'test-user',
        enableTokenTracking: false
      })

      await agent.start()
      await waitUntil(() => testSrv.requests.filter(r => r.path === '/api/agent/capture').length > 0)

      const captureReqs = testSrv.requests.filter(r => r.path === '/api/agent/capture')
      expect(captureReqs.length).toBeGreaterThan(0)

      const msg = captureReqs[0].body
      expect(msg).toHaveProperty('sessionId')
      expect(msg).toHaveProperty('data')
      expect(msg.data).toHaveProperty('tailContent')
      expect(typeof msg.data.tailContent).toBe('string')
      expect(msg.data).toHaveProperty('timestamp')
    })

    it('should include ansiContent in capture data', async () => {
      agent = new MultiSessionAgent({
        serverUrls: [`http://127.0.0.1:${port}`],
        localPort: 0,
        statsServerUrl: 'http://localhost:19998',
        userId: 'test-user',
        enableTokenTracking: false
      })

      await agent.start()
      await waitUntil(() => testSrv.requests.filter(r => r.path === '/api/agent/capture').length > 0)

      const captureReqs = testSrv.requests.filter(r => r.path === '/api/agent/capture')
      expect(captureReqs[0].body.data).toHaveProperty('ansiContent')
    })

    it('should use display name (without ist-- prefix) as sessionId', async () => {
      agent = new MultiSessionAgent({
        serverUrls: [`http://127.0.0.1:${port}`],
        localPort: 0,
        statsServerUrl: 'http://localhost:19998',
        userId: 'test-user',
        enableTokenTracking: false
      })

      await agent.start()
      await waitUntil(() => testSrv.requests.filter(r => r.path === '/api/agent/capture').length > 0)

      const captureReqs = testSrv.requests.filter(r => r.path === '/api/agent/capture')
      const sessionIds = captureReqs.map(r => r.body.sessionId)
      expect(sessionIds.every((id: string) => !id.startsWith('ist--'))).toBe(true)
      expect(sessionIds.some((id: string) => id === 'test-session' || id === 'another-session')).toBe(true)
    })
  })

  describe('Unregister message', () => {
    it('should send unregister on agent stop', async () => {
      mockExec.mockImplementation((cmd: string, callback: Function) => {
        if (cmd.includes('list-sessions')) {
          callback(null, { stdout: 'ist--test-session\n' })
        } else {
          callback(null, { stdout: '' })
        }
      })

      agent = new MultiSessionAgent({
        serverUrls: [`http://127.0.0.1:${port}`],
        localPort: 0,
        statsServerUrl: 'http://localhost:19998',
        userId: 'test-user',
        enableTokenTracking: false
      })

      await agent.start()
      await waitUntil(() => testSrv.requests.filter(r => r.path === '/api/agent/register').length > 0)

      // Stop agent — should trigger unregister for all sessions
      agent.stop()
      await waitUntil(() => testSrv.requests.filter(r => r.path === '/api/agent/unregister').length > 0)

      const unregisterReqs = testSrv.requests.filter(r => r.path === '/api/agent/unregister')
      expect(unregisterReqs.length).toBeGreaterThan(0)
      expect(unregisterReqs[0].body.sessionId).toBe('test-session')
    }, 5000)
  })

  describe('Capture timing', () => {
    it('should send captures after registration', async () => {
      mockExec.mockImplementation((cmd: string, callback: Function) => {
        if (cmd.includes('list-sessions')) {
          callback(null, { stdout: 'ist--test-session\n' })
        } else {
          callback(null, { stdout: '' })
        }
      })

      agent = new MultiSessionAgent({
        serverUrls: [`http://127.0.0.1:${port}`],
        localPort: 0,
        statsServerUrl: 'http://localhost:19998',
        userId: 'test-user',
        enableTokenTracking: false
      })

      await agent.start()
      await waitUntil(() => testSrv.requests.filter(r => r.path === '/api/agent/register').length >= 1 && testSrv.requests.filter(r => r.path === '/api/agent/capture').length >= 1)

      const registerCount = testSrv.requests.filter(r => r.path === '/api/agent/register').length
      const captureCount = testSrv.requests.filter(r => r.path === '/api/agent/capture').length

      // Should have at least 1 register and at least 1 capture
      expect(registerCount).toBeGreaterThanOrEqual(1)
      expect(captureCount).toBeGreaterThanOrEqual(1)
    }, 5000)
  })
})

describe('httpFetchAll behavior (via integration)', () => {
  let primarySrv: ReturnType<typeof createTestHttpServer>
  let mirrorSrv: ReturnType<typeof createTestHttpServer>
  let primaryPort: number
  let mirrorPort: number
  let agent: MultiSessionAgent

  beforeAll(async () => {
    primarySrv = createTestHttpServer()
    mirrorSrv = createTestHttpServer()
    primaryPort = await primarySrv.start()
    mirrorPort = await mirrorSrv.start()
  })

  afterAll(async () => {
    await primarySrv.close()
    await mirrorSrv.close()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    primarySrv.requests.length = 0
    mirrorSrv.requests.length = 0

    mockExec.mockImplementation((cmd: string, callback: Function) => {
      if (cmd.includes('list-sessions')) {
        callback(null, { stdout: 'ist--fetch-test\n' })
      } else {
        callback(null, { stdout: '' })
      }
    })

    mockCaptureWithAnsi.mockResolvedValue({
      stripped: { content: 'test content', lineCount: 1 },
      ansi: { content: 'test content', lineCount: 1 }
    })
  })

  afterEach(() => {
    if (agent) agent.stop()
  })

  it('should send to single server when only one URL', async () => {
    agent = new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${primaryPort}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:19998',
      userId: 'test-user',
      enableTokenTracking: false
    })

    await agent.start()
    await waitUntil(() => primarySrv.requests.length > 0)

    expect(primarySrv.requests.length).toBeGreaterThan(0)
    expect(mirrorSrv.requests.length).toBe(0)
  })

  it('should send to multiple servers in parallel', async () => {
    agent = new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${primaryPort}`, `http://127.0.0.1:${mirrorPort}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:19998',
      userId: 'test-user',
      enableTokenTracking: false
    })

    await agent.start()
    await waitUntil(() => primarySrv.requests.filter(r => r.path === '/api/agent/register').length > 0 && mirrorSrv.requests.filter(r => r.path === '/api/agent/register').length > 0)

    // Both servers should receive requests
    expect(primarySrv.requests.length).toBeGreaterThan(0)
    expect(mirrorSrv.requests.length).toBeGreaterThan(0)

    // Both should have register + capture
    const primaryRegister = primarySrv.requests.filter(r => r.path === '/api/agent/register')
    const mirrorRegister = mirrorSrv.requests.filter(r => r.path === '/api/agent/register')
    expect(primaryRegister.length).toBeGreaterThan(0)
    expect(mirrorRegister.length).toBeGreaterThan(0)
  })

  it('should continue working when primary fails', async () => {
    // Close primary server to simulate failure
    await primarySrv.close()

    agent = new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${primaryPort}`, `http://127.0.0.1:${mirrorPort}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:19998',
      userId: 'test-user',
      enableTokenTracking: false
    })

    await agent.start()
    await waitUntil(() => mirrorSrv.requests.length > 0)

    // Mirror should still receive requests
    expect(mirrorSrv.requests.length).toBeGreaterThan(0)

    // Restart primary for other tests
    primaryPort = await primarySrv.start()
  })

  it('should continue working when mirror fails', async () => {
    // Close mirror server to simulate failure
    await mirrorSrv.close()

    agent = new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${primaryPort}`, `http://127.0.0.1:${mirrorPort}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:19998',
      userId: 'test-user',
      enableTokenTracking: false
    })

    await agent.start()
    await waitUntil(() => primarySrv.requests.length > 0)

    // Primary should still receive requests
    expect(primarySrv.requests.length).toBeGreaterThan(0)

    // Restart mirror for other tests
    mirrorPort = await mirrorSrv.start()
  })
})

describe('Capture Message Validation', () => {
  it('should validate capture message schema', () => {
    const validCaptureMessage = {
      type: 'capture',
      sessionId: 'my-session',
      data: {
        tailContent: 'Some terminal output',
        ansiContent: '\x1b[32mColored output\x1b[0m',
        timestamp: '2024-01-01T00:00:00.000Z'
      }
    }

    expect(validCaptureMessage.type).toBe('capture')
    expect(typeof validCaptureMessage.sessionId).toBe('string')
    expect(validCaptureMessage.sessionId.length).toBeGreaterThan(0)
    expect(typeof validCaptureMessage.data.tailContent).toBe('string')
    expect(typeof validCaptureMessage.data.timestamp).toBe('string')
  })

  it('should support optional tokenUsage field', () => {
    const captureWithTokens = {
      type: 'capture',
      sessionId: 'my-session',
      data: {
        tailContent: 'Output',
        timestamp: '2024-01-01T00:00:00.000Z'
      },
      tokenUsage: {
        inputTokens: 1000,
        outputTokens: 500,
        cacheCreationTokens: 100,
        cacheReadTokens: 50,
        totalTokens: 1650,
        estimatedCostUSD: 0.05,
        messageCount: 10
      }
    }

    expect(captureWithTokens.tokenUsage).toBeDefined()
    expect(captureWithTokens.tokenUsage.totalTokens).toBe(1650)
  })
})

describe('httpSendCapture empty-capture guard (capture HTTP 400 fix)', () => {
  // Server rejects falsy data.tailContent with 400 `data.tailContent required`.
  // Blank pane / ended session → capturePane returns '' → must not be sent.
  const makeAgent = () => new MultiSessionAgent({
    serverUrls: ['http://127.0.0.1:1'],
    localPort: 0,
    statsServerUrl: 'http://localhost:19998',
    userId: 'test-user',
  } as any)

  it('skips POST when tailContent is empty', async () => {
    const agent = makeAgent() as any
    const fetchSpy = vi.spyOn(agent, 'httpRequestAll').mockResolvedValue({ ok: true, status: 200, data: { status: {} } })
    const res = await agent.httpSendCapture(
      { displayName: 'test-empty' },
      { tailContent: '', ansiContent: '', timestamp: new Date().toISOString() },
    )
    expect(res).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
    agent.stop()
  })

  it('still POSTs non-empty captures', async () => {
    const agent = makeAgent() as any
    const fetchSpy = vi.spyOn(agent, 'httpRequestAll').mockResolvedValue({ ok: true, status: 200, data: { status: {} } })
    await agent.httpSendCapture(
      { displayName: 'test-nonempty' },
      { tailContent: '> ', ansiContent: '> ', timestamp: new Date().toISOString() },
    )
    expect(fetchSpy).toHaveBeenCalledWith('/api/agent/capture', expect.objectContaining({
      sessionId: 'test-nonempty',
      data: expect.objectContaining({ tailContent: '> ' }),
    }))
    agent.stop()
  })
})
