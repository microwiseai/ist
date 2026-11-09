/**
 * E2E Integration Tests - Real HTTP Server
 *
 * Tests actual MultiSessionAgent behavior with real HTTP communication.
 * Uses http module to create a test server that matches the agent API.
 */

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'

// Mock child_process and tmux before importing agent
vi.mock('child_process', () => ({
  exec: vi.fn()
}))

vi.mock('./tmux.js', () => ({
  captureWithAnsi: vi.fn()
}))

vi.mock('./config.js', () => ({
  getDetectionServer: () => 'http://localhost:9999',
  getDetectionServers: () => ['http://localhost:9999'],
  getStatsServer: () => 'http://localhost:9998',
  getMachineId: () => 'e2e-test-machine-id',
  getLoggedInUserId: () => 'e2e-test-user',
  getToken: () => 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOiJlMmUtdGVzdC11c2VyIiwiZXhwIjo0MTAyNDQ0ODAwfQ.sig', // valid IST JWT {uid:'e2e-test-user', exp:2100} — S4 fail-closed gate requires one
  getSessionProfile: () => undefined,
  getSessionDetect: () => true,
  getClaudeSessionId: () => undefined,
  getSessionManager: () => undefined,
  acquireSingletonLock: () => true,
  releaseSingletonLock: () => {}
}))


import { exec } from 'child_process'
import { captureWithAnsi } from './tmux.js'
import { MultiSessionAgent } from './multi-agent.js'

/**
 * Poll until `cond()` holds (condition-based wait). Replaces fixed sleeps that
 * raced under CPU contention: register/capture/unregister are fire-and-forget
 * HTTP round-trips, so a fixed delay is not a guarantee they have landed.
 */
const waitUntil = (cond: () => boolean, timeout = 8000) =>
  vi.waitFor(() => { if (!cond()) throw new Error('waitUntil: condition not met') }, { timeout, interval: 20 })


const mockExec = exec as unknown as ReturnType<typeof vi.fn>
const mockCaptureWithAnsi = captureWithAnsi as ReturnType<typeof vi.fn>

/** Helper: create an HTTP test server that records requests */
function createTestServer(): {
  server: Server
  port: number
  requests: Array<{ path: string; body: any; time: number }>
  start: () => Promise<number>
  close: () => Promise<void>
} {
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
        res.end(JSON.stringify({ ok: true, sessionId: parsed?.sessionId }))
      } else if (req.url === '/api/agent/capture') {
        res.end(JSON.stringify({
          status: { primary: 'active', health: 'ALIVE' },
          processingTimeMs: 1
        }))
      } else if (req.url === '/api/agent/unregister') {
        res.end(JSON.stringify({ ok: true }))
      } else {
        res.statusCode = 404
        res.end(JSON.stringify({ error: 'not found' }))
      }
    })
  })

  let port = 0
  return {
    server,
    get port() { return port },
    requests,
    start: () => new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port
        resolve(port)
      })
    }),
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections() // don't let keep-alive agent sockets stall close()
    })
  }
}

describe('E2E Integration - Real HTTP Server', () => {
  let testServer: ReturnType<typeof createTestServer>
  let agent: MultiSessionAgent

  beforeAll(async () => {
    testServer = createTestServer()
    await testServer.start()
  })

  afterAll(async () => {
    await testServer.close()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    testServer.requests.length = 0

    // Mock tmux list-sessions
    mockExec.mockImplementation((cmd: string, callback: Function) => {
      if (cmd.includes('list-sessions')) {
        callback(null, { stdout: 'ist--e2e-test-session\n' })
      } else {
        callback(null, { stdout: '' })
      }
    })

    // Mock capture output
    mockCaptureWithAnsi.mockResolvedValue({
      stripped: { content: '✽ Working... (2s)', lineCount: 1 },
      ansi: { content: '\x1b[32m✽\x1b[0m Working...', lineCount: 1 }
    })
  })

  afterEach(async () => {
    if (agent) {
      agent.stop()
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  })

  it('should send register request to HTTP server', async () => {
    agent = new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${testServer.port}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:9998',
      userId: 'e2e-test-user',
      enableTokenTracking: false
    })

    await agent.start()

    // Wait for scan + register + capture
    await waitUntil(() => testServer.requests.filter(r => r.path === '/api/agent/register').length > 0)

    const registerReqs = testServer.requests.filter(r => r.path === '/api/agent/register')
    expect(registerReqs.length).toBeGreaterThan(0)
    expect(registerReqs[0].body.sessionId).toBe('e2e-test-session')
    expect(registerReqs[0].body.cliType).toBe('claude')
  })

  it('should send capture requests after registration', async () => {
    agent = new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${testServer.port}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:9998',
      userId: 'e2e-test-user',
      enableTokenTracking: false
    })

    await agent.start()
    await waitUntil(() => testServer.requests.filter(r => r.path === '/api/agent/capture').length > 0)

    const captureReqs = testServer.requests.filter(r => r.path === '/api/agent/capture')
    expect(captureReqs.length).toBeGreaterThan(0)

    const capture = captureReqs[0]
    expect(capture.body.sessionId).toBe('e2e-test-session')
    expect(capture.body.data.tailContent).toBeDefined()
    expect(capture.body.data.timestamp).toBeDefined()
  })

  it('should include correct metadata in register message', async () => {
    agent = new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${testServer.port}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:9998',
      userId: 'e2e-test-user',
      enableTokenTracking: false
    })

    await agent.start()
    await waitUntil(() => testServer.requests.filter(r => r.path === '/api/agent/register').length > 0)

    const registerMsg = testServer.requests.find(r => r.path === '/api/agent/register')
    expect(registerMsg).toBeDefined()
    expect(registerMsg!.body.machineId).toBe('e2e-test-machine-id')
    expect(registerMsg!.body.userId).toBe('e2e-test-user')
  })

  it('should send both registers and captures', async () => {
    agent = new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${testServer.port}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:9998',
      userId: 'e2e-test-user',
      enableTokenTracking: false
    })

    await agent.start()
    await waitUntil(() => testServer.requests.filter(r => r.path === '/api/agent/register').length >= 1 && testServer.requests.filter(r => r.path === '/api/agent/capture').length >= 1)

    const registerCount = testServer.requests.filter(r => r.path === '/api/agent/register').length
    const captureCount = testServer.requests.filter(r => r.path === '/api/agent/capture').length

    // Should have registered and sent captures
    expect(registerCount).toBeGreaterThanOrEqual(1)
    expect(captureCount).toBeGreaterThanOrEqual(1)
  }, 5000)

  it('should handle multiple sessions', async () => {
    mockExec.mockImplementation((cmd: string, callback: Function) => {
      if (cmd.includes('list-sessions')) {
        callback(null, { stdout: 'ist--session-1\nist--session-2\nist--session-3\n' })
      } else {
        callback(null, { stdout: '' })
      }
    })

    agent = new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${testServer.port}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:9998',
      userId: 'e2e-test-user',
      enableTokenTracking: false
    })

    await agent.start()
    await waitUntil(() => ['session-1', 'session-2', 'session-3'].every(id => testServer.requests.some(r => r.path === '/api/agent/register' && r.body?.sessionId === id)))

    const registerReqs = testServer.requests.filter(r => r.path === '/api/agent/register')
    const sessionIds = registerReqs.map(r => r.body.sessionId)

    expect(sessionIds).toContain('session-1')
    expect(sessionIds).toContain('session-2')
    expect(sessionIds).toContain('session-3')
  })

  it('should send unregister on agent stop', async () => {
    mockExec.mockImplementation((cmd: string, callback: Function) => {
      if (cmd.includes('list-sessions')) {
        callback(null, { stdout: 'ist--temp-session\n' })
      } else {
        callback(null, { stdout: '' })
      }
    })

    agent = new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${testServer.port}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:9998',
      userId: 'e2e-test-user',
      enableTokenTracking: false
    })

    await agent.start()
    await waitUntil(() => testServer.requests.filter(r => r.path === '/api/agent/register').length > 0)

    // Verify session was registered
    const registerReqs = testServer.requests.filter(r => r.path === '/api/agent/register')
    expect(registerReqs.length).toBeGreaterThan(0)

    // Stop agent — should trigger unregister
    agent.stop()
    await waitUntil(() => testServer.requests.filter(r => r.path === '/api/agent/unregister').length > 0)

    const unregisterReqs = testServer.requests.filter(r => r.path === '/api/agent/unregister')
    expect(unregisterReqs.length).toBeGreaterThan(0)
    expect(unregisterReqs[0].body.sessionId).toBe('temp-session')
  }, 5000)
})

describe('E2E - Message Flow Validation', () => {
  let testServer: ReturnType<typeof createTestServer>
  let agent: MultiSessionAgent

  beforeAll(async () => {
    testServer = createTestServer()
    await testServer.start()
  })

  afterAll(async () => {
    await testServer.close()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    testServer.requests.length = 0

    mockExec.mockImplementation((cmd: string, callback: Function) => {
      if (cmd.includes('list-sessions')) {
        callback(null, { stdout: 'ist--flow-test\n' })
      } else {
        callback(null, { stdout: '' })
      }
    })

    mockCaptureWithAnsi.mockResolvedValue({
      stripped: { content: 'test content', lineCount: 1 },
      ansi: { content: 'test content', lineCount: 1 }
    })
  })

  afterEach(async () => {
    if (agent) {
      agent.stop()
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  })

  it('should follow correct message sequence: register → captures', async () => {
    agent = new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${testServer.port}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:9998',
      userId: 'test-user',
      enableTokenTracking: false
    })

    await agent.start()
    await waitUntil(() => testServer.requests.some(r => r.path === '/api/agent/capture' && r.body?.sessionId === 'flow-test'))

    const firstRegisterIdx = testServer.requests.findIndex(
      r => r.path === '/api/agent/register' && r.body?.sessionId === 'flow-test'
    )
    const firstCaptureIdx = testServer.requests.findIndex(
      r => r.path === '/api/agent/capture' && r.body?.sessionId === 'flow-test'
    )

    expect(firstRegisterIdx).toBeGreaterThanOrEqual(0)
    expect(firstCaptureIdx).toBeGreaterThanOrEqual(0)
    // Register should come before capture
    expect(firstRegisterIdx).toBeLessThan(firstCaptureIdx)
  })

  it('should maintain consistent capture rate', async () => {
    agent = new MultiSessionAgent({
      serverUrls: [`http://127.0.0.1:${testServer.port}`],
      localPort: 0,
      statsServerUrl: 'http://localhost:9998',
      userId: 'test-user',
      enableTokenTracking: false
    })

    await agent.start()
    await waitUntil(() => testServer.requests.filter(r => r.path === '/api/agent/capture').length > 3)

    const captures = testServer.requests.filter(
      r => r.path === '/api/agent/capture'
    )

    // Should have multiple captures
    expect(captures.length).toBeGreaterThan(3)

    // Check capture intervals are roughly consistent
    if (captures.length >= 3) {
      const intervals: number[] = []
      for (let i = 1; i < captures.length; i++) {
        intervals.push(captures[i].time - captures[i - 1].time)
      }
      const avgInterval = intervals.reduce((a, b) => a + b, 0) / intervals.length
      expect(avgInterval).toBeLessThan(500)
    }
  })
})
