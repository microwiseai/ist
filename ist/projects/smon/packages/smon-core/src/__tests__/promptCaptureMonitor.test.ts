/**
 * feat/prompt-capture — SessionMonitor wiring: capture at waiting-detection
 * time (CLI-agnostic), decision linking, off switch, and zero impact on the
 * approval flow when storage fails.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import type { ApprovalHandler, ApprovalResult, MonitorOptions } from '../monitor.js'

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
import { PromptCaptureStore, PromptCapturer, readPromptRecords } from '../promptCapture.js'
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

const CODEX_PROMPT = `Would you like to run the following command?
  $ git status
› 1. Yes, proceed (y)
  2. Yes, and don't ask again for this command (p)
  3. No, and tell Codex what to do differently (esc)
Press enter to confirm or esc to cancel`

const RUNNING_BASH = `  Bash(cd /home/x/collector)
  ⎿  Running…
✢ Osmosing… (11m 42s · ↓ 50.1k tokens)
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt`

let dir: string
function harness(result: Partial<ApprovalResult>, promptCapture: MonitorOptions['promptCapture']) {
  const calls: string[] = []
  const approvalHandler: ApprovalHandler = {
    async handlePermission(_s, screen, state) {
      calls.push(screen)
      return { action: 'escalated', reason: 'NO_MATCH', consecutiveApproves: state.consecutiveApproves, ...result } as ApprovalResult
    },
  }
  const monitor = new SessionMonitor(['w'], { notifySession: 'mgr', interval: 1500, approvalHandler, dryRun: true, promptCapture })
  const notes: string[] = []
  const notifier = (monitor as any).notifier
  vi.spyOn(notifier, 'notify').mockImplementation((...a: any[]) => { notes.push(`${a[1]}:${a[2]}`) })
  vi.spyOn(notifier, 'log').mockImplementation(() => {})
  return { monitor, calls, notes }
}
const waiting = (tail: string) => statusCb!({ primary: 'waiting', tailContent: tail })
const idle = () => statusCb!({ primary: 'idle', tailContent: '' })

async function tick(ms = 1500) { await vi.advanceTimersByTimeAsync(ms) }

describe('SessionMonitor prompt capture wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // setImmediate stays real: capture enrichment is deferred through it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    statusCb = null
    dir = mkdtempSync(join(tmpdir(), 'smon-pc-mon-'))
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---codex(4243)'
      return ''
    }) as any)
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  it('captures the prompt once per episode and links the approver decision', async () => {
    const store = new PromptCaptureStore({ dir })
    const capturer = new PromptCapturer({ store, manager: 'mgr', enrich: async () => ({ cliType: 'codex' }) })
    const { monitor, calls } = harness({ action: 'escalated', reason: 'NO_MATCH', severity: 'manual' }, capturer)
    await monitor.start()
    await tick(0)
    waiting(CODEX_PROMPT)
    for (let i = 0; i < 8; i++) await tick() // many polls, same prompt
    idle(); await tick()
    waiting(CODEX_PROMPT); await tick() // new episode → captured again
    monitor.stop()
    await store.flush()
    expect(calls.length).toBeGreaterThan(0)
    const recs = readPromptRecords(dir)
    const caps = recs.filter((r) => r.kind === 'capture')
    const decs = recs.filter((r) => r.kind === 'decision')
    expect(caps).toHaveLength(2)
    expect(caps[0]).toMatchObject({ session: 'w', manager: 'mgr', cliType: 'codex', screenClass: 'prompt', method: 'tail' })
    expect(decs.length).toBeGreaterThanOrEqual(1)
    expect(decs[0]).toMatchObject({ captureId: caps[0].captureId, action: 'escalated', reason: 'NO_MATCH', severity: 'manual' })
  })

  it("'active' waiting screens are not captured", async () => {
    const store = new PromptCaptureStore({ dir })
    const { monitor } = harness({}, { store })
    await monitor.start()
    await tick(0)
    waiting(RUNNING_BASH)
    for (let i = 0; i < 4; i++) await tick()
    monitor.stop()
    await store.flush()
    expect(readPromptRecords(dir)).toHaveLength(0)
  })

  it('disabled (default / false) → nothing written', async () => {
    const { monitor } = harness({}, false)
    await monitor.start(); await tick(0)
    waiting(BASH_PROMPT); await tick(); await tick()
    monitor.stop()
    expect((monitor as any).promptCapturer).toBeNull()
    const m2 = harness({}, undefined).monitor
    expect((m2 as any).promptCapturer).toBeNull()
  })

  it('storage failure has zero impact on approval + notifications', async () => {
    const run = async (pc: MonitorOptions['promptCapture']) => {
      statusCb = null
      const h = harness({ action: 'escalated', reason: 'NO_MATCH', severity: 'manual', notice: { message: 'needs human' } }, pc)
      await h.monitor.start(); await tick(0)
      waiting(BASH_PROMPT)
      for (let i = 0; i < 5; i++) await tick()
      h.monitor.stop()
      return h
    }
    const bad = join(dir, 'file-not-dir')
    writeFileSync(bad, 'x')
    const broken = await run({ dir: bad })
    const baseline = await run(false)
    expect(broken.calls.length).toBe(baseline.calls.length)
    expect(broken.notes).toEqual(baseline.notes)
    expect(broken.notes.some((n) => n.includes('needs human'))).toBe(true)
  })

  it('capturer that throws internally never breaks the monitor', async () => {
    const capturer = new PromptCapturer({ dir })
    vi.spyOn(capturer, 'onWaiting').mockImplementation(() => { throw new Error('boom') })
    vi.spyOn(capturer, 'onDecision').mockImplementation(() => { throw new Error('boom') })
    const { monitor, calls } = harness({ action: 'approved', reason: 'ok' }, capturer)
    await monitor.start(); await tick(0)
    waiting(BASH_PROMPT); await tick()
    monitor.stop()
    expect(calls.length).toBe(1)
  })
})
