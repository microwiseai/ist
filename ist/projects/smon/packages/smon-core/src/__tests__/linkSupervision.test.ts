/**
 * 1003 detection-server link bug (smon-2026-10-03T02-35-05-795Z.log 61217–61252):
 * 13:28:22 'Disconnected from detection-server' and no reconnect for 5h+ —
 * detector-client 0.7.0 stops after maxReconnectAttempts (10 × 3s) and only
 * emits an error. Before that, 12:18–13:28, smon-mgr-cli's server status was
 * frozen at 'idle' (push stopped) and smon did not notice.
 *
 * (a) supervisor reconnects with backoff after the client gives up; the
 *     onConnect handler re-subscribes.
 * (b) link down → sessions judged from direct tmux captures; connected but a
 *     live prompt on screen while the server says idle/working ≥ 10s → stale.
 * (c) manager told once when the link is down ≥ 60s, once on recovery.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ApprovalHandler, ApprovalResult } from '../monitor.js'

vi.mock('child_process', () => ({ execSync: vi.fn(() => '') }))
vi.mock('@ist/messenger-inbox', () => ({ InboxProcessor: class { start() {} stop() {} } }))
vi.mock('@ist/connection-config', () => ({
  getDetectionServer: vi.fn(() => 'http://localhost:3456'),
  getLoggedInUserId: vi.fn(() => 'test-user'),
}))

let client: any = null
let willConnect = true
let subscribeCount = 0
vi.mock('@ist/detector-client', () => ({
  DetectionClient: class {
    isConnected = false
    connectCalls = 0
    connectHandlers: Array<() => void> = []
    disconnectHandlers: Array<() => void> = []
    statusCb: ((s: any) => void) | null = null
    constructor() { client = this } // eslint-disable-line @typescript-eslint/no-this-alias
    onStatus(_n: string, cb: (s: any) => void) { this.statusCb = cb; subscribeCount++; return () => {} }
    onConnect(cb: () => void) { this.connectHandlers.push(cb) }
    onDisconnect(cb: () => void) { this.disconnectHandlers.push(cb) }
    onError() {}
    getStatus() { return undefined }
    async connect() {
      this.connectCalls++
      if (!willConnect) throw new Error('ECONNREFUSED')
      this.isConnected = true
      for (const h of this.connectHandlers) h()
    }
    disconnect() {}
  },
}))

import { SessionMonitor, screenPrimary, LINK_DOWN_ALERT_MS } from '../monitor.js'
import { execSync } from 'child_process'

const BASH_PROMPT = `● Bash(npm run build)
────────────────────────────────────────
 Bash command
   npm run build
 Do you want to proceed?
 ❯ 1. Yes
   2. No
 Esc to cancel · Tab to amend`
const IDLE_BOX = `● Done.
────────────────────────────────────────
❯
────────────────────────────────────────
  ? for shortcuts`
const QUESTION_IN_BOX = `● Which one?
  1. Option A
  2. Option B
────────────────────────────────────────
❯
────────────────────────────────────────
  ? for shortcuts`

let pane = ''
let tree = 'bash(4242)---claude(4243)'

type Handler = () => Omit<ApprovalResult, 'consecutiveApproves'>
function harness(handler: Handler = () => ({ action: 'approved', reason: 'tierD:safe' })) {
  const calls: string[] = []
  const approvalHandler: ApprovalHandler = {
    async handlePermission(_s, screen, st) { calls.push(screen); return { consecutiveApproves: st.consecutiveApproves, ...handler() } },
  }
  const monitor = new SessionMonitor(['w'], { notifySession: 'm', interval: 1500, approvalHandler, dryRun: true })
  const notes: Array<{ session: string; type: string; msg: string }> = []
  const logs: string[] = []
  vi.spyOn((monitor as any).notifier, 'notify').mockImplementation((...a: any[]) => { notes.push({ session: a[0], type: a[1], msg: a[2] }) })
  vi.spyOn((monitor as any).notifier, 'log').mockImplementation((m: any) => { logs.push(String(m)) })
  return { monitor, calls, notes, logs }
}
const drop = () => {
  willConnect = false
  client.isConnected = false
  for (const h of client.disconnectHandlers) h()
}
const linkNotes = (h: ReturnType<typeof harness>) => h.notes.filter((n) => n.session === 'smon')

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  client = null
  willConnect = true
  subscribeCount = 0
  pane = IDLE_BOX
  tree = 'bash(4242)---claude(4243)'
  vi.mocked(execSync).mockImplementation(((cmd: string) => {
    if (cmd.includes('has-session')) return ''
    if (cmd.includes('capture-pane')) return pane
    if (cmd.includes('#{pane_pid}')) return '4242'
    if (cmd.startsWith('pstree')) return tree
    return ''
  }) as any)
})
afterEach(() => vi.useRealTimers())

describe('screenPrimary — pure', () => {
  it('dialog → waiting; input box → idle; text question answered in the box → idle (not a stale prompt)', () => {
    expect(screenPrimary(BASH_PROMPT)).toBe('waiting')
    expect(screenPrimary(IDLE_BOX)).toBe('idle')
    expect(screenPrimary(QUESTION_IN_BOX)).toBe('idle')
    expect(screenPrimary('')).toBeNull()
    expect(screenPrimary(null)).toBeNull()
  })
})

describe('(a)(c) link supervision', () => {
  it('outage of 10 min: keeps reconnecting with backoff (≤ 60s apart), manager told once; recovery once + re-subscribe', async () => {
    const h = harness()
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    expect(client.isConnected).toBe(true)
    const subsBefore = subscribeCount
    drop()
    const attemptsAt: number[] = []
    let last = client.connectCalls
    for (let t = 0; t < 600_000; t += 1_500) {
      await vi.advanceTimersByTimeAsync(1_500)
      if (client.connectCalls > last) { attemptsAt.push(t); last = client.connectCalls }
    }
    expect(attemptsAt.length).toBeGreaterThanOrEqual(10) // detector-client alone stops after ~30s
    const gaps = attemptsAt.slice(1).map((t, i) => t - attemptsAt[i])
    expect(Math.max(...gaps)).toBeLessThanOrEqual(61_500)
    expect(gaps[1]).toBeGreaterThan(gaps[0]) // backoff grows
    expect(linkNotes(h)).toHaveLength(1)
    expect(linkNotes(h)[0]).toMatchObject({ type: 'warning' })
    expect(linkNotes(h)[0].msg).toMatch(/detection-server unreachable for \d+s/)

    willConnect = true
    await vi.advanceTimersByTimeAsync(61_500)
    expect(client.isConnected).toBe(true)
    expect(subscribeCount).toBeGreaterThan(subsBefore) // re-subscribed on reconnect
    expect(linkNotes(h).map((n) => n.type)).toEqual(['warning', 'info'])
    expect(linkNotes(h)[1].msg).toMatch(/link restored after \d+s/)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(linkNotes(h)).toHaveLength(2)
    h.monitor.stop()
  })

  it(`a short blip (< ${LINK_DOWN_ALERT_MS / 1000}s) is not reported to the manager`, async () => {
    const h = harness()
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    drop()
    await vi.advanceTimersByTimeAsync(20_000)
    willConnect = true
    await vi.advanceTimersByTimeAsync(30_000)
    expect(client.isConnected).toBe(true)
    expect(linkNotes(h)).toEqual([])
    h.monitor.stop()
  })
})

const SHELL_WITH_FRAME = `${BASH_PROMPT}
crimson@host:~/proj$ `
const CODEX_ANSWER = `• I updated the config and ran the tests (all green).
  Shall I proceed with the migration? (y/n)`
const keysSent = () => vi.mocked(execSync).mock.calls.filter((c) => /send-keys/.test(String(c[0])))
const escalations = (h: ReturnType<typeof harness>) => h.notes.filter((n) => n.type === 'escalation')

describe('(b) stale / absent server status → direct capture, ALERT ONLY (QA b6baef5 HIGH)', () => {
  it('link down, Claude prompt on screen: approver never called; manager alerted once after the threshold', async () => {
    const h = harness()
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    client.statusCb({ primary: 'idle' })
    await vi.advanceTimersByTimeAsync(3_000)
    drop()
    pane = BASH_PROMPT
    await vi.advanceTimersByTimeAsync(120_000)
    expect(h.calls).toEqual([])
    expect(keysSent()).toEqual([])
    const esc = escalations(h)
    expect(esc).toHaveLength(1)
    expect(esc[0].msg).toMatch(/^Waiting for \d+s: server status unavailable — judged from the screen, not auto-approved/)
    h.monitor.stop()
  })

  it('QA probe: Claude exited, bare shell with its last dialog frame → no keys, no alert (link down and stale)', async () => {
    tree = 'bash(4242)'
    const h = harness()
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    client.statusCb({ primary: 'idle' })
    pane = SHELL_WITH_FRAME
    await vi.advanceTimersByTimeAsync(120_000) // connected, push 'stopped'
    drop()
    await vi.advanceTimersByTimeAsync(120_000) // link down
    expect(h.calls).toEqual([])
    expect(keysSent()).toEqual([])
    expect(escalations(h)).toEqual([])
    h.monitor.stop()
  })

  it('QA probe: codex / gemini ending an answer with "proceed? (y/n)" → no alert (non-Claude not synthesized)', async () => {
    for (const cli of ['codex', 'gemini']) {
      tree = `bash(4242)---${cli}(4243)`
      const h = harness()
      await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
      client.statusCb({ primary: 'idle' })
      pane = CODEX_ANSWER
      await vi.advanceTimersByTimeAsync(120_000)
      drop()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(h.calls).toEqual([])
      expect(escalations(h)).toEqual([])
      h.monitor.stop()
      willConnect = true
    }
  })

  it('connected, push STOPPED (nothing since the prompt appeared, ≥ 30s) → alert only, no approver', async () => {
    const h = harness()
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    client.statusCb({ primary: 'idle' })
    pane = BASH_PROMPT
    await vi.advanceTimersByTimeAsync(25_000)
    expect(h.logs.some((l) => /\[STALE\]/.test(l))).toBe(false)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.logs.some((l) => /\[STALE\] w: server says 'idle' but a prompt has been on screen/.test(l))).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.calls).toEqual([])
    expect(escalations(h)).toHaveLength(1)
    h.monitor.stop()
  })

  it('connected, server KEEPS pushing idle → its explicit status is trusted (no override)', async () => {
    const h = harness()
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    pane = BASH_PROMPT
    for (let t = 0; t < 120_000; t += 5_000) { client.statusCb({ primary: 'idle' }); await vi.advanceTimersByTimeAsync(5_000) }
    expect(h.logs.some((l) => /\[STALE\]/.test(l))).toBe(false)
    expect(escalations(h)).toEqual([])
    h.monitor.stop()
  })

  it('connected: an idle input box or a text question in the box never overrides the server', async () => {
    const h = harness()
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    client.statusCb({ primary: 'idle' })
    pane = QUESTION_IN_BOX
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.calls).toEqual([])
    expect(escalations(h)).toEqual([])
    h.monitor.stop()
  })

  it('a real server "waiting" status still auto-approves as before (only synthesized states are alert-only)', async () => {
    const h = harness()
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    pane = BASH_PROMPT
    client.statusCb({ primary: 'waiting', tailContent: BASH_PROMPT })
    await vi.advanceTimersByTimeAsync(3_000)
    expect(h.calls).toEqual([BASH_PROMPT])
    h.monitor.stop()
  })
})

describe('(c) QA LOW: repeated outages → one notice (+ recovery) per 30 min, the rest summed', () => {
  it('three 90s outages 10 min apart, then one 40 min later', async () => {
    const h = harness()
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    const outage = async () => { drop(); await vi.advanceTimersByTimeAsync(90_000); willConnect = true; await vi.advanceTimersByTimeAsync(65_000) }
    for (let i = 0; i < 3; i++) { await outage(); await vi.advanceTimersByTimeAsync(600_000) }
    expect(linkNotes(h).map((n) => n.type)).toEqual(['warning', 'info'])
    await vi.advanceTimersByTimeAsync(40 * 60_000)
    await outage()
    const notes = linkNotes(h)
    expect(notes.map((n) => n.type)).toEqual(['warning', 'info', 'warning', 'info'])
    expect(notes[2].msg).toMatch(/\+2 earlier outage\(s\)/)
    h.monitor.stop()
  })
})
