/**
 * S4 fail-closed auth on agent HTTP requests.
 *
 *  - authHeaders(): ALWAYS Bearer for a usable token; a missing / confirmed-expired
 *    token is auth-fatal (exit EXIT_AUTH, request NOT sent) — no tokenless fallback.
 *  - Server contract (primary server only):
 *      error|code ∈ {auth_required, token_expired, token_invalid} → fatal
 *      403 uid_mismatch → fatal · 503 auth_unavailable → not fatal (backoff)
 *      uncoded 401 ×3 spanning ≥ 2 min → fatal · other 403 → not fatal
 *  - body.userId is the token's payload.uid, re-derived per request.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'

// Controllable token returned by the mocked config.getToken().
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

import { MultiSessionAgent } from './multi-agent.js'
import { EXIT_AUTH, UNCODED_401_MIN_SPAN_MS } from './auth.js'

/** Build an unsigned-ish JWT with the given payload (base64url). */
function makeJwt(payload: object): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`
}
const NOW_S = () => Math.floor(Date.now() / 1000)
const validJwt = (uid = 'test-user') => makeJwt({ uid, exp: NOW_S() + 3600 })

type Reply = { status: number; body: unknown }

// HTTP server that records requests and answers with a scripted reply.
function createScriptedServer(reply: () => Reply = () => ({ status: 200, body: { ok: true, sessions: [] } })) {
  const seen: Array<{ path: string; authorization?: string; body?: any }> = []
  let next = reply
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      let body: any
      try { body = raw ? JSON.parse(raw) : undefined } catch { body = raw }
      seen.push({ path: req.url || '', authorization: req.headers['authorization'] as string | undefined, body })
      const r = next()
      res.statusCode = r.status
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(r.body))
    })
  })
  return {
    seen,
    setReply: (r: () => Reply) => { next = r },
    start: (): Promise<number> => new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port))),
    close: (): Promise<void> => new Promise((r) => server.close(() => r()))
  }
}

type Priv = {
  authHeaders(): Record<string, string>
  httpFetch(u: string, p: string, b: object): Promise<unknown>
  httpRegisterSession(s: object, o?: object): Promise<boolean>
  authFatal: string | null
}
const priv = (a: MultiSessionAgent) => a as unknown as Priv

let srv: ReturnType<typeof createScriptedServer>
let mirror: ReturnType<typeof createScriptedServer> | null
let base: string
let exitSpy: ReturnType<typeof vi.spyOn>
let errSpy: ReturnType<typeof vi.spyOn>

async function makeAgent(opts: { withMirror?: boolean; hooks?: { beforeAuthExit?: () => void } } = {}): Promise<MultiSessionAgent> {
  srv = createScriptedServer()
  base = `http://127.0.0.1:${await srv.start()}`
  const urls = [base]
  mirror = null
  if (opts.withMirror) {
    mirror = createScriptedServer()
    urls.push(`http://127.0.0.1:${await mirror.start()}`)
  }
  return new MultiSessionAgent({
    serverUrls: urls,
    statsServerUrl: 'http://localhost:19998',
    enableTokenTracking: false
  } as unknown as ConstructorParameters<typeof MultiSessionAgent>[0], opts.hooks)
}

function errText(): string {
  return errSpy.mock.calls.map((c) => String(c[0])).join('\n')
}

beforeEach(() => {
  vi.clearAllMocks()
  tokenState.value = undefined
  // Non-throwing exit mock: the agent must stop on its own (authFatal latch).
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await srv?.close()
  if (mirror) await mirror.close()
})

describe('authHeaders() — fail-closed (no tokenless fallback)', () => {
  it('returns Bearer header for a valid (future-exp) JWT', async () => {
    const jwt = validJwt()
    tokenState.value = jwt
    const agent = await makeAgent()
    expect(priv(agent).authHeaders()).toEqual({ Authorization: `Bearer ${jwt}` })
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('no token → auth-fatal: throws, exits EXIT_AUTH with the re-login message', async () => {
    const agent = await makeAgent()
    expect(() => priv(agent).authHeaders()).toThrow(/auth fatal: missing/)
    expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
    expect(errText()).toContain("IST login required — run 'detector-agent login'")
  })

  it('confirmed-expired JWT → auth-fatal (NOT dropped to a tokenless request)', async () => {
    tokenState.value = makeJwt({ uid: 'test-user', exp: NOW_S() - 3600 })
    const agent = await makeAgent()
    expect(() => priv(agent).authHeaders()).toThrow(/auth fatal: expired/)
    expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
    expect(errText()).toContain("IST login expired — run 'detector-agent login', then restart")
  })

  it('exp === now boundary is treated as expired', async () => {
    const FIXED_MS = 1893456000000
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(FIXED_MS)
    tokenState.value = makeJwt({ exp: Math.floor(FIXED_MS / 1000) })
    const agent = await makeAgent()
    expect(() => priv(agent).authHeaders()).toThrow(/expired/)
    expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
  })

  it('undecodable token is still sent (server is the verify authority)', async () => {
    tokenState.value = 'opaque-not-a-jwt'
    const agent = await makeAgent()
    expect(priv(agent).authHeaders()).toEqual({ Authorization: 'Bearer opaque-not-a-jwt' })
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('env-sourced token: message points at IST_SESSION_TOKEN', async () => {
    const saved = process.env.IST_SESSION_TOKEN
    process.env.IST_SESSION_TOKEN = 'x'
    try {
      tokenState.value = makeJwt({ exp: NOW_S() - 10 })
      const agent = await makeAgent()
      expect(() => priv(agent).authHeaders()).toThrow()
      expect(errText()).toContain('IST_SESSION_TOKEN environment variable')
    } finally {
      if (saved === undefined) delete process.env.IST_SESSION_TOKEN
      else process.env.IST_SESSION_TOKEN = saved
    }
  })

  it('auth-fatal runs the beforeAuthExit hook (singleton lock release) once', async () => {
    const hook = vi.fn()
    const agent = await makeAgent({ hooks: { beforeAuthExit: hook } })
    expect(() => priv(agent).authHeaders()).toThrow()
    expect(() => priv(agent).authHeaders()).toThrow() // latched, idempotent
    expect(hook).toHaveBeenCalledTimes(1)
    expect(exitSpy).toHaveBeenCalledTimes(1)
  })
})

describe('httpFetch wire', () => {
  it('attaches Authorization: Bearer <token>', async () => {
    const jwt = validJwt()
    tokenState.value = jwt
    const agent = await makeAgent()
    await priv(agent).httpFetch(base, '/api/agent/register', { sessionId: 's1' })
    expect(srv.seen.find((r) => r.path === '/api/agent/register')?.authorization).toBe(`Bearer ${jwt}`)
  })

  it('no token → request is NOT sent at all', async () => {
    const agent = await makeAgent()
    const r = await priv(agent).httpFetch(base, '/api/agent/register', { sessionId: 's1' })
    expect(r).toBeNull()
    expect(srv.seen).toHaveLength(0)
    expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
  })

  it('confirmed-expired → request is NOT sent', async () => {
    tokenState.value = makeJwt({ exp: NOW_S() - 3600 })
    const agent = await makeAgent()
    await priv(agent).httpFetch(base, '/api/agent/register', { sessionId: 's1' })
    expect(srv.seen).toHaveLength(0)
  })

  it('after auth-fatal, later requests are suppressed (no retry storm)', async () => {
    tokenState.value = validJwt()
    const agent = await makeAgent()
    srv.setReply(() => ({ status: 401, body: { error: 'token_expired' } }))
    await priv(agent).httpFetch(base, '/api/agent/capture', {})
    for (let i = 0; i < 5; i++) await priv(agent).httpFetch(base, '/api/agent/capture', {})
    expect(srv.seen).toHaveLength(1)
  })

  it('running daemon crossing the 30-day boundary: next request stops the agent', async () => {
    tokenState.value = makeJwt({ uid: 'test-user', exp: NOW_S() + 3600 })
    const agent = await makeAgent()
    await priv(agent).httpFetch(base, '/api/agent/capture', {})
    expect(srv.seen).toHaveLength(1)
    tokenState.value = makeJwt({ uid: 'test-user', exp: NOW_S() - 1 }) // boundary reached
    await priv(agent).httpFetch(base, '/api/agent/capture', {})
    expect(srv.seen).toHaveLength(1)
    expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
  })

  it('re-login while running: the new token is used without a restart', async () => {
    tokenState.value = validJwt()
    const agent = await makeAgent()
    const fresh = makeJwt({ uid: 'test-user', exp: NOW_S() + 30 * 86400 })
    tokenState.value = fresh
    await priv(agent).httpFetch(base, '/api/agent/capture', {})
    expect(srv.seen[0].authorization).toBe(`Bearer ${fresh}`)
  })
})

describe('server auth contract (S4)', () => {
  async function send(agent: MultiSessionAgent, url = base) {
    return priv(agent).httpFetch(url, '/api/agent/register', { sessionId: 's1' })
  }

  for (const code of ['auth_required', 'token_expired', 'token_invalid']) {
    it(`401 error=${code} → immediate fatal exit`, async () => {
      tokenState.value = validJwt()
      const agent = await makeAgent()
      srv.setReply(() => ({ status: 401, body: { error: code } }))
      await send(agent)
      expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
      expect(priv(agent).authFatal).toBe(code)
      expect(errText()).toContain('detector-agent login')
    })
  }

  it('legacy `code` field is recognised too (code=token_expired)', async () => {
    tokenState.value = validJwt()
    const agent = await makeAgent()
    srv.setReply(() => ({ status: 401, body: { code: 'token_expired', error: 'Unauthorized' } }))
    await send(agent)
    expect(priv(agent).authFatal).toBe('token_expired')
  })

  it('403 uid_mismatch → immediate fatal exit with account-mismatch message', async () => {
    tokenState.value = validJwt()
    const agent = await makeAgent()
    srv.setReply(() => ({ status: 403, body: { error: 'uid_mismatch' } }))
    await send(agent)
    expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
    expect(errText()).toContain('uid_mismatch')
  })

  it('503 auth_unavailable → NOT fatal (backoff, keeps running)', async () => {
    tokenState.value = validJwt()
    const agent = await makeAgent()
    srv.setReply(() => ({ status: 503, body: { error: 'auth_unavailable' } }))
    for (let i = 0; i < 5; i++) await send(agent)
    expect(exitSpy).not.toHaveBeenCalled()
    expect(priv(agent).authFatal).toBeNull()
  })

  it('other 403 (e.g. entitlement/session limit) → NOT fatal', async () => {
    tokenState.value = validJwt()
    const agent = await makeAgent()
    srv.setReply(() => ({ status: 403, body: { error: 'session_limit' } }))
    for (let i = 0; i < 5; i++) await send(agent)
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('uncoded 401 ×3 within a burst → NOT fatal (identity blip protection)', async () => {
    tokenState.value = validJwt()
    const agent = await makeAgent()
    srv.setReply(() => ({ status: 401, body: { error: 'Unauthorized: invalid or expired token' } }))
    for (let i = 0; i < 5; i++) await send(agent)
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('uncoded 401 ×3 spanning ≥ 2 min → fatal exit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    tokenState.value = makeJwt({ uid: 'test-user', exp: NOW_S() + 86400 })
    const agent = await makeAgent()
    srv.setReply(() => ({ status: 401, body: { error: 'Unauthorized: invalid or expired token' } }))
    await send(agent)
    vi.setSystemTime(Date.now() + UNCODED_401_MIN_SPAN_MS / 2)
    await send(agent)
    expect(exitSpy).not.toHaveBeenCalled()
    vi.setSystemTime(Date.now() + UNCODED_401_MIN_SPAN_MS / 2)
    await send(agent)
    expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
    expect(priv(agent).authFatal).toBe('unauthorized')
  })

  it('a success in between resets the uncoded-401 streak', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    tokenState.value = makeJwt({ uid: 'test-user', exp: NOW_S() + 86400 })
    const agent = await makeAgent()
    const r401 = () => ({ status: 401, body: {} })
    srv.setReply(r401); await send(agent)
    vi.setSystemTime(Date.now() + UNCODED_401_MIN_SPAN_MS)
    srv.setReply(r401); await send(agent)
    srv.setReply(() => ({ status: 200, body: { ok: true } })); await send(agent)
    vi.setSystemTime(Date.now() + UNCODED_401_MIN_SPAN_MS)
    srv.setReply(r401); await send(agent)
    expect(exitSpy).not.toHaveBeenCalled()
  })

  it('mirror (non-primary) 401/403 never stops the agent', async () => {
    tokenState.value = validJwt()
    const agent = await makeAgent({ withMirror: true })
    mirror!.setReply(() => ({ status: 401, body: { error: 'token_invalid' } }))
    const mirrorUrl = (agent as unknown as { serverUrls: string[] }).serverUrls[1]
    await send(agent, mirrorUrl)
    mirror!.setReply(() => ({ status: 403, body: { error: 'uid_mismatch' } }))
    await send(agent, mirrorUrl)
    expect(exitSpy).not.toHaveBeenCalled()
  })
})

describe('body.userId = token payload.uid (no override)', () => {
  const session = () => ({
    sessionName: 'ist--s1', displayName: 's1', cliType: 'claude', registered: false,
    currentPollInterval: 200, burstUntil: 0, lastSendTime: 0, lastContentChangeTime: 0,
  })

  it('register body userId echoes the token uid (USER_ID env is ignored)', async () => {
    const saved = process.env.USER_ID
    process.env.USER_ID = 'stale-user-id'
    try {
      tokenState.value = validJwt('test-user')
      const agent = await makeAgent()
      await priv(agent).httpRegisterSession(session())
      const reg = srv.seen.find((r) => r.path === '/api/agent/register')
      expect(reg?.body.userId).toBe('test-user')
    } finally {
      if (saved === undefined) delete process.env.USER_ID
      else process.env.USER_ID = saved
    }
  })

  it('token swapped mid-run (account switch) → next request carries the NEW uid', async () => {
    tokenState.value = validJwt('user-a')
    const agent = await makeAgent()
    await priv(agent).httpRegisterSession(session())
    tokenState.value = validJwt('user-b')
    await priv(agent).httpRegisterSession(session(), { force: true })
    const regs = srv.seen.filter((r) => r.path === '/api/agent/register')
    expect(regs.map((r) => r.body.userId)).toEqual(['user-a', 'user-b'])
    // Bearer and body always agree
    expect(regs[1].authorization).toContain(tokenState.value)
  })

  it('undecodable token → userId omitted (never guessed)', async () => {
    tokenState.value = 'opaque-not-a-jwt'
    const agent = await makeAgent()
    await priv(agent).httpRegisterSession(session())
    const reg = srv.seen.find((r) => r.path === '/api/agent/register')
    expect(reg).toBeDefined()
    expect('userId' in reg!.body).toBe(false)
  })
})
