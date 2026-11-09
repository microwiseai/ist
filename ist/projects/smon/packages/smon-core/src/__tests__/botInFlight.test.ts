/**
 * Bot-in-flight (owner 2026-10-10): while the approver call (gate → sbot
 * judgment) for a session is pending, the waiting clocks are PAUSED — no
 * 'Waiting for Ns' safety-net alert, no hard-cap alert, no second approver
 * call. No time limit: elapsed time alone is never a reason to escalate.
 *
 * Live case (smon-2026-10-09T01-58-03-817Z.log, msg-mgr):
 *   13:27:25 handlePermission → request sent to sbot-msg-mgr-approver
 *   13:27:26 a second, concurrent poll called handlePermission again
 *   13:27:30 "Safety net triggered" → ESCALATE "Waiting for 42s: …" to the manager
 *   13:28:37 ApprovalHandler result (the bot's own answer) — 67s after the alert
 * Cause: setInterval → checkAll is not serialized; the awaited approver call
 * did not block the next poll's safety net.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ApprovalHandler, ApprovalResult } from '../monitor.js'

vi.mock('child_process', () => ({ execSync: vi.fn(() => '') }))
vi.mock('@ist/messenger-inbox', () => ({ InboxProcessor: class { start() {} stop() {} } }))
vi.mock('@ist/connection-config', () => ({
  getDetectionServer: vi.fn(() => 'http://localhost:3456'),
  getLoggedInUserId: vi.fn(() => 'test-user'),
}))
let statusCb: ((s: any) => void) | null = null
let pane = ''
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

const BASH_PROMPT = `● Bash(npm run build)
────────────────────────────────────────
 Bash command
   npm run build
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for npm run build commands
   3. No
 Esc to cancel · Tab to amend`

type Answer = Omit<ApprovalResult, 'consecutiveApproves'>

/** An approver whose first call stays pending until `answer()` is called. */
function harness(later: Answer = { action: 'skipped', reason: 'Already escalated (waiting for manual handling)' }) {
  let resolveFirst: ((a: Answer) => void) | null = null
  let calls = 0
  const approvalHandler: ApprovalHandler = {
    async handlePermission(_s, _screen, state) {
      calls++
      const a = calls === 1 ? await new Promise<Answer>((r) => { resolveFirst = r }) : later
      return { consecutiveApproves: state.consecutiveApproves, ...a }
    },
  }
  const monitor = new SessionMonitor(['w'], { notifySession: 'm', interval: 1500, approvalHandler, dryRun: true })
  const notes: Array<{ type: string; msg: string }> = []
  const logs: string[] = []
  const notifier = (monitor as any).notifier
  vi.spyOn(notifier, 'notify').mockImplementation((...a: any[]) => { notes.push({ type: a[1], msg: a[2] }); a[4]?.onOutcome?.({ status: 'delivered', attempts: 1 }) })
  vi.spyOn(notifier, 'log').mockImplementation((m: any) => { logs.push(String(m)) })
  return {
    monitor,
    logs,
    calls: () => calls,
    esc: () => notes.filter((n) => n.type === 'escalation').map((n) => n.msg),
    answer: (a: Answer) => resolveFirst!(a),
  }
}

describe('SessionMonitor — bot judgment in flight pauses the waiting alerts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statusCb = null
    pane = BASH_PROMPT
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('capture-pane')) return pane
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
      return ''
    }) as any)
  })
  afterEach(() => vi.useRealTimers())

  const start = async (h: ReturnType<typeof harness>) => {
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    statusCb!({ primary: 'waiting', tailContent: BASH_PROMPT })
    await vi.advanceTimersByTimeAsync(1_600)
    expect(h.calls()).toBe(1) // the bot is now deciding
  }

  it('judgment lasting 10 minutes → 0 escalations (no Waiting-for-Ns, no hard cap), no second approver call', async () => {
    const h = harness()
    await start(h)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(h.esc()).toEqual([])
    expect(h.calls()).toBe(1)
    expect(h.logs.some((l) => /bot judgment in flight .* waiting timer paused/.test(l))).toBe(true)
    expect(h.logs.some((l) => /hard-cap clock paused/.test(l))).toBe(true)
    h.monitor.stop()
  })

  it('10-09 msg-mgr: bot answers escalate after 72s → only the bot\'s notice reaches the manager', async () => {
    const h = harness()
    await start(h)
    await vi.advanceTimersByTimeAsync(72_000)
    expect(h.esc()).toEqual([]) // before the fix: "Waiting for 42s: …" here
    h.answer({ action: 'escalated', reason: 'bot:escalate', severity: 'manual', notice: { message: 'bash:execute — bot: ambiguous' } })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(h.esc()).toEqual(['bash:execute — bot: ambiguous'])
    h.monitor.stop()
  })

  it('bot approves after 5 minutes → 0 escalations', async () => {
    const h = harness({ action: 'approved', reason: 'ok' })
    await start(h)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    h.answer({ action: 'approved', reason: 'bot:approve' })
    pane = '● Bash(npm run build)\n  ⎿  built in 2.1s\n────\n❯\n────'
    statusCb!({ primary: 'working' })
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(h.esc()).toEqual([])
    h.monitor.stop()
  })

  it('pause, not reset: after a 5-min judgment that leaves the prompt pending, the threshold counts only non-bot time', async () => {
    const h = harness()
    await start(h)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    h.answer({ action: 'skipped', reason: 'Already escalated (waiting for manual handling)' })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.esc()).toEqual([]) // 5 min of bot time did not count toward 40s
    await vi.advanceTimersByTimeAsync(40_000)
    const esc = h.esc()
    expect(esc).toHaveLength(1)
    expect(esc[0]).toMatch(/^Waiting for (\d+)s/)
    expect(Number(/^Waiting for (\d+)s/.exec(esc[0])![1])).toBeLessThan(120)
    h.monitor.stop()
  })
})
