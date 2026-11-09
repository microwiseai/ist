/**
 * start-gate — hosted-only + login-required (fail-closed).
 *
 * The agent runs a single hosted flow: it always requires a logged-in identity and
 * always posts captures to the hosted detection server (SSOT). There are no run
 * modes (--mode / --local / IST_MODE were removed).
 *
 * Cases:
 *  - no uid                    -> exit(EXIT_AUTH) (fail-closed login gate)
 *  - uid + no token            -> exit(EXIT_AUTH) (S4 fail-closed, no tokenless mode)
 *  - uid + expired token       -> exit(EXIT_AUTH)
 *  - token uid ≠ login uid     -> exit(EXIT_AUTH) (uid_mismatch)
 *  - uid + valid token         -> starts; D-3 pre-expiry warning; auth watch stops at expiry
 *  - decodeJwtExp: valid / missing / malformed
 *  - parseDaemonArgs: hosted-only server resolution + --mode/--local removal regression
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const tokenState = vi.hoisted(() => ({ value: undefined as string | undefined }))
// Mutable REAL-login state (SSOT credentials.uid). A test can null this out to
// simulate "not logged in" while still passing a raw --user/USER_ID value.
const loginState = vi.hoisted(() => ({ uid: 'test-user' as string | undefined }))
// Mutable so a single test can point the SSOT (getDetectionServers) at a *remote*
// URL and assert that captures route there (hosted-only). Default is loopback.
const serverState = vi.hoisted(() => ({
  detectionServers: ['http://localhost:19999'] as string[]
}))

vi.mock('child_process', () => ({ exec: vi.fn() }))
vi.mock('./tmux.js', () => ({ captureWithAnsi: vi.fn() }))
vi.mock('./config.js', () => ({
  getDetectionServer: () => serverState.detectionServers[0],
  getDetectionServers: () => [...serverState.detectionServers],
  getStatsServer: () => 'http://localhost:19998',
  getDashboardUrl: () => 'https://ism.microwiseai.com',
  getMachineId: () => 'test-machine-id',
  getLoggedInUserId: () => loginState.uid,
  getToken: () => tokenState.value,
  getSessionProfile: () => undefined,
  getSessionDetect: () => true,
  getClaudeSessionId: () => undefined,
  getSessionManager: () => undefined,
  acquireSingletonLock: () => true,
  releaseSingletonLock: () => {}
}))

import { MultiSessionAgent, decodeJwtExp, parseDaemonArgs } from './multi-agent.js'
import { EXIT_AUTH, AUTH_WATCH_INTERVAL_MS } from './auth.js'

/** Build an unsigned-ish JWT with the given payload (base64url), for exp tests. */
function makeJwt(payload: object): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`
}

const NOW_S = Math.floor(Date.now() / 1000)

function makeAgent(): MultiSessionAgent {
  return new MultiSessionAgent({
    serverUrls: ['http://127.0.0.1:65535'],
    statsServerUrl: 'http://127.0.0.1:65534',
    userId: 'test-user',
    enableTokenTracking: false
  } as unknown as ConstructorParameters<typeof MultiSessionAgent>[0])
}

let warnSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  tokenState.value = undefined
  loginState.uid = 'test-user'
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('decodeJwtExp', () => {
  it('returns numeric exp for a valid token', () => {
    expect(decodeJwtExp(makeJwt({ exp: 1893456000, uid: 'u' }))).toBe(1893456000)
  })
  it('returns null when exp missing or non-numeric', () => {
    expect(decodeJwtExp(makeJwt({ uid: 'u' }))).toBeNull()
    expect(decodeJwtExp(makeJwt({ exp: 'soon' }))).toBeNull()
  })
  it('returns null for malformed token (not 3 parts / bad payload)', () => {
    expect(decodeJwtExp('not-a-jwt')).toBeNull()
    expect(decodeJwtExp('a.b')).toBeNull()
    expect(decodeJwtExp('a.@@@.c')).toBeNull()
  })
})

describe('start() token gate — fail-closed (S4)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>
  let errSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((): never => {
      throw new Error('__exit__')
    }) as never)
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  const errs = () => errSpy.mock.calls.map((c) => String(c[0])).join('\n')

  it('logged in + NO token -> exits EXIT_AUTH with login-required message', async () => {
    tokenState.value = undefined
    await expect(makeAgent().start()).rejects.toThrow('__exit__')
    expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
    expect(errs()).toContain("IST login required — run 'detector-agent login', then restart")
  })

  it('logged in + EXPIRED token -> exits EXIT_AUTH with login-expired message', async () => {
    tokenState.value = makeJwt({ uid: 'test-user', exp: NOW_S - 3600 })
    await expect(makeAgent().start()).rejects.toThrow('__exit__')
    expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
    expect(errs()).toContain('IST login expired')
  })

  it('token uid ≠ credentials uid (stale env token / mixed credentials) -> exits with mismatch message', async () => {
    tokenState.value = makeJwt({ uid: 'someone-else', exp: NOW_S + 3600 })
    await expect(makeAgent().start()).rejects.toThrow('__exit__')
    expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
    expect(errs()).toContain('uid_mismatch')
  })

  it('valid token, matching uid -> starts, no warning', async () => {
    tokenState.value = makeJwt({ uid: 'test-user', exp: NOW_S + 30 * 86400 })
    const agent = makeAgent()
    try {
      await agent.start()
      expect(exitSpy).not.toHaveBeenCalled()
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      agent.stop()
    }
  })

  it('undecodable token -> starts (server is the verify authority)', async () => {
    tokenState.value = 'opaque-not-a-jwt'
    const agent = makeAgent()
    try {
      await agent.start()
      expect(exitSpy).not.toHaveBeenCalled()
    } finally {
      agent.stop()
    }
  })

  it('expiring within 3 days -> starts with a D-3 pre-expiry warning', async () => {
    tokenState.value = makeJwt({ uid: 'test-user', exp: NOW_S + 2 * 86400 })
    const agent = makeAgent()
    try {
      await agent.start()
      expect(exitSpy).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls[0][0])).toContain("IST login expires in ~2 days — run 'detector-agent login'")
    } finally {
      agent.stop()
    }
  })

  it('running idle daemon crossing the expiry boundary is stopped by the auth watch', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] })
    try {
      exitSpy.mockImplementation((() => undefined) as never)
      tokenState.value = makeJwt({ uid: 'test-user', exp: Math.floor(Date.now() / 1000) + 90 })
      const agent = makeAgent()
      await agent.start()
      expect(exitSpy).not.toHaveBeenCalled()
      vi.advanceTimersByTime(AUTH_WATCH_INTERVAL_MS) // +60s: still valid
      expect(exitSpy).not.toHaveBeenCalled()
      vi.advanceTimersByTime(AUTH_WATCH_INTERVAL_MS) // +120s: past exp
      expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
      expect(errs()).toContain('IST login expired')
      agent.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('pre-expiry warning while running is rate-limited (≤ 1 per 6h)', async () => {
    // Drive the auth-watch tick directly with a faked clock (advancing 7h of
    // every daemon timer would be needlessly slow).
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      tokenState.value = makeJwt({ uid: 'test-user', exp: Math.floor(Date.now() / 1000) + 2 * 86400 })
      const agent = makeAgent()
      const tick = () => (agent as unknown as { maybeWarnExpiringSoon(): void }).maybeWarnExpiringSoon()
      await agent.start()
      expect(warnSpy).toHaveBeenCalledTimes(1) // startup
      vi.setSystemTime(Date.now() + 60 * AUTH_WATCH_INTERVAL_MS) // +1h
      tick()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      vi.setSystemTime(Date.now() + 6 * 60 * AUTH_WATCH_INTERVAL_MS) // +6h more
      tick()
      expect(warnSpy).toHaveBeenCalledTimes(2)
      agent.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('start() login gate — hosted-only, fail-closed (REAL login only)', () => {
  /**
   * Build an agent with an explicit --user/USER_ID value (config.userId). The REAL
   * login state is driven by loginState.uid (the SSOT getLoggedInUserId mock).
   */
  function makeAgentWithConfigUser(configUserId: string | undefined): MultiSessionAgent {
    return new MultiSessionAgent({
      serverUrls: ['http://127.0.0.1:65535'],
      statsServerUrl: 'http://127.0.0.1:65534',
      userId: configUserId,
      enableTokenTracking: false
    } as unknown as ConstructorParameters<typeof MultiSessionAgent>[0])
  }

  // (a) raw --user/USER_ID only + NOT logged in + no token -> fail-closed exit.
  // Regression for the Medium QA finding: a uid *string* must NOT satisfy the gate.
  it('raw --user with no real login and no token -> EXITS(EXIT_AUTH) (uid string does not count)', async () => {
    loginState.uid = undefined   // no real login (credentials.uid absent)
    tokenState.value = undefined // no token either
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((): never => {
      throw new Error('__exit__')
    }) as never)
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const agent = makeAgentWithConfigUser('raw-user-id') // <- attacker/dev-supplied string
    await expect(agent.start()).rejects.toThrow('__exit__')
    expect(exitSpy).toHaveBeenCalledWith(EXIT_AUTH)
    const errs = errSpy.mock.calls.map((c) => String(c[0])).join('\n')
    expect(errs).toContain('Login required')
    expect(errs).toContain('detector-agent login')
  })

  // (b) real login (SSOT credentials.uid present) + valid token -> gate passes, no exit.
  it('real login (getLoggedInUserId truthy) + valid token -> passes the gate, does NOT exit', async () => {
    loginState.uid = 'real-user'      // real login present
    tokenState.value = makeJwt({ uid: 'real-user', exp: NOW_S + 3600 })
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((): never => {
      throw new Error('__exit__')
    }) as never)
    vi.spyOn(console, 'log').mockImplementation(() => {})

    const agent = makeAgentWithConfigUser(undefined)
    try {
      await agent.start()
      expect(exitSpy).not.toHaveBeenCalled()
    } finally {
      agent.stop()
    }
  })
})

describe('parseDaemonArgs — hosted-only resolution & flag-removal regression', () => {
  const savedArgv = process.argv
  const savedEnv: Record<string, string | undefined> = {}
  const ENV_KEYS = ['IST_MODE', 'DETECTION_SERVER', 'DETECTION_SERVERS', 'USER_ID', 'STATS_SERVER']

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
    serverState.detectionServers = ['http://localhost:19999']
  })
  afterEach(() => {
    process.argv = savedArgv
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    serverState.detectionServers = ['http://localhost:19999']
  })

  function run(argv: string[]): ReturnType<typeof parseDaemonArgs> {
    process.argv = ['node', 'detector-agent', ...argv]
    return parseDaemonArgs()
  }

  it('default (no flags) -> hosted capture from the SSOT (getDetectionServers)', () => {
    const cfg = run([])
    expect(cfg.serverUrls).toEqual(['http://localhost:19999']) // from mocked getDetectionServers()
  })

  it('routes captures to the REMOTE detection server verbatim (SSOT, no loopback rewrite)', () => {
    serverState.detectionServers = ['https://detect.remote.example.com']
    const cfg = run([])
    expect(cfg.serverUrls).toEqual(['https://detect.remote.example.com'])
  })

  it('--server overrides the hosted default (dev/staging escape hatch)', () => {
    const cfg = run(['--server', 'https://dev-api.example.com'])
    expect(cfg.serverUrls).toEqual(['https://dev-api.example.com'])
  })

  it('config shape has no mode / requireLogin / launchLocalMonitor keys (modes removed)', () => {
    const cfg = run([]) as Record<string, unknown>
    expect('mode' in cfg).toBe(false)
    expect('requireLogin' in cfg).toBe(false)
    expect('launchLocalMonitor' in cfg).toBe(false)
  })

  // ── Regression: --mode / --local / IST_MODE no longer switch behaviour ────────
  it('--mode local is inert — still hosted SSOT capture, no local-monitor rewrite', () => {
    const cfg = run(['--mode', 'local'])
    // 'local' is an unrecognised bare arg now; capture stays on the SSOT default,
    // NOT the old localhost:3100 self-host monitor.
    expect(cfg.serverUrls).toEqual(['http://localhost:19999'])
    expect(cfg.serverUrls).not.toContain('http://localhost:3100')
  })

  it('--local is inert — still hosted SSOT capture', () => {
    const cfg = run(['--local'])
    expect(cfg.serverUrls).toEqual(['http://localhost:19999'])
  })

  it('IST_MODE=local is inert — still hosted SSOT capture', () => {
    process.env.IST_MODE = 'local'
    const cfg = run([])
    expect(cfg.serverUrls).toEqual(['http://localhost:19999'])
    expect(cfg.serverUrls).not.toContain('http://localhost:3100')
  })

  it('--user / USER_ID override removed: config has no userId, --user value is consumed + warned', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.USER_ID = 'stale-user'
    const cfg = run(['--user', 'someone', '--server', 'https://dev-api.example.com']) as Record<string, unknown>
    expect('userId' in cfg).toBe(false)
    expect(cfg.serverUrls).toEqual(['https://dev-api.example.com']) // value after --user not misparsed
    expect(String(warn.mock.calls[0]?.[0])).toContain('--user is no longer supported')
  })

  it('invalid --mode value does NOT exit(2) anymore (flag is gone, no validation)', () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((): never => {
      throw new Error('__exit__')
    }) as never)
    // Should NOT throw — 'bogus' is just an ignored bare arg.
    expect(() => run(['--mode', 'bogus'])).not.toThrow()
    expect(exitSpy).not.toHaveBeenCalled()
  })
})
