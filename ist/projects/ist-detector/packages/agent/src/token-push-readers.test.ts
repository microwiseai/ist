/**
 * Token Push regression (0.11.1): pushSession() resolves the Claude reader from
 * token-stats-core's registry. token-stats-core 2512bd9 dropped the side-effect
 * reader imports, so unless the agent calls registerDefaultTokenReaders() every
 * push failed with "No Claude token reader registered" (Statistics empty since
 * 2026-08-16). These tests drive the same startup function start() uses
 * (startTokenPushScheduler) and then the real 15-min push (pushAllSessionTokens).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

vi.mock('child_process', () => ({ exec: vi.fn() }))
vi.mock('./tmux.js', () => ({ captureWithAnsi: vi.fn() }))
vi.mock('./config.js', () => ({
  getDetectionServer: () => 'http://localhost:19999',
  getDetectionServers: () => ['http://localhost:19999'],
  getStatsServer: () => 'http://localhost:19998',
  getMachineId: () => 'test-machine-id-12345',
  getLoggedInUserId: () => 'test-user',
  getToken: () => 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOiJ0ZXN0LXVzZXIiLCJleHAiOjQxMDI0NDQ4MDB9.sig',
  getSessionProfile: () => undefined,
  getSessionDetect: () => true,
  getClaudeSessionId: () => undefined,
  getSessionManager: () => undefined,
  acquireSingletonLock: () => true,
  releaseSingletonLock: () => {},
}))

import { pushSession } from '@ist/token-stats-core'
import { MultiSessionAgent } from './multi-agent.js'

type Priv = {
  startTokenPushScheduler(): void
  pushAllSessionTokens(): Promise<void>
  sessions: Map<string, Record<string, unknown>>
  tokenPushTimer: NodeJS.Timeout | null
}
const priv = (a: MultiSessionAgent) => a as unknown as Priv

const CLAUDE_SESSION = `token-push-test-${process.pid}-${Date.now()}`
const STATE_FILE = `/tmp/token-push-${CLAUDE_SESSION}.json`
const NO_READER = 'No Claude token reader registered'

let home: string
let prevHome: string | undefined

beforeAll(() => {
  // Claude reader resolves ~/.claude/projects via os.homedir() (honours $HOME).
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-push-home-'))
  prevHome = process.env.HOME
  process.env.HOME = home
  const proj = path.join(home, '.claude', 'projects', '-tmp-proj')
  fs.mkdirSync(proj, { recursive: true })
  fs.writeFileSync(path.join(proj, `${CLAUDE_SESSION}.jsonl`), JSON.stringify({
    type: 'assistant', sessionId: CLAUDE_SESSION, timestamp: new Date().toISOString(), requestId: 'req-1',
    message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 5 } },
  }) + '\n')
})

afterAll(() => {
  process.env.HOME = prevHome
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(STATE_FILE, { force: true })
})

let fetchSpy: ReturnType<typeof vi.fn>
beforeEach(() => {
  fs.rmSync(STATE_FILE, { force: true })
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
  vi.stubGlobal('fetch', fetchSpy)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function makeAgent(): MultiSessionAgent {
  const agent = new MultiSessionAgent({
    serverUrls: ['http://localhost:19999'], statsServerUrl: 'http://localhost:19998', enableTokenTracking: false,
  } as unknown as ConstructorParameters<typeof MultiSessionAgent>[0])
  priv(agent).sessions.set('ist--tp', {
    sessionName: 'ist--tp', displayName: 'tp', cliType: 'claude', registered: true,
    claudeSessionId: CLAUDE_SESSION,
    currentPollInterval: 200, burstUntil: 0, lastSendTime: 0, lastContentChangeTime: 0,
  })
  return agent
}

const errors = () => vi.mocked(console.error).mock.calls.map((c) => c.map(String).join(' '))
const logs = () => vi.mocked(console.log).mock.calls.map((c) => c.map(String).join(' '))

describe('Token Push — Claude token reader registration (0.11.1 regression)', () => {
  // Must run first: proves the registry starts empty in this process, i.e. the
  // test below would have failed on 0.11.0 (no registration at startup).
  it('baseline: without agent startup, pushSession has no Claude reader', async () => {
    const r = await pushSession(CLAUDE_SESSION, { userId: 'test-user' })
    expect(r).toEqual({ success: false, error: NO_READER })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('startup (startTokenPushScheduler) registers readers → a Claude session push reaches POST /api/tokens', async () => {
    const agent = makeAgent()
    try {
      priv(agent).startTokenPushScheduler()
      await priv(agent).pushAllSessionTokens()

      expect(errors().filter((e) => e.includes(NO_READER))).toEqual([])
      expect(errors()).toEqual([])
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toMatch(/\/api\/tokens$/)
      expect(init.method).toBe('POST')
      const body = JSON.parse(String(init.body))
      expect(body).toMatchObject({ machineId: 'test-user', sessionId: CLAUDE_SESSION, tokens: { input: 100, output: 50, cache: 15, total: 165 } })
      expect(logs().some((l) => l.includes('[Token Push] tp: pushed 165 tokens'))).toBe(true)
    } finally {
      agent.stop()
    }
  })

  it('registration is idempotent: a second startup leaves the push working', async () => {
    const agent = makeAgent()
    try {
      for (let i = 0; i < 2; i++) {
        priv(agent).startTokenPushScheduler()
        clearTimeout(priv(agent).tokenPushTimer!)
      }
      const r = await pushSession(CLAUDE_SESSION, { userId: 'test-user' })
      expect(r.success).toBe(true)
      expect(r.error).toBeUndefined()
    } finally {
      agent.stop()
    }
  })
})
