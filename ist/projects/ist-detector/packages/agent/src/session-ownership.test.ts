/**
 * S4 server PR-1 (7f5e1fe) contract additions:
 *  (1) 409 {error:'session_owned_by_other', retryable:false} on register → NOT fatal;
 *      only that session is skipped (no register, no capture) for a long window.
 *  (2) capture/unregister on a session not owned by us → 404: no full-rate resend /
 *      re-register loop (capture backoff), unregister 404 = done (not re-queued).
 *  (3) 503 auth_unavailable + Retry-After → register backoff honours it.
 *  (4) 401 loginCommand → used in the stop message (sanitised).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'

const tokenState = vi.hoisted(() => ({ value: undefined as string | undefined }))

vi.mock('child_process', () => ({ exec: vi.fn() }))
vi.mock('./tmux.js', () => ({ captureWithAnsi: vi.fn() }))
vi.mock('./config.js', () => ({
  getDetectionServer: () => 'http://localhost:19999',
  getDetectionServers: () => ['http://localhost:19999'],
  getStatsServer: () => 'http://localhost:19998',
  getDashboardUrl: () => 'https://ism.microwiseai.com',
  getMachineId: () => 'test-machine-id',
  getLoggedInUserId: () => 'test-user',
  getToken: () => tokenState.value,
  getSessionProfile: () => undefined,
  getSessionDetect: () => true,
  getClaudeSessionId: () => undefined,
  getSessionManager: () => undefined,
  acquireSingletonLock: () => true,
  releaseSingletonLock: () => {}
}))

import { MultiSessionAgent, OWNED_BY_OTHER_BACKOFF_MS, CAPTURE_404_BACKOFF_MAX_MS } from './multi-agent.js'
import { EXIT_AUTH } from './auth.js'

function makeJwt(payload: object): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`
}

type Reply = { status: number; body: unknown; headers?: Record<string, string> }
type Route = (path: string) => Reply

function createScriptedServer() {
  const seen: Array<{ path: string; body?: any }> = []
  let route: Route = () => ({ status: 200, body: { ok: true } })
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const path = req.url || ''
      seen.push({ path, body: raw ? JSON.parse(raw) : undefined })
      const r = route(path)
      res.statusCode = r.status
      res.setHeader('Content-Type', 'application/json')
      for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v)
      res.end(JSON.stringify(r.body))
    })
  })
  return {
    seen,
    count: (p: string) => seen.filter((s) => s.path === p).length,
    setRoute: (r: Route) => { route = r },
    start: (): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port))),
    close: (): Promise<void> => new Promise((r) => server.close(() => r()))
  }
}

type Sess = {
  sessionName: string; displayName: string; cliType: string; registered: boolean
  currentPollInterval: number; burstUntil: number; lastSendTime: number; lastContentChangeTime: number
  registerBackoffUntil?: number; ownedByOtherUntil?: number; captureBackoffUntil?: number; capture404Count?: number
}
type Priv = {
  httpRegisterSession(s: Sess, o?: { force?: boolean }): Promise<boolean>
  httpSendCapture(s: Sess, d: object): Promise<unknown>
  httpUnregisterSession(name: string): Promise<boolean>
  unregisterSession(name: string): void
  pendingUnregisters: Array<{ displayName: string }>
  authFatal: string | null
}
const priv = (a: MultiSessionAgent) => a as unknown as Priv
const newSession = (): Sess => ({
  sessionName: 'ist--s1', displayName: 's1', cliType: 'claude', registered: false,
  currentPollInterval: 200, burstUntil: 0, lastSendTime: 0, lastContentChangeTime: 0,
})
const capture = { tailContent: 'x', timestamp: new Date().toISOString() }

let srv: ReturnType<typeof createScriptedServer>
let mirror: ReturnType<typeof createScriptedServer> | null = null
let exitSpy: ReturnType<typeof vi.spyOn>
let warnSpy: ReturnType<typeof vi.spyOn>
let errSpy: ReturnType<typeof vi.spyOn>

async function makeAgent(withMirror = false): Promise<MultiSessionAgent> {
  srv = createScriptedServer()
  const urls = [`http://127.0.0.1:${await srv.start()}`]
  if (withMirror) {
    mirror = createScriptedServer()
    urls.push(`http://127.0.0.1:${await mirror.start()}`)
  }
  return new MultiSessionAgent({
    serverUrls: urls, statsServerUrl: 'http://localhost:19998', enableTokenTracking: false,
  } as unknown as ConstructorParameters<typeof MultiSessionAgent>[0])
}

beforeEach(() => {
  tokenState.value = makeJwt({ uid: 'test-user', exp: Math.floor(Date.now() / 1000) + 86400 })
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await srv?.close()
  if (mirror) { await mirror.close(); mirror = null }
})

const owned409: Reply = { status: 409, body: { error: 'session_owned_by_other', message: 'Session name is registered by another account', retryable: false } }

describe('(1) 409 session_owned_by_other on register', () => {
  it('does NOT stop the process; parks only that session for the long window + logs', async () => {
    const agent = await makeAgent()
    srv.setRoute(() => owned409)
    const s = newSession()
    const t0 = Date.now()
    expect(await priv(agent).httpRegisterSession(s)).toBe(false)
    expect(exitSpy).not.toHaveBeenCalled()
    expect(priv(agent).authFatal).toBeNull()
    expect(s.registered).toBe(false)
    expect(s.ownedByOtherUntil! - t0).toBeGreaterThanOrEqual(OWNED_BY_OTHER_BACKOFF_MS - 50)
    expect(String(warnSpy.mock.calls[0][0])).toContain('s1: session name is registered by another account')
  })

  it('no re-register loop and no captures while parked', async () => {
    const agent = await makeAgent()
    srv.setRoute(() => owned409)
    const s = newSession()
    await priv(agent).httpRegisterSession(s)
    for (let i = 0; i < 10; i++) {
      await priv(agent).httpRegisterSession(s)
      await priv(agent).httpSendCapture(s, capture)
    }
    expect(srv.count('/api/agent/register')).toBe(1)
    expect(srv.count('/api/agent/capture')).toBe(0)
  })

  it('other sessions keep working', async () => {
    const agent = await makeAgent()
    srv.setRoute((p) => (p === '/api/agent/register' ? owned409 : { status: 200, body: { status: null } }))
    const parked = newSession()
    await priv(agent).httpRegisterSession(parked)
    srv.setRoute(() => ({ status: 200, body: { ok: true, status: null } }))
    const other = { ...newSession(), sessionName: 'ist--s2', displayName: 's2' }
    expect(await priv(agent).httpRegisterSession(other)).toBe(true)
    expect(await priv(agent).httpSendCapture(other, capture)).not.toBeNull()
  })

  it('after the window, register is retried once; success un-parks the session', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const agent = await makeAgent()
    srv.setRoute(() => owned409)
    const s = newSession()
    await priv(agent).httpRegisterSession(s)
    vi.setSystemTime(Date.now() + OWNED_BY_OTHER_BACKOFF_MS + 1)
    srv.setRoute(() => ({ status: 200, body: { ok: true } }))
    expect(await priv(agent).httpRegisterSession(s)).toBe(true)
    expect(s.ownedByOtherUntil).toBe(0)
    expect(srv.count('/api/agent/register')).toBe(2)
  })

  it('a non-owned 409 (other error) uses the normal short backoff', async () => {
    const agent = await makeAgent()
    srv.setRoute(() => ({ status: 409, body: { error: 'something_else' } }))
    const s = newSession()
    const t0 = Date.now()
    await priv(agent).httpRegisterSession(s)
    expect(s.ownedByOtherUntil).toBeUndefined()
    expect(s.registerBackoffUntil! - t0).toBeLessThanOrEqual(30_000 + 50)
  })

  it('a mirror 409 does not park the session (primary decides)', async () => {
    const agent = await makeAgent(true)
    mirror!.setRoute(() => owned409)
    const s = newSession()
    expect(await priv(agent).httpRegisterSession(s)).toBe(true)
    expect(s.ownedByOtherUntil).toBe(0)
  })
})

describe('(2) 404 on capture / unregister', () => {
  it('capture 404 → not fatal, session marked unregistered, captures backed off (no full-rate resend)', async () => {
    const agent = await makeAgent()
    srv.setRoute(() => ({ status: 404, body: { error: 'Session not found' } }))
    const s = { ...newSession(), registered: true }
    expect(await priv(agent).httpSendCapture(s, capture)).toBeNull()
    expect(exitSpy).not.toHaveBeenCalled()
    expect(s.registered).toBe(false)
    for (let i = 0; i < 20; i++) await priv(agent).httpSendCapture(s, capture)
    expect(srv.count('/api/agent/capture')).toBe(1)
  })

  it('capture 404 backoff grows exponentially, capped at 5 min; success resets it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const agent = await makeAgent()
    srv.setRoute(() => ({ status: 404, body: { error: 'Session not found' } }))
    const s = { ...newSession(), registered: true }
    const windows: number[] = []
    for (let i = 0; i < 12; i++) {
      await priv(agent).httpSendCapture(s, capture)
      windows.push(s.captureBackoffUntil! - Date.now())
      vi.setSystemTime(s.captureBackoffUntil! + 1)
    }
    expect(windows[0]).toBeGreaterThanOrEqual(2000 - 50)
    expect(windows[1]).toBeGreaterThan(windows[0])
    expect(Math.max(...windows)).toBeLessThanOrEqual(CAPTURE_404_BACKOFF_MAX_MS)
    srv.setRoute(() => ({ status: 200, body: { status: null } }))
    expect(await priv(agent).httpSendCapture(s, capture)).not.toBeNull()
    expect(s.capture404Count).toBe(0)
    expect(s.captureBackoffUntil).toBe(0)
  })

  it('capture 404 then register 409 → session parked (no register/capture loop)', async () => {
    const agent = await makeAgent()
    srv.setRoute((p) => (p === '/api/agent/capture' ? { status: 404, body: { error: 'Session not found' } } : owned409))
    const s = { ...newSession(), registered: true }
    await priv(agent).httpSendCapture(s, capture)
    for (let i = 0; i < 10; i++) {
      if (!s.registered) await priv(agent).httpRegisterSession(s)
      await priv(agent).httpSendCapture(s, capture)
    }
    expect(srv.count('/api/agent/register')).toBe(1)
    expect(srv.count('/api/agent/capture')).toBe(1)
  })

  it('unregister 404 counts as done — not queued for retry / persistence', async () => {
    const agent = await makeAgent()
    srv.setRoute(() => ({ status: 404, body: { error: 'Session not found' } }))
    expect(await priv(agent).httpUnregisterSession('s1')).toBe(true)
    priv(agent).unregisterSession('s1')
    await new Promise((r) => setTimeout(r, 100))
    expect(priv(agent).pendingUnregisters).toHaveLength(0)
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('unregister 5xx is still queued for retry (unchanged)', async () => {
    const agent = await makeAgent()
    srv.setRoute(() => ({ status: 500, body: {} }))
    priv(agent).unregisterSession('s1')
    await new Promise((r) => setTimeout(r, 100))
    expect(priv(agent).pendingUnregisters.map((p) => p.displayName)).toEqual(['s1'])
  })
})

describe('(3) 503 auth_unavailable + Retry-After', () => {
  it('register backoff honours Retry-After: 30 (not the 2s default); not fatal', async () => {
    const agent = await makeAgent()
    srv.setRoute(() => ({ status: 503, body: { error: 'auth_unavailable', retryable: true }, headers: { 'Retry-After': '30' } }))
    const s = newSession()
    const t0 = Date.now()
    expect(await priv(agent).httpRegisterSession(s)).toBe(false)
    expect(s.registerBackoffUntil! - t0).toBeGreaterThanOrEqual(30_000 - 50)
    expect(exitSpy).not.toHaveBeenCalled()
    await priv(agent).httpRegisterSession(s) // inside window → not sent
    expect(srv.count('/api/agent/register')).toBe(1)
  })

  it('without Retry-After the normal exponential backoff applies', async () => {
    const agent = await makeAgent()
    srv.setRoute(() => ({ status: 503, body: { error: 'auth_unavailable' } }))
    const s = newSession()
    const t0 = Date.now()
    await priv(agent).httpRegisterSession(s)
    expect(s.registerBackoffUntil! - t0).toBeLessThan(5_000)
  })
})

describe('(4) 401 loginCommand in the stop message', () => {
  it('uses the server-provided loginCommand', async () => {
    const agent = await makeAgent()
    srv.setRoute(() => ({ status: 401, body: { error: 'token_expired', message: 'x', loginCommand: 'ist login' } }))
    await priv(agent).httpRegisterSession(newSession())
    expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
    const errs = errSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(errs).toContain("IST login expired — run 'ist login', then restart")
  })

  it('ignores an unsafe loginCommand (falls back to detector-agent login)', async () => {
    const agent = await makeAgent()
    srv.setRoute(() => ({ status: 401, body: { error: 'token_invalid', loginCommand: 'rm -rf ~; \u001b[2J' } }))
    await priv(agent).httpRegisterSession(newSession())
    const errs = errSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(errs).toContain("run 'detector-agent login'")
    expect(errs).not.toContain('rm -rf')
  })
})
