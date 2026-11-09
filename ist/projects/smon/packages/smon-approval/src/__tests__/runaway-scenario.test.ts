import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Approver, NotificationSender, SessionPermissionState } from '../approver.js'
import type { ApprovalStrategy, ApprovalResult as StrategyResult } from '@ist/sbot'

// ════════════════════════════════════════════════════════════════════════════
// RUNAWAY INCIDENT — END-TO-END REGRESSION ("closed-circuit proof")
// ────────────────────────────────────────────────────────────────────────────
// Unlike approver.test.ts (which exercises Layers A / A' / B / C in isolation
// with 3–5 calls), this file *reproduces the actual incident loop*: it drives
// the public entry point handlePermission() in a TIGHT, RAPID loop under the
// real runaway conditions and asserts an explicit upper bound on how many times
// approveSession() (the only thing that presses a key) is ever fired.
//
// THE INCIDENT (what actually happened):
//   accept-edits mode was on, the input box held queued text ("❯ 1" /
//   "Press up to edit queued messages"), and the detector kept throwing the
//   SAME false 'waiting'/unknown permission request at smon many times a second.
//   The approver kept pressing keys; each key landed in the queued input box,
//   which produced more "queued" noise that the detector re-misread — an
//   unbounded auto-approval storm.
//
// THE PROOF: under each runaway condition the fired-key counter must stay at a
// small, explicit ceiling (0, or <= circuitThreshold) no matter how many times
// the false request is replayed.
// ════════════════════════════════════════════════════════════════════════════

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
}))

// Force the *most dangerous* config: the allow-list says "approve everything".
// Safety must therefore come entirely from the Approver's circuit, NOT from a
// conservative allow-list. This is the worst case the runaway exposed.
vi.mock('../allowedTools.js', () => ({
  shouldAutoApprove: vi.fn(() => ({ approved: true, reason: 'all' })),
}))

import { approveSession } from '../actions.js'
import { shouldAutoApprove } from '../allowedTools.js'

/** A clean, parseable permission prompt with a visible menu and EMPTY input box. */
function validMenu(header: string): string {
  return `${header}\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No`
}

/**
 * accept-edits screen where the input box is occupied by queued text.
 * A menu is technically on screen, but pressing a key here would corrupt the
 * queued input — exactly the surface that seeded the original storm.
 */
function queuedInputScreen(header: string): string {
  return `${header}\n❯ 1. Yes\n  2. No\n❯ Press up to edit queued messages`
}

/** A false 'waiting' frame the detector emitted with no recognizable prompt. */
const falseWaitingFrame = 'esc to interrupt … working … (no permission prompt here)'

function firedCount(): number {
  return vi.mocked(approveSession).mock.calls.length
}

// Start the fake clock at a realistic wall-clock epoch, NOT 0. In production
// Date.now() is always a large positive number; some throttle timestamps are
// stored and later truthiness-checked, so a literal 0 base would be an unreal
// fake-timer artifact (a stored 0 reads as falsy). Anchoring at a real epoch
// makes the simulation match production exactly without touching runtime code.
const BASE = 1_700_000_000_000

describe('Runaway incident regression (closed-circuit proof)', () => {
  let notifier: NotificationSender
  let strategy: ApprovalStrategy

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })
    vi.useFakeTimers()
    vi.setSystemTime(BASE)

    notifier = { notify: vi.fn(), log: vi.fn() }
    strategy = {
      name: 'test-strategy',
      decide: vi.fn(async (): Promise<StrategyResult> => ({
        decision: 'approve',
        reason: 'test approval',
      })),
    }
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // ──────────────────────────────────────────────────────────────────────────
  // Scenario A′ — queued input box: the runaway's ground zero
  //   Replays a false request 60× while the input box holds queued text.
  //   Expectation: ZERO keys are ever fired. The loop cannot self-feed.
  //
  //   PRE-FIX FAILURE POINT: there was no visible-menu / empty-input gate, so
  //   each iteration called approveSession → a key into the queued box → more
  //   queued noise → detector re-fires. firedCount() would have climbed to 60
  //   (and unbounded in production). Here it MUST stay 0.
  // ──────────────────────────────────────────────────────────────────────────
  it("A′: queued-input runaway fires ZERO keys across 60 rapid replays", async () => {
    const approver = new Approver({ botStrategy: strategy, notifier, requireVisibleMenu: true })
    const state: SessionPermissionState = { consecutiveApproves: 0 }
    const screen = queuedInputScreen('● Bash(git status)')

    const actions: string[] = []
    for (let i = 0; i < 60; i++) {
      vi.setSystemTime(BASE + i * 100) // ~10 false events/sec, like the real storm
      const r = await approver.handlePermission('runaway', screen, state)
      actions.push(r.action)
    }

    // Explicit upper bound: not "few", but exactly zero.
    expect(firedCount()).toBe(0)
    expect(actions.every((a) => a === 'skipped')).toBe(true)
    // Every suppression is attributable to the Layer A′ guard, not a fluke.
    const r = await approver.handlePermission('runaway', screen, state)
    expect(r.reason).toContain('suppressed')
  })

  // ──────────────────────────────────────────────────────────────────────────
  // Scenario A — false 'waiting' / unknown request: never synthesize an approval
  //   The detector emits an unparseable frame 50× in a row. The approver must
  //   never press a key, and must escalate to a human at most ONCE per session.
  //
  //   PRE-FIX FAILURE POINT: an unknown/unparseable frame used to be treated as
  //   an approvable affordance (or escalation was re-sent every poll). That meant
  //   either approveSession on garbage (firedCount > 0) or a 50× notify storm.
  //   Here: firedCount() === 0 AND exactly one escalation notify.
  // ──────────────────────────────────────────────────────────────────────────
  it('A: 50 false-waiting frames fire ZERO keys and escalate exactly once', async () => {
    const approver = new Approver({ botStrategy: strategy, notifier })
    const state: SessionPermissionState = { consecutiveApproves: 0 }

    const results: Array<{ notice?: { message: string } }> = []
    for (let i = 0; i < 50; i++) {
      vi.setSystemTime(BASE + i * 100) // all within the 60s escalation TTL
      results.push(await approver.handlePermission('runaway', falseWaitingFrame, state))
    }

    // No key was ever pressed on an unparseable/unknown frame.
    expect(firedCount()).toBe(0)
    // New contract: the Approver classifies but never emits — the monitor is the
    // single emitter. Escalation is still throttled to ONE human-facing notice
    // per session (not one per poll): exactly one frame carries a result.notice
    // (the first); the rest are suppressed within the TTL.
    expect(vi.mocked(notifier.notify)).not.toHaveBeenCalled()
    const notices = results.filter((r) => r.notice)
    expect(notices.length).toBe(1)
  })

  // ──────────────────────────────────────────────────────────────────────────
  // Scenario B — valid menus that keep coming: the circuit breaker caps firing
  //   Even when every frame is a *legitimately* fireable menu (distinct command,
  //   empty input box), an endless stream must not produce endless keypresses.
  //   After circuitThreshold approvals inside the window the circuit trips OPEN
  //   and the firedCount() is FROZEN for the rest of the cooldown.
  //
  //   PRE-FIX FAILURE POINT: the old "consecutiveApproves > 5" heuristic reset
  //   on every screen change, so a churning waiting↔active screen never reached
  //   the cap — firing was effectively unbounded. The sliding-window circuit is
  //   session-level and survives that churn, so the count is hard-bounded here.
  // ──────────────────────────────────────────────────────────────────────────
  // Redesign (passbook design v2 §12): the runaway shape is the SAME prompt
  // coming back. Distinct commands are normal work (an analysis job) and are
  // bounded only by the rate ceiling (B2).
  it('B: the same valid menu replayed 40× fires at most circuitThreshold(3) keys, then 0 until the probe', async () => {
    const threshold = 3
    const approver = new Approver({
      botStrategy: strategy,
      notifier,
      circuitThreshold: threshold,
      circuitWindowMs: 300000,
      circuitCooldownMs: 600000, // no half-open probe inside this 640s run
    })
    const state: SessionPermissionState = { consecutiveApproves: 0 }

    let firedAfterTrip = 0
    let tripped = false
    let escalations = 0
    let t = BASE
    for (let i = 0; i < 40; i++) {
      t += 16000 // > 15s so Layer C lets the same prompt be re-approved
      vi.setSystemTime(t)
      const r = await approver.handlePermission('runaway', validMenu('● Bash(cmd-same)'), state)
      if (tripped && r.action === 'approved') firedAfterTrip++
      if (r.reason.includes('circuit-open')) tripped = true
      if (r.reason.startsWith('circuit-open (')) escalations++
    }

    expect(firedCount()).toBeLessThanOrEqual(threshold)
    expect(tripped).toBe(true)
    expect(firedAfterTrip).toBe(0)
    expect(escalations).toBe(1) // escalated once, never a silent-only stop
  })

  it('B2: distinct commands at the 5s cadence are bounded by the rate ceiling', async () => {
    const approver = new Approver({ botStrategy: strategy, notifier, circuitRateLimit: 10, circuitRateWindowMs: 60000 })
    const state: SessionPermissionState = { consecutiveApproves: 0 }
    let t = BASE
    for (let i = 0; i < 40; i++) {
      t += 5100
      vi.setSystemTime(t)
      await approver.handlePermission('analysis', validMenu(`● Bash(cmd-${i})`), state)
    }
    // ≤ 10 per 60s window over ~204s → bounded well below 40
    expect(firedCount()).toBeLessThan(40)
    expect(firedCount()).toBeGreaterThanOrEqual(10)
  })

  // ──────────────────────────────────────────────────────────────────────────
  // Aggregate invariant — the whole incident replayed back-to-back.
  //   Total keys pressed across all three runaway conditions on one session must
  //   stay within the single circuit threshold. This is the one-line summary of
  //   "smon does not run away": fired keys are O(threshold), not O(events).
  // ──────────────────────────────────────────────────────────────────────────
  it('aggregate: across all runaway conditions, total fired keys <= circuitThreshold', async () => {
    const threshold = 3
    const approver = new Approver({
      botStrategy: strategy,
      notifier,
      circuitThreshold: threshold,
      circuitWindowMs: 120000,
      circuitCooldownMs: 600000,
      requireVisibleMenu: true,
    })
    const state: SessionPermissionState = { consecutiveApproves: 0 }
    let t = BASE
    const step = () => {
      t += 6000
      vi.setSystemTime(t)
    }

    // 20× queued-input frames (must fire 0)
    for (let i = 0; i < 20; i++) {
      step()
      await approver.handlePermission('s', queuedInputScreen(`● Bash(q-${i})`), state)
    }
    // 20× false-waiting frames (must fire 0)
    for (let i = 0; i < 20; i++) {
      step()
      await approver.handlePermission('s', falseWaitingFrame, state)
    }
    // 20× the same valid menu (repeat breaker caps at threshold)
    for (let i = 0; i < 20; i++) {
      step()
      t += 10000 // > 15s apart in total so Layer C re-approves
      vi.setSystemTime(t)
      await approver.handlePermission('s', validMenu('● Bash(v-same)'), state)
    }

    expect(firedCount()).toBeLessThanOrEqual(threshold)
  })
})
