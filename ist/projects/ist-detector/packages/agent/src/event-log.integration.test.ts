/**
 * Event-log wiring in MultiSessionAgent: daemon_start → snapshot (first scan) →
 * status → session_new → session_ended(reason) → daemon_stop, emitted at the same
 * points as the text log — and the text log lines themselves are UNCHANGED
 * (ist-stats 0.6.0 collector parses them).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

let tmuxSessions = ['ist--alpha']
const VALID_TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1aWQiOiJ0ZXN0LXVzZXIiLCJleHAiOjQxMDI0NDQ4MDB9.sig' // {uid:'test-user', exp:2100}
let token = VALID_TOKEN

vi.mock('child_process', () => ({ exec: vi.fn() }))
vi.mock('./tmux.js', () => ({ captureWithAnsi: vi.fn(async () => '') }))
vi.mock('./config.js', () => ({
  getDetectionServer: () => 'http://127.0.0.1:1',
  getDetectionServers: () => ['http://127.0.0.1:1'],
  getStatsServer: () => '',
  getMachineId: () => 'test-machine-id',
  getLoggedInUserId: () => 'test-user',
  getToken: () => token,
  getDashboardUrl: () => 'http://dash',
  getSessionProfile: (n: string) => (n === 'alpha' ? 'tda-worker' : undefined),
  getSessionDetect: () => true,
  getClaudeSessionId: () => undefined,
  getSessionManager: () => undefined,
  acquireSingletonLock: () => true,
  releaseSingletonLock: () => {},
}))

import { exec } from 'child_process'
import { MultiSessionAgent } from './multi-agent.js'
import { EventLog } from '@ist/detector-events'

const mockExec = exec as unknown as ReturnType<typeof vi.fn>

let dir: string
let logs: string[]

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evlog-int-'))
  tmuxSessions = ['ist--alpha']
  token = VALID_TOKEN
  logs = []
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')) })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
  mockExec.mockImplementation((cmd: string, cb: (e: Error | null, r: { stdout: string; stderr: string }) => void) => {
    if (cmd.includes('list-sessions')) cb(null, { stdout: tmuxSessions.join('\n') + '\n', stderr: '' })
    else if (cmd.includes('IST_CLI_TYPE')) cb(null, { stdout: 'IST_CLI_TYPE=claude\n', stderr: '' })
    else if (cmd.includes('pane_pid')) cb(null, { stdout: cmd.includes('alpha') ? '4242\n' : '5353\n', stderr: '' })
    else cb(null, { stdout: '', stderr: '' })
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

function events(): any[] {
  return fs.readdirSync(dir).sort().flatMap(f =>
    fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)))
}

describe('MultiSessionAgent event log wiring', () => {
  it('emits the lifecycle sequence alongside unchanged text log lines', async () => {
    const eventLog = new EventLog({ dir, runId: 'RUN' })
    const agent = new MultiSessionAgent(
      { serverUrls: ['http://127.0.0.1:1'], statsServerUrl: '', enableTokenTracking: false, pollInterval: 100000 } as any,
      { eventLog },
    )
    await agent.start()
    await vi.waitFor(() => expect(events().some(e => e.event === 'snapshot')).toBe(true), { timeout: 3000, interval: 10 })

    const a = agent as any
    a.handleStatusUpdate('alpha', 'idle')
    a.handleStatusUpdate('alpha', 'stuck')

    tmuxSessions = ['ist--alpha', 'ist--beta']
    await a.scanSessions()
    tmuxSessions = ['ist--beta']
    await a.scanSessions()
    a.unmonitoredSessions = new Set(['beta'])
    await a.scanSessions()

    agent.stop()
    agent.stop() // idempotent: one daemon_stop

    const ev = events()
    expect(ev.map(e => [e.event, e.session])).toEqual([
      ['daemon_start', ''],
      ['snapshot', 'alpha'],
      ['status', 'alpha'],
      ['status', 'alpha'],
      ['session_new', 'beta'],
      ['session_ended', 'alpha'],
      ['session_ended', 'beta'],
      ['daemon_stop', ''],
    ])
    expect(ev.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(new Set(ev.map(e => e.run))).toEqual(new Set(['RUN']))
    for (const e of ev) {
      expect(e.v).toBe(1)
      expect(e.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    }
    expect(ev[0].pid).toBe(process.pid)
    expect(ev[1]).toMatchObject({ cliType: 'claude', profile: 'tda-worker', pid: 4242 })
    expect(ev[2]).not.toHaveProperty('from')
    expect(ev[2].to).toBe('idle')
    expect(ev[3]).toMatchObject({ from: 'idle', to: 'stuck' }) // raw, not folded
    expect(ev[4]).toMatchObject({ cliType: 'claude', pid: 5353 })
    expect(ev[5]).toMatchObject({ from: 'stuck', reason: 'tmux_gone' })
    expect(ev[6]).toMatchObject({ reason: 'unmonitored' })

    // Text log formats are unchanged (ist-stats 0.6.0 collector contract).
    expect(logs).toContain('[Multi-Agent] alpha: status undefined -> idle')
    expect(logs).toContain('[Multi-Agent] alpha: status idle -> stuck')
    expect(logs).toContain('[Multi-Agent] New session: alpha (claude)')
    expect(logs).toContain('[Multi-Agent] New session: beta (claude)')
    expect(logs).toContain('[Multi-Agent] Session ended: alpha')
    expect(logs).toContain('[Multi-Agent] Session beta monitored=off — unregistering')
    expect(logs).toContain('[Multi-Agent] Stopped')
  })

  it('auth-gate stop before daemon_start writes nothing (no lone daemon_stop, no dir/file)', async () => {
    const payload = Buffer.from(JSON.stringify({ uid: 'test-user', exp: 1_000_000_000 })).toString('base64url')
    token = `eyJhbGciOiJIUzI1NiJ9.${payload}.sig` // expired (2001)
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const eventsDir = path.join(dir, 'events')
    const eventLog = new EventLog({ dir: eventsDir, runId: 'RUN' })
    const agent = new MultiSessionAgent(
      { serverUrls: ['http://127.0.0.1:1'], statsServerUrl: '', enableTokenTracking: false, pollInterval: 100000 } as any,
      { eventLog },
    )
    await agent.start()
    expect(exitSpy).toHaveBeenCalled()
    agent.stop() // e.g. a later SIGTERM — still nothing
    expect(fs.existsSync(eventsDir)).toBe(false)
  })

  it('heartbeat: periodic {n} with shared contiguous seq, timer unref\'d and cleared on stop', async () => {
    const eventLog = new EventLog({ dir, runId: 'RUN' })
    const agent = new MultiSessionAgent(
      { serverUrls: ['http://127.0.0.1:1'], statsServerUrl: '', enableTokenTracking: false, pollInterval: 100000 } as any,
      { eventLog, heartbeatSec: 0.05 },
    )
    await agent.start()
    const a = agent as any
    expect(a.heartbeatTimer).not.toBeNull()
    expect(a.heartbeatTimer.hasRef()).toBe(false)
    await vi.waitFor(() => expect(events().filter(e => e.event === 'heartbeat' && e.n === 1).length).toBeGreaterThanOrEqual(2), { timeout: 3000, interval: 10 })
    agent.stop()
    expect(a.heartbeatTimer).toBeNull()
    const countAtStop = events().length
    await new Promise(r => setTimeout(r, 150))
    const ev = events()
    expect(ev.length).toBe(countAtStop) // no heartbeat after daemon_stop
    expect(ev[ev.length - 1].event).toBe('daemon_stop')
    expect(ev.map(e => e.seq)).toEqual(ev.map((_, i) => i + 1)) // contiguous, no gaps
    for (const hb of ev.filter(e => e.event === 'heartbeat')) {
      expect(hb).toMatchObject({ v: 1, run: 'RUN', session: '' })
      expect(typeof hb.n).toBe('number')
    }
    // n reflects watched-session count (alpha only, after the first scan)
    expect(ev.filter(e => e.event === 'heartbeat').some(e => e.n === 1)).toBe(true)
  })

  it('heartbeat disabled (0 / negative / env) → no timer, no heartbeat events', async () => {
    for (const heartbeatSec of [0, -1]) {
      const eventLog = new EventLog({ dir, runId: `RUN${heartbeatSec}` })
      const agent = new MultiSessionAgent(
        { serverUrls: ['http://127.0.0.1:1'], statsServerUrl: '', enableTokenTracking: false, pollInterval: 100000 } as any,
        { eventLog, heartbeatSec },
      )
      await agent.start()
      expect((agent as any).heartbeatTimer).toBeNull()
      agent.stop()
    }
    const prev = process.env.IST_DETECTOR_HEARTBEAT_SEC
    process.env.IST_DETECTOR_HEARTBEAT_SEC = '0'
    try {
      const agent = new MultiSessionAgent(
        { serverUrls: ['http://127.0.0.1:1'], statsServerUrl: '', enableTokenTracking: false, pollInterval: 100000 } as any,
        { eventLog: new EventLog({ dir, runId: 'ENV' }) },
      )
      await agent.start()
      expect((agent as any).heartbeatTimer).toBeNull()
      agent.stop()
    } finally {
      if (prev === undefined) delete process.env.IST_DETECTOR_HEARTBEAT_SEC
      else process.env.IST_DETECTOR_HEARTBEAT_SEC = prev
    }
    expect(events().some(e => e.event === 'heartbeat')).toBe(false)
  })

  it('heartbeat default interval is 60s (invalid env → default)', async () => {
    const prev = process.env.IST_DETECTOR_HEARTBEAT_SEC
    process.env.IST_DETECTOR_HEARTBEAT_SEC = 'garbage'
    try {
      const agent = new MultiSessionAgent(
        { serverUrls: ['http://127.0.0.1:1'], statsServerUrl: '', enableTokenTracking: false, pollInterval: 100000 } as any,
        { eventLog: new EventLog({ dir, runId: 'DEF' }) },
      )
      await agent.start()
      expect((agent as any).heartbeatTimer._idleTimeout).toBe(60_000)
      agent.stop()
    } finally {
      if (prev === undefined) delete process.env.IST_DETECTOR_HEARTBEAT_SEC
      else process.env.IST_DETECTOR_HEARTBEAT_SEC = prev
    }
  })
})
