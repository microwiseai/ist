/**
 * stale-esc 1002/1003 — escalations for prompts that are no longer on screen.
 *
 * 10-03 (smon-2026-10-03T02-35-05-795Z.log):
 *   11:35:35 smon-mgr-core STOPPED at a trust dialog → 11:39:23 (restarted)
 *     "Waiting for 255s (server has reported 'waiting' continuously)" and
 *     "Waiting - no screen content available": the hard-cap clock and the
 *     stale 'waiting' status survived the dead tmux session.
 *   11:42:25 trust dialog held for re-check (cursor on "No, exit"); 11:42:29
 *     the human had moved the cursor to "Yes" and confirmed right after — the
 *     held "Unparseable" escalation still went out.
 * Fix: pre-emit fresh-capture check (prompt still live at the bottom, same
 * dialog) + full per-session reset when the tmux session disappears.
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
let cachedStatus: any = undefined
vi.mock('@ist/detector-client', () => ({
  DetectionClient: class {
    isConnected = true
    onStatus(_n: string, cb: (s: any) => void) { statusCb = cb; return () => {} }
    onConnect(cb: () => void) { setTimeout(cb, 0) }
    onDisconnect() {}
    onError() {}
    getStatus() { return cachedStatus }
    async connect() {}
    disconnect() {}
  },
}))

import { SessionMonitor, verifyEscalationFreshness } from '../monitor.js'
import { execSync } from 'child_process'

// ── screens ──
const trust = (cursorOnYes: boolean) => ` Accessing workspace:

 /home/crimson/work/smon-core

 Quick safety check: Is this a project you created or one you trust?

 Claude Code'll be able to read, edit, and execute files here.

 Security guide

 ${cursorOnYes ? '  No, exit' : '❯ No, exit'}
 ${cursorOnYes ? '❯ Yes, I trust this folder' : '  Yes, I trust this folder'}

 Enter to confirm · Esc to cancel`

const BASH_PROMPT = `● Bash(npm run build)
────────────────────────────────────────
 Bash command
   npm run build
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for npm run build commands
   3. No
 Esc to cancel · Tab to amend`

const INPUT_BOX = `● Bash(npm run build)
  ⎿  built in 2.1s
● Done.
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ accept edits on (shift+tab to cycle)`

// The old dialog scrolled up into history; the bottom is plain tool output.
const PROMPT_IN_HISTORY = `${BASH_PROMPT}
${Array.from({ length: 30 }, (_, i) => `  line ${i} of build output`).join('\n')}`

describe('verifyEscalationFreshness — pure', () => {
  it('same live prompt → ok', () => {
    expect(verifyEscalationFreshness(BASH_PROMPT, BASH_PROMPT, { sameTarget: true })).toEqual({ ok: true })
  })
  it('capture unavailable → ok (cannot verify)', () => {
    expect(verifyEscalationFreshness(BASH_PROMPT, null, { sameTarget: true })).toEqual({ ok: true })
  })
  it('input box at the bottom → input-box', () => {
    expect(verifyEscalationFreshness(BASH_PROMPT, INPUT_BOX, { sameTarget: false })).toEqual({ ok: false, why: 'input-box' })
  })
  it('dialog only in scrollback, not at the bottom → prompt-gone', () => {
    expect(verifyEscalationFreshness(BASH_PROMPT, PROMPT_IN_HISTORY, { sameTarget: false })).toEqual({ ok: false, why: 'prompt-gone' })
  })
  it('cursor moved inside the dialog → screen-changed (only with sameTarget)', () => {
    expect(verifyEscalationFreshness(trust(false), trust(true), { sameTarget: true })).toEqual({ ok: false, why: 'screen-changed' })
    expect(verifyEscalationFreshness(trust(false), trust(true), { sameTarget: false })).toEqual({ ok: true })
  })
  it('spinner / counter churn in the region is not a change', () => {
    const a = `✢ Osmosing… (1m 2s · ↓ 1.2k tokens)\n${BASH_PROMPT}`
    const b = `✳ Osmosing… (1m 9s · ↓ 1.4k tokens)\n${BASH_PROMPT}`
    expect(verifyEscalationFreshness(a, b, { sameTarget: true })).toEqual({ ok: true })
  })
})

type Handler = (screen: string) => Omit<ApprovalResult, 'consecutiveApproves'>

let pane: string = ''
let tmuxAlive = true

function harness(handler: Handler) {
  const calls: string[] = []
  const approvalHandler: ApprovalHandler = {
    async handlePermission(_s, screen, state) {
      calls.push(screen)
      return { consecutiveApproves: state.consecutiveApproves, ...handler(screen) }
    },
  }
  const monitor = new SessionMonitor(['w'], { notifySession: 'm', interval: 1500, approvalHandler, dryRun: true })
  const notes: Array<{ type: string; msg: string }> = []
  const logs: string[] = []
  const notifier = (monitor as any).notifier
  vi.spyOn(notifier, 'notify').mockImplementation((...a: any[]) => { notes.push({ type: a[1], msg: a[2] }); a[4]?.onOutcome?.({ status: 'delivered', attempts: 1 }) })
  vi.spyOn(notifier, 'log').mockImplementation((m: any) => { logs.push(String(m)) })
  const esc = () => notes.filter((n) => n.type === 'escalation').map((n) => n.msg)
  return { monitor, calls, notes, logs, esc }
}
const waiting = (tail: string) => statusCb!({ primary: 'waiting', tailContent: tail })

describe('SessionMonitor — stale escalations (1002/1003)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statusCb = null
    cachedStatus = undefined
    pane = ''
    tmuxAlive = true
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('has-session')) {
        if (!tmuxAlive) throw new Error("can't find session")
        return ''
      }
      if (cmd.includes('capture-pane')) return pane
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
      return ''
    }) as any)
  })
  afterEach(() => vi.useRealTimers())

  const unparseable: Handler = () => ({ action: 'escalated', reason: 'unparseable-permission', severity: 'manual', notice: { message: 'Unparseable' } })

  it('control: an unchanged held trust dialog is escalated after the re-check', async () => {
    const h = harness(unparseable)
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    pane = trust(false); waiting(trust(false))
    await vi.advanceTimersByTimeAsync(6_000)
    expect(h.esc()).toEqual(['Unparseable'])
    h.monitor.stop()
  })

  it('1003 11:42: cursor moved in the held trust dialog, then confirmed → NOT escalated', async () => {
    const h = harness(unparseable)
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    pane = trust(false); waiting(trust(false))
    await vi.advanceTimersByTimeAsync(2_000) // held
    pane = trust(true); waiting(trust(true)) // human moves the cursor to "Yes"
    await vi.advanceTimersByTimeAsync(5_000) // re-check due
    expect(h.esc()).toEqual([])
    expect(h.logs.some((l) => /cancelled before emit — screen-changed/.test(l))).toBe(true)
    pane = INPUT_BOX; statusCb!({ primary: 'idle' }) // … and confirms
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.esc()).toEqual([])
    h.monitor.stop()
  })

  it('prompt answered while the approver was deciding → escalation cancelled', async () => {
    const h = harness(() => {
      pane = INPUT_BOX // the human answered during the approver call
      return { action: 'escalated', reason: 'tierD:no-match', severity: 'manual', notice: { message: 'needs human' } }
    })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    pane = BASH_PROMPT; waiting(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(1_600)
    expect(h.calls).toHaveLength(1)
    expect(h.esc()).toEqual([])
    expect(h.logs.some((l) => /cancelled before emit — input-box/.test(l))).toBe(true)
    h.monitor.stop()
  })

  it('stale server tailContent (dialog only in scrollback) → safety net does not alert', async () => {
    const h = harness(() => ({ action: 'skipped', reason: 'Already escalated (waiting for manual handling)' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    pane = PROMPT_IN_HISTORY; waiting(BASH_PROMPT) // server lags; real pane moved on
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.esc().filter((m) => /^Waiting for/.test(m))).toEqual([])
    h.monitor.stop()
  })

  it('a prompt that really stays pending still gets the safety-net alert', async () => {
    let first = true
    const h = harness(() => {
      if (first) { first = false; pane = INPUT_BOX; return { action: 'escalated', reason: 'tierD:no-match', severity: 'manual', notice: { message: 'needs human' } } }
      return { action: 'skipped', reason: 'Already escalated (waiting for manual handling)' }
    })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    pane = BASH_PROMPT; waiting(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(1_600) // cancelled (pane flickered to the input box)
    expect(h.esc()).toEqual([])
    pane = BASH_PROMPT // the dialog is (still) there
    await vi.advanceTimersByTimeAsync(45_000)
    const esc = h.esc()
    expect(esc).toHaveLength(1)
    expect(esc[0]).toMatch(/^Waiting for \d+s: tierD:no-match/)
    h.monitor.stop()
  })

  it('1003 11:39: session stopped at a prompt and restarted 4 min later → no hard-cap / no-screen alert', async () => {
    let escalated = false // like the Approver's 'Already escalated' cache
    const h = harness(() => {
      if (escalated) return { action: 'skipped', reason: 'unparseable-permission (already escalated)' }
      escalated = true
      return { action: 'escalated', reason: 'unparseable-permission', severity: 'manual', notice: { message: 'Unparseable' } }
    })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    pane = trust(false); waiting(trust(false))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.esc()).toEqual(['Unparseable'])
    tmuxAlive = false // tmux killed
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.notes.some((n) => n.type === 'stopped')).toBe(true)
    cachedStatus = { primary: 'waiting' } // client cache still holds the dead process's status
    await vi.advanceTimersByTimeAsync(230_000)
    tmuxAlive = true; pane = '' // restarted, agent still booting (blank pane)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.esc()).toEqual(['Unparseable'])
    h.monitor.stop()
  })

  it('restart: hard cap counts from the fresh status, not from before the stop', async () => {
    const h = harness(() => ({ action: 'skipped', reason: 'Already escalated (waiting for manual handling)' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    pane = BASH_PROMPT; waiting(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(150_000)
    tmuxAlive = false
    await vi.advanceTimersByTimeAsync(100_000)
    tmuxAlive = true; pane = ''
    statusCb!({ primary: 'waiting' }) // fresh status, no screen yet
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.esc().filter((m) => /continuously|no screen content/.test(m))).toEqual([])
    h.monitor.stop()
  })

  it('waiting with no screen content still alerts once it persists past the threshold', async () => {
    const h = harness(unparseable)
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    pane = ''; statusCb!({ primary: 'waiting' })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.esc()).toEqual([])
    await vi.advanceTimersByTimeAsync(15_000)
    expect(h.esc()).toEqual(['Waiting - no screen content available'])
    h.monitor.stop()
  })
})

const WEB_PROMPT = `● Web Search("smon")
────────────────────────────────────────
 Tool use
   Web Search("smon")
 Do you want to proceed?
 ❯ 1. Yes
   2. No
 Esc to cancel · Tab to amend`

const RUNNING = `● Bash(npm test)
  ⎿  Running…
✢ Osmosing… (5s · ↓ 1.2k tokens)
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt`

describe('stale-esc 1003 follow-up — (A) hard-cap carry-over, (B3) pending re-alert cap', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statusCb = null
    cachedStatus = undefined
    pane = ''
    tmuxAlive = true
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('has-session')) return ''
      if (cmd.includes('capture-pane')) return pane
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
      return ''
    }) as any)
  })
  afterEach(() => vi.useRealTimers())

  // like the Approver: escalate a prompt once, then 'Already escalated'
  const onceHandler = (): Handler => {
    const seen = new Set<string>()
    return (screen) => {
      if (seen.has(screen)) return { action: 'skipped', reason: 'Already escalated (waiting for manual handling)' }
      seen.add(screen)
      return { action: 'escalated', reason: 'tierD:no-match', severity: 'manual', notice: { message: 'needs human' } }
    }
  }
  const show = (s: string, primary = 'waiting') => { pane = s; statusCb!({ primary, tailContent: s }) }
  const hardCaps = (esc: string[]) => esc.filter((m) => /server has reported 'waiting' continuously/.test(m))

  it('(A) 12:39: manager answers a prompt, short run (< episode gap), NEXT prompt → no carried-over hard cap', async () => {
    const h = harness(onceHandler())
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    show(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(150_000) // pending 150s, manager answers
    show(RUNNING, 'working')
    await vi.advanceTimersByTimeAsync(7_000) // < WAITING_EPISODE_GAP_MS
    show(WEB_PROMPT)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(hardCaps(h.esc())).toEqual([])
    expect(h.logs.some((l) => /hard-cap clock restarted/.test(l))).toBe(true)
    // one alert per prompt: both were escalated, and the cap adds nothing
    await vi.advanceTimersByTimeAsync(300_000)
    expect(h.esc()).toEqual(['needs human', 'needs human'])
    h.monitor.stop()
  })

  it('(A) flapping server over the SAME prompt keeps the clock (cap reached; silent — prompt already alerted)', async () => {
    const h = harness(onceHandler())
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    show(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(100_000)
    statusCb!({ primary: 'working', tailContent: BASH_PROMPT })
    await vi.advanceTimersByTimeAsync(5_000)
    show(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(110_000)
    expect(h.logs.some((l) => /hard-cap clock restarted/.test(l))).toBe(false)
    expect(h.logs.some((l) => /hard-cap alert suppressed — same pending prompt already alerted/.test(l))).toBe(true)
    expect(h.esc()).toEqual(['needs human'])
    h.monitor.stop()
  })

  it('owner policy: default = one alert per prompt — no re-alert however long it stays pending', async () => {
    const h = harness(onceHandler())
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    show(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(1_200_000)
    expect(h.esc()).toEqual(['needs human'])
    h.monitor.stop()
  })

  it('opt-in pendingRealertMs (--realert): re-alerts every interval while pending', async () => {
    const handler = onceHandler()
    const monitor = new SessionMonitor(['w'], {
      notifySession: 'm', interval: 1500, dryRun: true, pendingRealertMs: 300_000,
      approvalHandler: { async handlePermission(_s, screen, st) { return { consecutiveApproves: st.consecutiveApproves, ...handler(screen) } } },
    })
    const notes: string[] = []
    vi.spyOn((monitor as any).notifier, 'notify').mockImplementation((...a: any[]) => { if (a[1] === 'escalation') notes.push(a[2]); a[4]?.onOutcome?.({ status: 'delivered', attempts: 1 }) })
    vi.spyOn((monitor as any).notifier, 'log').mockImplementation(() => {})
    await monitor.start(); await vi.advanceTimersByTimeAsync(10)
    show(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(290_000)
    expect(notes).toEqual(['needs human'])
    await vi.advanceTimersByTimeAsync(20_000)
    expect(notes.filter((m) => /^Still pending after \d+s \(re-alert\): tierD:no-match/.test(m))).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(notes.filter((m) => /^Still pending/.test(m))).toHaveLength(2)
    monitor.stop()
  })
})

// ── QA NO-GO 1003 (39dbff9+653c49e): scenarios from the QA probe, fixed in the repo ──
const TRUST = ` Accessing workspace:
 /home/x
 Quick safety check: Is this a project you created or one you trust?
 Security guide
 ❯ No, exit
   Yes, I trust this folder
 Enter to confirm · Esc to cancel`
const BASH_PCT = (n: number) => `  build progress ${n}%
 Bash command
   npm run build
 Do you want to proceed?
 ❯ 1. Yes
   2. No
 Esc to cancel · Tab to amend`

describe('QA NO-GO 1003 — a pending prompt is alerted at least once, and only once', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statusCb = null
    cachedStatus = undefined
    pane = ''
    tmuxAlive = true
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('has-session')) { if (!tmuxAlive) throw new Error('gone'); return '' }
      if (cmd.includes('capture-pane')) return pane
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
      return ''
    }) as any)
  })
  afterEach(() => vi.useRealTimers())

  // the real Approver's TTL semantics: escalate, then a LOWER-CASE 'already escalated' for 60s, then again
  const ttlApprover = (notice: string, reason = 'unparseable-permission'): Handler => {
    let last = -Infinity
    return () => {
      if (Date.now() - last < 60_000) return { action: 'skipped', reason: `${reason} (already escalated)` }
      last = Date.now()
      return { action: 'escalated', reason, severity: 'manual', notice: { message: notice } }
    }
  }
  const show = (s: string) => { pane = s; statusCb!({ primary: 'waiting', tailContent: s }) }

  it('MED1: unchanged trust dialog pending 5 min → "Unparseable" exactly once (no ~64s re-sends)', async () => {
    const h = harness(ttlApprover('Unparseable'))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    show(TRUST)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(h.esc()).toEqual(['Unparseable'])
    h.monitor.stop()
  })

  it('HIGH: unparseable dialog + churning "% left" line, 15 min → alerted (exactly once), hard-cap clock never restarted', async () => {
    const h = harness(ttlApprover('Unparseable'))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    for (let i = 0; i < 600; i++) { show(`  context left ${i}%\n${TRUST}`); await vi.advanceTimersByTimeAsync(1_500) }
    expect(h.esc()).toHaveLength(1)
    expect(h.logs.some((l) => /hard-cap clock restarted/.test(l))).toBe(false)
    h.monitor.stop()
  })

  it('HIGH: churning progress line in the prompt region → alerted exactly once, no hard-cap restarts', async () => {
    const h = harness(ttlApprover('needs human', 'tierD'))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    for (let i = 0; i < 200; i++) { show(BASH_PCT(i)); await vi.advanceTimersByTimeAsync(1_500) }
    expect(h.esc()).toEqual(['needs human'])
    expect(h.logs.some((l) => /hard-cap clock restarted/.test(l))).toBe(false)
    h.monitor.stop()
  })

  it('HIGH a: a held dialog whose region keeps changing is escalated after HELD_MAX_RECHECKS re-checks', async () => {
    const h = harness(ttlApprover('Unparseable'))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    let k = 0
    const tick = async (ms: number) => { for (let t = 0; t < ms; t += 1_500) { show(`  status ${['a', 'b', 'c', 'd'][k++ % 4]}x\n${TRUST}`); await vi.advanceTimersByTimeAsync(1_500) } }
    await tick(30_000) // < waitingThreshold: only the held path can alert
    expect(h.esc()).toEqual(['Unparseable'])
    expect(h.logs.some((l) => /still changing after 3 re-checks → escalating anyway/.test(l))).toBe(true)
    h.monitor.stop()
  })

  it('HIGH b: "(already escalated)" in lower case does not mark the prompt handled — a lost escalation is re-sent (same one), no new safety-net alert', async () => {
    const h = harness(ttlApprover('needs human', 'tierD'))
    h.monitor; // first delivery fails → un-marked
    const notifier = (h.monitor as any).notifier
    let first = true
    vi.mocked(notifier.notify).mockImplementation((...a: any[]) => {
      if (a[1] === 'escalation') h.notes.push({ type: 'escalation', msg: a[2] })
      if (first && a[4]?.onOutcome) { first = false; void Promise.resolve().then(() => a[4].onOutcome({ status: 'failed', attempts: 1, exitCode: 1, error: 'x' })) }
    })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    show(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(50_000) // < approver TTL: only the safety net can re-alert
    expect(h.esc()).toEqual(['needs human', 'needs human']) // the SAME escalation re-sent
    await vi.advanceTimersByTimeAsync(300_000)
    expect(h.esc()).toHaveLength(2)
    h.monitor.stop()
  })

  it('LOW: approver never escalates (handled-forever skip) → safety net still alerts once', async () => {
    const h = harness(() => ({ action: 'skipped', reason: 'Already processed' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    show(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(h.esc().filter((m) => /^Waiting for \d+s/.test(m) && !/continuously/.test(m))).toHaveLength(1)
    expect(h.esc()).toHaveLength(1) // and the hard cap does not repeat it
    h.monitor.stop()
  })

  it('MED2: a critical escalation is not cancelled because the dialog region changed', async () => {
    const h = harness(() => {
      pane = BASH_PROMPT.replace('npm run build', 'npm run build && rm -rf /tmp/x') // region differs, still a live dialog
      return { action: 'escalated', reason: 'tierD:deny', severity: 'critical', notice: { message: 'DENY' } }
    })
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    show(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(1_600)
    expect(h.esc()).toEqual(['DENY'])
    h.monitor.stop()
  })

  it('MED3: a late push while tmux is dead does not count as the restarted session\'s fresh status', async () => {
    const h = harness(() => ({ action: 'skipped', reason: 'x' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    show(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(3_000)
    tmuxAlive = false
    await vi.advanceTimersByTimeAsync(3_000)
    statusCb!({ primary: 'waiting' }) // stale push for the dead process
    await vi.advanceTimersByTimeAsync(3_000)
    const info = (h.monitor as any).sessions.get('w')
    expect(info.serverStatus).toBeNull()
    expect(info.awaitingFreshStatus).toBe(true)
    h.monitor.stop()
  })

  it('HIGH (CLI dwell on): a ticking counter in the dialog does not keep it "settling" forever', async () => {
    const handler = ttlApprover('needs human', 'tierD')
    const monitor = new SessionMonitor(['w'], {
      notifySession: 'm', interval: 1500, dryRun: true, stabilizeMs: 3000,
      approvalHandler: { async handlePermission(_s, screen, st) { return { consecutiveApproves: st.consecutiveApproves, ...handler(screen) } } },
    })
    const notes: string[] = []
    vi.spyOn((monitor as any).notifier, 'notify').mockImplementation((...a: any[]) => { if (a[1] === 'escalation') notes.push(a[2]) })
    vi.spyOn((monitor as any).notifier, 'log').mockImplementation(() => {})
    await monitor.start(); await vi.advanceTimersByTimeAsync(10)
    for (let i = 0; i < 40; i++) { show(BASH_PCT(i)); await vi.advanceTimersByTimeAsync(1_500) }
    expect(notes).toEqual(['needs human'])
    monitor.stop()
  })

  it('owner policy: the "N suppressions" summary is sent once per waiting episode, not once per streak', async () => {
    const h = harness(() => ({ action: 'skipped', reason: 'x' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    const INPUT = '● Done.\n────────────────────\n❯\n────────────────────\n  ? for shortcuts'
    const RUN = '● Bash(x)\n  ⎿  Running…\n✢ Osmosing… (5s · ↓ 1.2k tokens)\n────────────────────\n❯\n────────────────────\n  esc to interrupt'
    for (let round = 0; round < 2; round++) {
      show(INPUT); await vi.advanceTimersByTimeAsync(11 * 60_000) // server stuck 'waiting', box visible
      show(RUN); await vi.advanceTimersByTimeAsync(3_000)          // flap: streak reset, still 'waiting'
    }
    expect(h.notes.filter((n) => /건 억제 중/.test(n.msg))).toHaveLength(1)
    h.monitor.stop()
  })

  it('MED4: the approval handler is told to forget the session when its tmux disappears', async () => {
    const resetSession = vi.fn()
    const monitor = new SessionMonitor(['w'], {
      notifySession: 'm', interval: 1500, dryRun: true,
      approvalHandler: { handlePermission: async () => ({ action: 'skipped', reason: 'x', consecutiveApproves: 0 }), resetSession },
    })
    vi.spyOn((monitor as any).notifier, 'notify').mockImplementation(() => {})
    vi.spyOn((monitor as any).notifier, 'log').mockImplementation(() => {})
    await monitor.start(); await vi.advanceTimersByTimeAsync(10)
    show(BASH_PROMPT)
    await vi.advanceTimersByTimeAsync(3_000)
    tmuxAlive = false
    await vi.advanceTimersByTimeAsync(3_000)
    expect(resetSession).toHaveBeenCalledWith('w')
    monitor.stop()
  })
})

describe('QA MED (0ddc6fa): hard cap goes through emitEscalation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statusCb = null
    cachedStatus = undefined
    tmuxAlive = true
    pane = BASH_PROMPT
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('has-session')) return ''
      if (cmd.includes('capture-pane')) return pane
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
      return ''
    }) as any)
  })
  afterEach(() => vi.useRealTimers())

  // approver never escalates; a 10-min approver-grace holds the safety net, so
  // until then the hard cap (grace skipped) is the only alert
  async function run(outcome: 'delivered' | 'failed') {
    const monitor = new SessionMonitor(['w'], {
      notifySession: 'm', interval: 1500, dryRun: true, approverGraceMs: 600_000, stabilizeMs: 1000, // as the CLI runs it
      approvalHandler: { handlePermission: async () => ({ action: 'skipped', reason: 'Already processed', consecutiveApproves: 0 }) },
    })
    const notes: string[] = []
    vi.spyOn((monitor as any).notifier, 'notify').mockImplementation((...a: any[]) => {
      if (a[1] !== 'escalation') return
      notes.push(a[2])
      const cb = a[4]?.onOutcome
      const o = notes.length === 1 && outcome === 'failed' ? { status: 'failed', attempts: 1, exitCode: 1, error: 'x' } : { status: 'delivered', attempts: 1 }
      if (cb) void Promise.resolve().then(() => cb(o))
    })
    vi.spyOn((monitor as any).notifier, 'log').mockImplementation(() => {})
    await monitor.start(); await vi.advanceTimersByTimeAsync(10)
    statusCb!({ primary: 'waiting', tailContent: BASH_PROMPT })
    await vi.advanceTimersByTimeAsync(210_000)
    const atCap = [...notes]
    await vi.advanceTimersByTimeAsync(600_000) // grace over → safety net may speak
    monitor.stop()
    return { atCap, all: notes }
  }

  it('hard cap fires despite the approver-grace window', async () => {
    const { atCap } = await run('delivered')
    expect(atCap).toHaveLength(1)
    expect(atCap[0]).toMatch(/server has reported 'waiting' continuously/)
  })

  it('delivered hard cap marks the prompt alerted → no second alert for it', async () => {
    const { all } = await run('delivered')
    expect(all).toHaveLength(1)
  })

  it('1009: alert held (manager dialog open, outcome pending) → not marked alerted, no duplicate; marked only once delivered', async () => {
    const monitor = new SessionMonitor(['w'], {
      notifySession: 'm', interval: 1500, dryRun: true, approverGraceMs: 600_000, stabilizeMs: 1000,
      approvalHandler: { handlePermission: async () => ({ action: 'skipped', reason: 'Already processed', consecutiveApproves: 0 }) },
    })
    const cbs: Array<(o: any) => void> = []
    vi.spyOn((monitor as any).notifier, 'notify').mockImplementation((...a: any[]) => {
      if (a[1] === 'escalation' && a[4]?.onOutcome) cbs.push(a[4].onOutcome)
    })
    vi.spyOn((monitor as any).notifier, 'log').mockImplementation(() => {})
    await monitor.start(); await vi.advanceTimersByTimeAsync(10)
    statusCb!({ primary: 'waiting', tailContent: BASH_PROMPT })
    await vi.advanceTimersByTimeAsync(810_000) // hard cap + grace over: still held
    const info = (monitor as any).sessions.get('w')
    expect(cbs).toHaveLength(1)            // in flight suppresses the safety net
    expect(info.alerted.size).toBe(0)      // not delivered → not alerted
    expect(info.alertInFlight.size).toBe(1)
    cbs[0]({ status: 'delivered', attempts: 9 })
    expect(info.alerted.size).toBe(1)
    expect(info.alertInFlight.size).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(cbs).toHaveLength(1)
    monitor.stop()
  })

  it('failed hard-cap delivery keeps the prompt marked → the same hard-cap alert is re-sent, no new safety-net alert', async () => {
    const { all } = await run('failed')
    expect(all).toHaveLength(2)
    expect(all[1]).toBe(all[0])
    expect(all.some((m) => /^Waiting for \d+s: /.test(m))).toBe(false)
  })
})
