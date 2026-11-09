/**
 * Escalation flood after a failed delivery (status-mgr report, 2026-10-23).
 *
 * smon-2026-10-23T01-36-08-102Z.log: status-mgr-claude's prompt (id 6l8t6a)
 * was held/queued, then 5:30:50 DELIVER-FAILED exit 3 ("message is still in
 * the input box") → the failure UN-marked the prompt → 5:30:51 the safety net
 * made a NEW escalation (new screen file) for the same prompt → exit 3 again
 * → 9 escalations, 9s apart, each typed into the manager's input box.
 *
 * Fix: one prompt = one escalation. A failure keeps the mark. Nothing typed →
 * the SAME escalation (same line, same file) is re-sent with backoff. exit 3 /
 * killed send (text may sit in the box) → never re-typed; the recipient's
 * input box is only re-checked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

vi.mock('child_process', async (orig) => ({ ...(await orig<typeof import('child_process')>()), execSync: vi.fn(() => '') }))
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

import { SessionMonitor, inputBoxHolds, ESCALATION_RESEND_BACKOFF_MS } from '../monitor.js'
import { MessageDeliverer, type DeliveryOutcome } from '../messenger.js'
import { Notifier } from '../notifier.js'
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

const RULE = '────────────────────────────────────────'
const managerPane = (box: string): string => `● working on something
  ⎿  still running…
${RULE}
❯ ${box}
${RULE}
  ⏵⏵ accept edits on (shift+tab to cycle)`

let managerScreen = managerPane('')
let workerScreen = BASH_PROMPT

interface Call { msg: string; dedup: boolean; detailFile: unknown; onOutcome?: (o: DeliveryOutcome) => void }

function harness(outcome: (n: number) => DeliveryOutcome | null) {
  const monitor = new SessionMonitor(['w'], {
    notifySession: 'm', interval: 1500, dryRun: true, approverGraceMs: 0, stabilizeMs: 1000,
    approvalHandler: { handlePermission: async () => ({ action: 'skipped', reason: 'Already processed', consecutiveApproves: 0 }) },
  })
  const calls: Call[] = []
  const logs: string[] = []
  vi.spyOn((monitor as any).notifier, 'notify').mockImplementation((...a: any[]) => {
    if (a[1] !== 'escalation') return null
    const c: Call = { msg: a[2], dedup: a[3], detailFile: a[4]?.detailFile, onOutcome: a[4]?.onOutcome }
    calls.push(c)
    const o = outcome(calls.length)
    if (o && c.onOutcome) void Promise.resolve().then(() => c.onOutcome!(o))
    return calls.length === 1 ? '/esc/w-1.txt' : null // a real first send writes the screen file
  })
  vi.spyOn((monitor as any).notifier, 'log').mockImplementation((m: any) => { logs.push(String(m)) })
  return { monitor, calls, logs, info: () => (monitor as any).sessions.get('w') }
}

const EXIT3: DeliveryOutcome = { status: 'failed', attempts: 1, exitCode: 3, error: 'still in the input box', inputPending: true }
const BUSY_GAVE_UP: DeliveryOutcome = { status: 'failed', attempts: 8, exitCode: 6, error: 'gave up' }

describe('escalation flood after a failed delivery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statusCb = null
    managerScreen = managerPane('')
    workerScreen = BASH_PROMPT
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('has-session')) return ''
      if (cmd.includes('capture-pane')) return cmd.includes('ist--m:') ? managerScreen : workerScreen
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
      return ''
    }) as any)
  })
  afterEach(() => vi.useRealTimers())

  it('exit 3 on the safety-net alert → no new escalation for the same prompt and nothing re-typed', async () => {
    managerScreen = managerPane('[smon] ESCALATE w - screen=/esc/w-1.txt reason="Waiting for 42s"')
    const h = harness(() => EXIT3)
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    statusCb!({ primary: 'waiting', tailContent: BASH_PROMPT })
    await vi.advanceTimersByTimeAsync(600_000) // 10 min, past threshold and hard cap
    expect(h.calls).toHaveLength(1)            // one prompt = one escalation, never re-typed
    expect(h.info().alertInFlight.size).toBe(1) // stays marked
    expect(h.logs.some((l) => /Safety net suppressed — alert for this prompt is queued/.test(l))).toBe(true)
    expect(h.logs.some((l) => /still in m's input box — not re-typed/.test(l))).toBe(true)
    h.monitor.stop()
  })

  it('exit 3, then the text leaves the manager\'s input box → marked delivered (still no re-send)', async () => {
    managerScreen = managerPane('[smon] ESCALATE w - screen=/esc/w-1.txt reason="Waiting for 42s"')
    const h = harness(() => EXIT3)
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    statusCb!({ primary: 'waiting', tailContent: BASH_PROMPT })
    await vi.advanceTimersByTimeAsync(80_000)
    expect(h.calls).toHaveLength(1)
    managerScreen = managerPane('') // the manager took it
    await vi.advanceTimersByTimeAsync(400_000)
    expect(h.calls).toHaveLength(1)
    expect(h.info().alerted.size).toBe(1)
    expect(h.info().alertInFlight.size).toBe(0)
    h.monitor.stop()
  })

  it('nothing typed (busy, gave up) → the SAME escalation is re-sent with backoff (same text, same screen file), no new one', async () => {
    const h = harness((n) => (n <= 2 ? BUSY_GAVE_UP : { status: 'delivered', attempts: 1 }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    statusCb!({ primary: 'waiting', tailContent: BASH_PROMPT })
    await vi.advanceTimersByTimeAsync(45_000)
    expect(h.calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(ESCALATION_RESEND_BACKOFF_MS[0] + ESCALATION_RESEND_BACKOFF_MS[1] + 5_000)
    expect(h.calls).toHaveLength(3)
    expect(h.calls[1].msg).toBe(h.calls[0].msg)
    expect(h.calls[2].msg).toBe(h.calls[0].msg)
    expect(h.calls[1].detailFile).toBe('/esc/w-1.txt')
    expect(h.calls[1].dedup).toBe(false)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(h.calls).toHaveLength(3) // delivered on the 3rd → one alert per prompt
    expect(h.info().alerted.size).toBe(1)
    h.monitor.stop()
  })

  it('re-send stops once the prompt is answered (progress)', async () => {
    const h = harness(() => BUSY_GAVE_UP)
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    statusCb!({ primary: 'waiting', tailContent: BASH_PROMPT })
    await vi.advanceTimersByTimeAsync(45_000)
    expect(h.calls).toHaveLength(1)
    workerScreen = '● Bash(npm run build)\n  ⎿  Running…'
    statusCb!({ primary: 'working', tailContent: workerScreen })
    await vi.advanceTimersByTimeAsync(600_000)
    expect(h.calls).toHaveLength(1)
    h.monitor.stop()
  })
})

describe('inputBoxHolds — pure, no CLI layout knowledge', () => {
  const FILE = '/home/x/esc/w-20261023-083051-551.txt'
  const line = `[smon] ESCALATE w - screen=${FILE} reason="Waiting for 42s"`
  // Input areas without any rule lines (Codex / agy style).
  const codexPane = (box: string): string => `• Ran npm test\n  └ 582 passed\n\n› ${box}\n\n  ⏎ send   ⇧⏎ newline   ⌃C quit`
  const agyPane = (box: string): string => `agent: working…\n${box}\n[ctrl+c] stop`

  it('finds the marker in the bottom lines, ignoring wraps (rule-line box)', () => {
    expect(inputBoxHolds(managerPane('[smon] ESCALATE w - screen=/home/x/esc/w-20261023-\n  083051-551.txt'), FILE)).toBe(true)
    expect(inputBoxHolds(managerPane(''), FILE)).toBe(false)
  })
  it('works the same on screens with no rule lines (Codex / agy style)', () => {
    expect(inputBoxHolds(codexPane(line), FILE)).toBe(true)
    expect(inputBoxHolds(codexPane(''), FILE)).toBe(false)
    expect(inputBoxHolds(agyPane(`> [smon] ESCALATE w - screen=/home/x/esc/w-202610\n23-083051-551.txt`), FILE)).toBe(true)
    expect(inputBoxHolds(agyPane('> '), FILE)).toBe(false)
  })
  it('marker scrolled above the bottom N lines → not pending', () => {
    const filler = Array.from({ length: 20 }, (_, i) => `output ${i}`).join('\n')
    expect(inputBoxHolds(`${line}\n${filler}`, FILE)).toBe(false)
    expect(inputBoxHolds(`${line}\n${filler}`, FILE, 25)).toBe(true)
  })
  it('trailing blank lines of the capture do not push the marker out', () => {
    expect(inputBoxHolds(`${line}\n${'\n'.repeat(30)}`, FILE)).toBe(true)
  })
  it('screen not readable → null (unknown)', () => {
    expect(inputBoxHolds(null, FILE)).toBeNull()
    expect(inputBoxHolds('   \n  ', FILE)).toBeNull()
  })
})

describe('deliverer / notifier pieces', () => {
  it('exit 3 → one attempt, outcome flagged inputPending (caller must not re-type)', async () => {
    const runSend = vi.fn(async () => ({ exitCode: 3, error: 'still in the input box' }))
    const d = new MessageDeliverer({ runSend, sleep: async () => {}, probeVersion: async () => 'cli v0.7.0', log: () => {}, minGapMs: 0 })
    const o = await d.send('m', 'hello')
    expect(runSend).toHaveBeenCalledTimes(1)
    expect(o).toMatchObject({ status: 'failed', exitCode: 3, inputPending: true })
  })

  it('notify with detailFile reuses that screen file (no new file written)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'smon-esc-'))
    try {
      const n = new Notifier({ notifySession: 'm', escalationDir: dir })
      vi.spyOn(n, 'log').mockImplementation(() => {})
      const send = vi.spyOn(MessageDeliverer.prototype, 'send').mockImplementation(() => new Promise(() => {}))
      const f = n.notify('w', 'escalation', 'Waiting for 42s\nline2\nline3', false, { detailFile: '/esc/w-1.txt' })
      expect(f).toBe('/esc/w-1.txt')
      expect(readdirSync(dir)).toHaveLength(0)
      expect(send.mock.calls[0][1]).toContain('screen=/esc/w-1.txt')
      send.mockRestore()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
