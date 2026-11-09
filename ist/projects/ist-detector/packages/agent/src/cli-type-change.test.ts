/**
 * CLI Type Change Detection Tests
 *
 * Proves that when IST_CLI_TYPE changes for an existing session (e.g., codex -> claude restart),
 * scanSessions picks up the change and re-registers with the server.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'

// Track what cliType the mock exec returns for IST_CLI_TYPE
let mockCliType = 'codex'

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
  getMachineId: () => 'test-machine-id',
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
import { MultiSessionAgent } from './multi-agent.js'

const mockExec = exec as unknown as ReturnType<typeof vi.fn>

function setupMockExec() {
  mockExec.mockImplementation((cmd: string, cb: (err: Error | null, result: { stdout: string; stderr: string }) => void) => {
    if (cmd.includes('list-sessions')) {
      cb(null, { stdout: 'ist--token-mgr\n', stderr: '' })
    } else if (cmd.includes('IST_CLI_TYPE')) {
      cb(null, { stdout: `IST_CLI_TYPE=${mockCliType}\n`, stderr: '' })
    } else if (cmd.includes('capture-pane')) {
      cb(null, { stdout: 'some content', stderr: '' })
    } else {
      cb(null, { stdout: '', stderr: '' })
    }
  })
}

describe('CLI type change detection in scanSessions', () => {
  let server: Server
  let serverUrl: string
  let registerRequests: Array<{ path: string; body: any }>

  beforeEach(async () => {
    registerRequests = []
    mockCliType = 'codex'

    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        let parsed: any = null
        try { parsed = JSON.parse(body) } catch {}

        if (req.url === '/api/agent/register') {
          registerRequests.push({ path: req.url, body: parsed })
        }

        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true, sessionId: parsed?.sessionId }))
      })
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address() as AddressInfo
    serverUrl = `http://127.0.0.1:${addr.port}`

    setupMockExec()
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() })
    vi.restoreAllMocks()
  })

  it('re-registers session when cliType changes from codex to claude', async () => {
    const agent = new MultiSessionAgent({
      serverUrls: [serverUrl],
      localPort: 0,
      statsServerUrl: '',
      userId: 'test-user',
      enableTokenTracking: false,
      pollInterval: undefined
    })

    // First scan: discovers session with cliType=codex
    await (agent as any).scanSessions()

    // Wait (condition, not a fixed sleep) until the HTTP register round-trip has
    // completed — a re-register issued while the first one is still in flight is
    // de-duplicated by design, so the second scan must start after this.
    await vi.waitFor(() => {
      expect(registerRequests.find(r => r.body?.sessionId === 'token-mgr')).toBeDefined()
      expect((agent as any).sessions.get('ist--token-mgr')?.registered).toBe(true)
    }, { timeout: 5000, interval: 20 })

    const firstRegister = registerRequests.find(r => r.body?.sessionId === 'token-mgr')
    expect(firstRegister!.body.cliType).toBe('codex')

    // Now CLI restarts as claude
    mockCliType = 'claude'
    const prevCount = registerRequests.length

    // Second scan: session already exists, should detect cliType change
    await (agent as any).scanSessions()

    // Should have sent a new register with cliType=claude
    await vi.waitFor(() => {
      const reRegister = registerRequests.slice(prevCount).find(r => r.body?.sessionId === 'token-mgr')
      expect(reRegister).toBeDefined()
      expect(reRegister!.body.cliType).toBe('claude')
    }, { timeout: 5000, interval: 20 })

    // Internal session state should reflect the change
    const session = (agent as any).sessions.get('ist--token-mgr')
    expect(session.cliType).toBe('claude')
  })

  it('does NOT re-register when cliType stays the same', async () => {
    const agent = new MultiSessionAgent({
      serverUrls: [serverUrl],
      localPort: 0,
      statsServerUrl: '',
      userId: 'test-user',
      enableTokenTracking: false,
      pollInterval: undefined
    })

    // First scan
    await (agent as any).scanSessions()
    await vi.waitFor(() => {
      expect((agent as any).sessions.get('ist--token-mgr')?.registered).toBe(true)
    }, { timeout: 5000, interval: 20 })
    const countAfterFirst = registerRequests.length

    // Second scan: same cliType
    await (agent as any).scanSessions()
    // Absence check: a fixed grace period is the only option here.
    await new Promise(r => setTimeout(r, 200))

    // No new register calls
    expect(registerRequests.length).toBe(countAfterFirst)
  })
})
