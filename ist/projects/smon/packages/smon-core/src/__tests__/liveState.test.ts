/**
 * Live per-session state file (contract v1) + long-judgment INFO notice.
 * Reference cases (edu-mgr, 2026-10-10): B) sbot judgment in flight,
 * C) escalated and waiting for the manager — both must be distinguishable
 * from a plain pending prompt.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ApprovalHandler, ApprovalResult } from '../monitor.js'

vi.mock('child_process', () => ({ execSync: vi.fn(() => '') }))
vi.mock('@ist/messenger-inbox', () => ({ InboxProcessor: class { start() {} stop() {} } }))
vi.mock('@ist/connection-config', () => ({
  getDetectionServer: vi.fn(() => 'http://localhost:3456'),
  getLoggedInUserId: vi.fn(() => 'test-user'),
}))
let statusCb: ((s: any) => void) | null = null
vi.mock('@ist/detector-client', () => ({
  DetectionClient: class {
    isConnected = true
    onStatus(_n: string, cb: (s: any) => void) { statusCb = cb; return () => {} }
    onConnect(cb: () => void) { setTimeout(cb, 0) }
    onDisconnect() {}
    onError() {}
    getStatus() { return undefined }
    async connect() {}
    disconnect() {}
  },
}))

import { SessionMonitor } from '../monitor.js'
import { execSync } from 'child_process'
import { pruneDeadLiveStates, writeLiveState, liveStatePath, type LiveStateFile, type LiveSessionState } from '../liveState.js'

const TARGET = 'npm run build -- --filter=@ist/smon-core && ' + 'x'.repeat(300) // long: must not be cut
const PROMPT = `● Bash(${TARGET})
────────────────────────────────────────
 Bash command
   ${TARGET}
 Do you want to proceed?
 ❯ 1. Yes
   2. No
 Esc to cancel · Tab to amend`

type Answer = Omit<ApprovalResult, 'consecutiveApproves'>
let pane = ''
let dir = ''

function harness(opts: { first?: 'pending' | Answer; later?: Answer; longJudgmentNoticeMs?: number; judgmentTimeoutMs?: number } = {}) {
  let resolveFirst: ((a: Answer) => void) | null = null
  let calls = 0
  const later: Answer = opts.later ?? { action: 'skipped', reason: 'Already escalated (waiting for manual handling)' }
  const approvalHandler: ApprovalHandler = {
    async handlePermission(_s, _screen, state) {
      calls++
      const first = opts.first ?? 'pending'
      const a = calls > 1 ? later : first === 'pending' ? await new Promise<Answer>((r) => { resolveFirst = r }) : first
      return { consecutiveApproves: state.consecutiveApproves, ...a }
    },
    describeTarget: () => TARGET,
  }
  const monitor = new SessionMonitor(['w'], {
    notifySession: 'm', interval: 1500, approvalHandler, dryRun: true, liveStateDir: dir,
    ...(opts.longJudgmentNoticeMs !== undefined ? { longJudgmentNoticeMs: opts.longJudgmentNoticeMs } : {}),
    ...(opts.judgmentTimeoutMs !== undefined ? { judgmentTimeoutMs: opts.judgmentTimeoutMs } : {}),
  })
  const notes: Array<{ type: string; msg: string }> = []
  const notifier = (monitor as any).notifier
  vi.spyOn(notifier, 'notify').mockImplementation((...a: any[]) => {
    notes.push({ type: a[1], msg: a[2] })
    a[4]?.onOutcome?.({ status: 'delivered', attempts: 1 })
    return a[1] === 'escalation' ? '/home/u/.ist/smon/escalations/w-20261010-091900-000.txt' : null
  })
  vi.spyOn(notifier, 'log').mockImplementation(() => {})
  return {
    monitor,
    calls: () => calls,
    of: (type: string) => notes.filter((n) => n.type === type).map((n) => n.msg),
    answer: (a: Answer) => resolveFirst!(a),
    live: (): LiveStateFile => JSON.parse(readFileSync(liveStatePath(dir), 'utf-8')),
    w: (): LiveSessionState => (JSON.parse(readFileSync(liveStatePath(dir), 'utf-8')) as LiveStateFile).sessions.find((s) => s.session === 'w')!,
  }
}

const waitingAt = async (h: ReturnType<typeof harness>) => {
  await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
  statusCb!({ primary: 'waiting', tailContent: PROMPT })
  await vi.advanceTimersByTimeAsync(1_600)
}

describe('live state file + long-judgment notice', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statusCb = null
    pane = PROMPT
    dir = mkdtempSync(join(tmpdir(), 'smon-live-'))
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('capture-pane')) return pane
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
      return ''
    }) as any)
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  it('bot judgment in flight → waiting:judging with since / elapsed / full target; file 0600, dir 0700', async () => {
    const h = harness()
    await waitingAt(h)
    await vi.advanceTimersByTimeAsync(30_000)
    const f = h.live()
    expect(f.schemaVersion).toBe(1)
    expect(f.pid).toBe(process.pid)
    const w = h.w()
    expect(w.state).toBe('waiting')
    expect(w.waitingStatus).toBe('judging')
    expect(w.botJudging).toBe(true)
    expect(typeof w.approvalInFlightSince).toBe('number')
    // elapsed is as of lastUpdated (heartbeat ≤ 10s); readers recompute from approvalInFlightSince
    expect(w.approvalElapsedMs).toBe(w.lastUpdated - w.approvalInFlightSince!)
    expect(w.approvalElapsedMs).toBeGreaterThanOrEqual(15_000)
    expect(w.judgmentTarget).toBe(TARGET)
    expect(w.escalation).toBeNull()
    expect(typeof w.waitingSince).toBe('number')
    expect(w.lastUpdated).toBe(f.lastUpdated)
    expect(statSync(liveStatePath(dir)).mode & 0o777).toBe(0o600)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(readdirSync(dir)).toEqual([`${process.pid}.json`]) // atomic: no tmp left
    h.monitor.stop()
  })

  it('pure waiting (approver handled nothing yet) → waiting:pending, no in-flight', async () => {
    const h = harness({ first: { action: 'skipped', reason: 'approve-failed' } })
    await waitingAt(h)
    await vi.advanceTimersByTimeAsync(10_000)
    const w = h.w()
    expect(w.waitingStatus).toBe('pending')
    expect(w.botJudging).toBe(false)
    expect(w.approvalInFlightSince).toBeNull()
    expect(w.approvalElapsedMs).toBeNull()
    expect(w.judgmentTarget).toBeNull()
    h.monitor.stop()
  })

  it('edu-mgr C: escalated, awaiting a human → waiting:escalated with when / reason / file / delivery', async () => {
    const h = harness({ first: { action: 'escalated', reason: 'approver session gone', severity: 'manual', notice: { message: 'bash:execute — approver session gone\ntarget: x' } } })
    await waitingAt(h)
    await vi.advanceTimersByTimeAsync(10_000)
    const w = h.w()
    expect(w.waitingStatus).toBe('escalated')
    expect(w.botJudging).toBe(false)
    expect(w.escalation).toMatchObject({
      reason: 'bash:execute — approver session gone',
      file: '/home/u/.ist/smon/escalations/w-20261010-091900-000.txt',
      delivery: 'delivered',
    })
    expect(typeof w.escalation!.at).toBe('number')
    // edu-mgr C: the approver is re-called on the SAME escalated prompt → still 'escalated'
    const info = (h.monitor as any).sessions.get('w')
    info.approvalInFlightSince = Date.now()
    info.approvalInFlightIdentity = info.lastEscalation.identity
    ;(h.monitor as any).updateLiveState(true)
    expect(h.w()).toMatchObject({ waitingStatus: 'escalated', botJudging: true })
    // … a judgment of a DIFFERENT prompt reads as 'judging'
    info.approvalInFlightIdentity = 'other-prompt'
    ;(h.monitor as any).updateLiveState(true)
    expect(h.w().waitingStatus).toBe('judging')
    info.approvalInFlightSince = null
    info.approvalInFlightIdentity = null
    // the prompt is answered → back to working, escalation cleared
    pane = '● done\n────\n❯\n────'
    statusCb!({ primary: 'active' })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(h.w()).toMatchObject({ state: 'working', waitingStatus: null, escalation: null, waitingSince: null })
    h.monitor.stop()
  })

  it('judgment past 5 min → exactly ONE info notice (full target, one line), no escalation, no re-call', async () => {
    const h = harness()
    await waitingAt(h)
    await vi.advanceTimersByTimeAsync(4 * 60_000 + 50_000)
    expect(h.of('info')).toEqual([])
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.of('info')).toEqual([`sbot judging for 5m+ — target=${JSON.stringify(TARGET)}`])
    expect(h.w().longJudgmentNotified).toBe(true)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(h.of('info')).toHaveLength(1)
    expect(h.of('escalation')).toEqual([])
    expect(h.calls()).toBe(1)
    expect(h.w().waitingStatus).toBe('judging')
    h.monitor.stop()
  })

  it('threshold is configurable (longJudgmentNoticeMs); 0 = off', async () => {
    const h = harness({ longJudgmentNoticeMs: 60_000 })
    await waitingAt(h)
    await vi.advanceTimersByTimeAsync(65_000)
    expect(h.of('info')).toEqual([`sbot judging for 1m+ — target=${JSON.stringify(TARGET)}`])
    h.monitor.stop()
    const off = harness({ longJudgmentNoticeMs: 0 })
    await waitingAt(off)
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(off.of('info')).toEqual([])
    off.monitor.stop()
  })

  it('judgmentTimeoutMs (owner 2026-10-24): bot judging past the limit → ONE escalation per prompt, judgment not cut, live → escalated', async () => {
    const h = harness({ judgmentTimeoutMs: 120_000 })
    await waitingAt(h)
    await vi.advanceTimersByTimeAsync(110_000)
    expect(h.of('escalation')).toEqual([])
    expect(h.w().waitingStatus).toBe('judging')
    await vi.advanceTimersByTimeAsync(15_000)
    const esc = h.of('escalation')
    expect(esc).toHaveLength(1)
    expect(esc[0].split('\n')[0]).toMatch(/^sbot 과잉고민 \(over-judging\): judging for \d+s > 2m judgmentTimeoutMs/)
    expect(esc[0]).toContain(`target: ${TARGET}`)
    const w = h.w()
    expect(w.waitingStatus).toBe('escalated')
    expect(w.botJudging).toBe(true) // the bot judgment keeps running
    expect(w.escalation).toMatchObject({ delivery: 'delivered' })
    // once per prompt: no repeat while the same judgment keeps running
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(h.of('escalation')).toHaveLength(1)
    expect(h.calls()).toBe(1)
    // the bot finally escalates the same prompt → once-per-prompt mark suppresses a duplicate
    h.answer({ action: 'escalated', reason: 'risky', severity: 'manual', notice: { message: 'bash:execute — risky' } })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.of('escalation')).toHaveLength(1)
    h.monitor.stop()
  })

  it('judgmentTimeoutMs: 0 / unset = off (core default) — only the long-judgment notice applies', async () => {
    for (const opt of [{ judgmentTimeoutMs: 0 }, {}]) {
      const h = harness(opt)
      await waitingAt(h)
      await vi.advanceTimersByTimeAsync(20 * 60_000)
      expect(h.of('escalation')).toEqual([])
      expect(h.w().waitingStatus).toBe('judging')
      h.monitor.stop()
    }
  })

  it('judgmentTimeoutMs never fires on human waiting time (escalated prompt, no bot in flight)', async () => {
    const h = harness({ judgmentTimeoutMs: 60_000, first: { action: 'escalated', reason: 'needs human', severity: 'manual', notice: { message: 'bash:execute — needs human' } } })
    await waitingAt(h)
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(h.of('escalation').filter((m) => m.includes('과잉고민'))).toEqual([])
    h.monitor.stop()
  })

  it('judgment ends → in-flight fields cleared; stop → file removed', async () => {
    const h = harness()
    await waitingAt(h)
    await vi.advanceTimersByTimeAsync(6 * 60_000)
    expect(h.w().botJudging).toBe(true)
    h.answer({ action: 'escalated', reason: 'bot:escalate', severity: 'manual', notice: { message: 'bash:execute — bot: ambiguous' } })
    await vi.advanceTimersByTimeAsync(3_000)
    const w = h.w()
    expect(w).toMatchObject({ botJudging: false, approvalInFlightSince: null, approvalElapsedMs: null, judgmentTarget: null, longJudgmentNotified: false })
    expect(w.waitingStatus).toBe('escalated')
    h.monitor.stop()
    expect(existsSync(liveStatePath(dir))).toBe(false)
  })

  it('0.4.3 self-watch: two monitors in one process → one file with both session sets (role per session); one stops → only its sessions go', async () => {
    const workers = new SessionMonitor(['w1', 'w2'], { notifySession: 'mgr', interval: 1500, dryRun: true, liveStateDir: dir })
    const self = new SessionMonitor(['mgr'], { notifySession: 'general-mgr', interval: 1500, dryRun: true, liveStateDir: dir, liveRole: 'self-watch' })
    for (const m of [workers, self]) { vi.spyOn((m as any).notifier, 'log').mockImplementation(() => {}); vi.spyOn((m as any).notifier, 'notify').mockImplementation(() => null) }
    await workers.start(); await self.start()
    await vi.advanceTimersByTimeAsync(15_000) // several polls + heartbeats from both
    const read = (): LiveStateFile => JSON.parse(readFileSync(liveStatePath(dir), 'utf-8'))
    const roles = () => read().sessions.map((s) => `${s.session}:${s.role}`).sort()
    expect(readdirSync(dir)).toEqual([`${process.pid}.json`])
    expect(roles()).toEqual(['mgr:self-watch', 'w1:primary', 'w2:primary'])
    self.stop()
    expect(roles()).toEqual(['w1:primary', 'w2:primary'])
    await vi.advanceTimersByTimeAsync(15_000)
    expect(roles()).toEqual(['w1:primary', 'w2:primary'])
    workers.stop()
    expect(existsSync(liveStatePath(dir))).toBe(false)
  })

  it('0.4.3: the first monitor stopping keeps the second monitor\'s sessions', async () => {
    const a = new SessionMonitor(['a'], { notifySession: 'm', interval: 1500, dryRun: true, liveStateDir: dir })
    const b = new SessionMonitor(['b'], { notifySession: 'm', interval: 1500, dryRun: true, liveStateDir: dir, liveRole: 'approve' })
    for (const m of [a, b]) { vi.spyOn((m as any).notifier, 'log').mockImplementation(() => {}); vi.spyOn((m as any).notifier, 'notify').mockImplementation(() => null) }
    await a.start(); await b.start(); await vi.advanceTimersByTimeAsync(3_000)
    a.stop()
    const f: LiveStateFile = JSON.parse(readFileSync(liveStatePath(dir), 'utf-8'))
    expect(f.sessions.map((s) => `${s.session}:${s.role}`)).toEqual(['b:approve'])
    b.stop()
    expect(existsSync(liveStatePath(dir))).toBe(false)
  })

  it('liveStateDir: null → no file written', async () => {
    const h = harness()
    ;(h.monitor as any).liveStateDir = null
    await waitingAt(h)
    expect(readdirSync(dir)).toEqual([])
    h.monitor.stop()
  })
})

describe('liveState helpers', () => {
  it('pruneDeadLiveStates removes dead pids (and stale tmp files), keeps live ones and foreign files', () => {
    const d = mkdtempSync(join(tmpdir(), 'smon-live-prune-'))
    try {
      for (const n of ['111.json', '222.json', '111.json.tmp.111', 'notes.txt']) writeFileSync(join(d, n), '{}')
      expect(pruneDeadLiveStates(d, (pid) => pid === 222)).toBe(2)
      expect(readdirSync(d).sort()).toEqual(['222.json', 'notes.txt'])
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('writeLiveState returns false (never throws) when the dir cannot be created', () => {
    const d = mkdtempSync(join(tmpdir(), 'smon-live-bad-'))
    try {
      writeFileSync(join(d, 'file'), 'x')
      expect(writeLiveState(join(d, 'file', 'sub'), { schemaVersion: 1, pid: 1, startedAt: 0, lastUpdated: 0, sessions: [] })).toBe(false)
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })
})
