/**
 * scanSessions re-entrancy / duplicate-session regression tests.
 *
 * Incident 2026-09-30: scanSessions() runs on a 1s setInterval with awaits
 * (tmux show-environment, dynamic import) between `sessions.has()` and
 * `sessions.set()`. When one scan took >1s the next tick passed the same has-check
 * and created the SAME session again ("New session: X" ×9), leaking the earlier
 * objects' fs.watch + poll timers (CPU 59%→130% feedback loop).
 *
 * Covers: single-flight + coalescing, idempotent creation even without the guard,
 * a timer-driven slow-scan simulation, stop() during an in-flight scan, and
 * reaping of orphaned (non-live) session objects' poll loops / watchers.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'

vi.mock('child_process', () => ({ exec: vi.fn() }))
vi.mock('./tmux.js', () => ({ captureWithAnsi: vi.fn() }))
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
  getProfileInherits: () => undefined,
  getSessionManager: () => undefined,
  acquireSingletonLock: () => true,
  releaseSingletonLock: () => {},
}))

import { exec } from 'child_process'
import { MultiSessionAgent } from './multi-agent.js'

const mockExec = exec as unknown as ReturnType<typeof vi.fn>

const SESSIONS = ['ist--alpha', 'ist--beta', 'ist--gamma']
let envDelayMs = 0
let listCalls = 0
let listInFlight = 0
let maxListInFlight = 0

function setupMockExec() {
  mockExec.mockImplementation((cmd: string, cb: (err: Error | null, r: { stdout: string; stderr: string }) => void) => {
    if (cmd.includes('list-sessions')) {
      listCalls++
      listInFlight++
      maxListInFlight = Math.max(maxListInFlight, listInFlight)
      setTimeout(() => { listInFlight--; cb(null, { stdout: SESSIONS.join('\n') + '\n', stderr: '' }) }, 5)
    } else if (cmd.includes('IST_CLI_TYPE')) {
      // Slow per-session env lookup → a scan pass takes ~ envDelayMs × sessions
      setTimeout(() => cb(null, { stdout: 'IST_CLI_TYPE=claude\n', stderr: '' }), envDelayMs)
    } else {
      cb(null, { stdout: '', stderr: '' })
    }
  })
}

function newSessionCounts(logSpy: ReturnType<typeof vi.spyOn>): Map<string, number> {
  const counts = new Map<string, number>()
  for (const call of logSpy.mock.calls) {
    const m = /^\[Multi-Agent\] New session: (\S+)/.exec(String(call[0]))
    if (m) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1)
  }
  return counts
}

describe('scanSessions re-entrancy guard', () => {
  let server: Server
  let serverUrl: string
  let agent: any
  let logSpy: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    envDelayMs = 0
    listCalls = 0
    listInFlight = 0
    maxListInFlight = 0
    server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    setupMockExec()
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    agent = new MultiSessionAgent({
      serverUrls: [serverUrl],
      localPort: 0,
      statsServerUrl: '',
      userId: 'test-user',
      enableTokenTracking: false,
      pollInterval: undefined,
    })
  })

  afterEach(async () => {
    agent?.stop()
    await new Promise<void>((r) => server.close(() => r()))
    vi.restoreAllMocks()
  })

  it('overlapping calls never create a session twice and coalesce into ONE follow-up pass', async () => {
    envDelayMs = 60 // ~180ms per pass
    const calls = Array.from({ length: 10 }, () => agent.scanSessions())
    // All overlapping callers share the same in-flight promise
    expect(new Set(calls).size).toBe(1)
    await Promise.all(calls)

    const counts = newSessionCounts(logSpy)
    expect([...counts.keys()].sort()).toEqual(['alpha', 'beta', 'gamma'])
    for (const n of counts.values()) expect(n).toBe(1)
    expect(agent.sessions.size).toBe(3)
    // 1 initial pass + exactly 1 coalesced rerun (not 10 concurrent scans)
    expect(listCalls).toBe(2)
    expect(maxListInFlight).toBe(1)
    expect(agent.scanInFlight).toBeNull()
  })

  it('a call after the in-flight scan settled starts a fresh pass', async () => {
    await agent.scanSessions()
    const before = listCalls
    await agent.scanSessions()
    expect(listCalls).toBe(before + 1)
    for (const n of newSessionCounts(logSpy).values()) expect(n).toBe(1)
  })

  it('creation is idempotent even if two raw passes overlap (defense in depth)', async () => {
    envDelayMs = 40
    // Bypass the single-flight guard on purpose: the pre-commit re-check must still
    // prevent duplicate objects / leaked timers.
    await Promise.all([agent.scanSessionsOnce(), agent.scanSessionsOnce(), agent.scanSessionsOnce()])
    const counts = newSessionCounts(logSpy)
    expect(counts.size).toBe(3)
    for (const n of counts.values()) expect(n).toBe(1)
    expect(agent.sessions.size).toBe(3)
  })

  it('timer-driven simulation: slow scan (>tick) + fast tick → 0 duplicates, never overlapping', async () => {
    envDelayMs = 50 // pass ≈150ms, tick 40ms (same ratio as 1s tick vs >1s scan in prod)
    const timer = setInterval(() => { agent.scanSessions() }, 40)
    await new Promise((r) => setTimeout(r, 700))
    clearInterval(timer)
    await agent.scanInFlight

    const counts = newSessionCounts(logSpy)
    expect(counts.size).toBe(3)
    for (const n of counts.values()) expect(n).toBe(1)
    expect(maxListInFlight).toBe(1)
    // Each live session owns at most one poll timer / watcher
    for (const s of agent.sessions.values()) expect(s.fileWatcher).toBeUndefined()
  })

  it('stop() during an in-flight scan adds no sessions afterwards', async () => {
    envDelayMs = 80
    const p = agent.scanSessions()
    await new Promise((r) => setTimeout(r, 20)) // inside the first env lookup
    agent.stop()
    await p
    expect(agent.sessions.size).toBe(0)
    expect(newSessionCounts(logSpy).size).toBe(0)
  })

  it('an orphaned (non-live) session object stops polling and releases its resources', async () => {
    await agent.scanSessions()
    const live = agent.sessions.get('ist--alpha')
    // Simulate a legacy duplicate: an orphan object for the same name that is NOT the map entry
    const orphan = { ...live, pollTimeout: undefined, fileWatcher: undefined, currentPollInterval: 10 }
    const closed = vi.fn()
    orphan.fileWatcher = { close: closed } as any
    const pollSpy = vi.spyOn(agent, 'pollSession').mockResolvedValue(undefined)

    agent.scheduleSessionPoll('ist--alpha', orphan)
    await new Promise((r) => setTimeout(r, 60))

    expect(pollSpy).not.toHaveBeenCalledWith('ist--alpha', orphan)
    expect(orphan.pollTimeout).toBeUndefined()
    expect(closed).toHaveBeenCalledTimes(1)
    expect(orphan.fileWatcher).toBeUndefined()
    // live entry untouched
    expect(agent.sessions.get('ist--alpha')).toBe(live)
  })

  it('an orphan file-watch event closes the orphan watcher instead of capturing', async () => {
    await agent.scanSessions()
    agent.running = true
    const live = agent.sessions.get('ist--beta')
    const closed = vi.fn()
    const orphan = { ...live, fileWatcher: { close: closed } as any, fileWatchDebounce: undefined, pollTimeout: undefined }
    const sendSpy = vi.spyOn(agent, 'httpSendCapture')

    await agent.onFileChange('ist--beta', orphan)

    expect(closed).toHaveBeenCalledTimes(1)
    expect(sendSpy).not.toHaveBeenCalled()
    expect(agent.sessions.get('ist--beta')).toBe(live)
  })
})
