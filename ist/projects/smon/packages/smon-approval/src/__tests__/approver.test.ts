import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Approver, NotificationSender, SessionPermissionState } from '../approver.js'
import type { ApprovalStrategy, ApprovalContext, ApprovalResult as StrategyResult } from '@ist/sbot'

// Mock actions
vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
}))

// Mock allowedTools
vi.mock('../allowedTools.js', () => ({
  shouldAutoApprove: vi.fn(() => ({ approved: false })),
}))

import { approveSession, rejectSession } from '../actions.js'
import { shouldAutoApprove } from '../allowedTools.js'

/**
 * Build a realistic, *parseable* permission prompt screen with a visible menu.
 * Layer A rejects unparseable screens, and Layer A' requires a visible menu —
 * so test fixtures must look like real terminal captures.
 */
function permScreen(header: string): string {
  return `${header}\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No`
}

describe('Approver', () => {
  let mockNotifier: NotificationSender
  let mockStrategy: ApprovalStrategy
  let approver: Approver

  beforeEach(() => {
    vi.clearAllMocks()

    // Reset shouldAutoApprove to default (not approved)
    vi.mocked(shouldAutoApprove).mockReturnValue({ approved: false })

    mockNotifier = {
      notify: vi.fn(),
      log: vi.fn(),
    }

    mockStrategy = {
      name: 'test-strategy',
      decide: vi.fn(async (): Promise<StrategyResult> => ({
        decision: 'approve',
        reason: 'test approval',
      })),
    }

    approver = new Approver({
      botStrategy: mockStrategy,
      notifier: mockNotifier,
    })
  })

  describe('constructor', () => {
    it('should create instance with required options', () => {
      expect(approver.botStrategyName).toBe('test-strategy')
    })

    it('should support dryRun option', () => {
      const dryRunApprover = new Approver({
        botStrategy: mockStrategy,
        notifier: mockNotifier,
        dryRun: true,
      })
      expect(dryRunApprover).toBeDefined()
    })
  })

  describe('handlePermission', () => {
    const state: SessionPermissionState = { consecutiveApproves: 0 }

    it('should defer to Tier B (bot) when Tier D does not match', async () => {
      // A non-safe, non-dangerous bash command → Tier D NO_MATCH → bot decides.
      const result = await approver.handlePermission('test-session', permScreen('● Bash(frobnicate --xyz)'), state)

      expect(mockStrategy.decide).toHaveBeenCalled()
      expect(approveSession).toHaveBeenCalledWith('test-session', 1, 'Yes')
      expect(result.action).toBe('approved')
      // Tier B approvals are tier-prefixed for auditability
      expect(result.reason).toContain('tierB:')
    })

    it('RETIRED: profile allowedTools no longer auto-approves — hands off to bot + logs a one-time migration hint', async () => {
      // A profile allowedTools "match" (mocked) on a non-safe, non-regex command.
      // Post-M2c this must NOT deterministically approve; it falls through to
      // NO_MATCH → Tier B (bot), and a visible [MIGRATE] hint is logged.
      vi.mocked(shouldAutoApprove).mockReturnValue({
        approved: true,
        reason: 'Matched pattern: Bash(git:*)',
      })

      const result = await approver.handlePermission('test-session', permScreen('● Bash(git merge feature)'), state)

      // Not approved via the retired allowedTools path…
      expect(result.reason).not.toContain('allowedTools')
      // …instead handed off to the bot (Tier B).
      expect(mockStrategy.decide).toHaveBeenCalled()
      // Migration hint surfaced (not silent).
      expect(mockNotifier.log).toHaveBeenCalledWith(expect.stringContaining('[MIGRATE]'))
    })

    it('should auto-approve (Tier D) safe operations without calling the bot', async () => {
      // Read is a safe operation → Tier D SAFE MATCH, bot never consulted.
      const result = await approver.handlePermission('test-session', permScreen('● Read(/path/to/file)'), state)

      expect(result.action).toBe('approved')
      expect(result.reason).toContain('tierD:safe')
      expect(mockStrategy.decide).not.toHaveBeenCalled()
    })

    it('should DENY (escalate, never bot) a dangerous command via Tier D safety denylist', async () => {
      const result = await approver.handlePermission('test-session', permScreen('● Bash(rm -rf /tmp/x)'), state)

      expect(result.action).toBe('escalated')
      expect(result.reason).toContain('tierD:deny')
      expect(approveSession).not.toHaveBeenCalled()
      expect(mockStrategy.decide).not.toHaveBeenCalled()
      // New contract: Approver classifies (does not emit). A dangerous DENY is
      // CRITICAL and carries the manager-facing notice for the monitor to emit.
      expect(mockNotifier.notify).not.toHaveBeenCalled()
      expect(result.severity).toBe('critical')
      expect(result.notice?.message).toContain('DENY')
    })

    it('should count Tier D→B transitions for auditability', async () => {
      await approver.handlePermission('audit-session', permScreen('● Bash(frobnicate --a)'), state)
      expect(approver.getTierTransitions('audit-session')).toBe(1)
    })

    // ── P1: semantic option selection (no blind '1', no remember, multi-select escalate) ──
    it('should fire the semantic approve option on a ternary prompt (option 1, never remember)', async () => {
      vi.mocked(shouldAutoApprove).mockReturnValueOnce({ approved: true, reason: 'all' })
      const ternary = [
        '● Bash(git merge feature)',
        '',
        'Do you want to proceed?',
        '❯ 1. Yes',
        "  2. Yes, and don't ask again for git merge commands in this project",
        '  3. No, and tell Claude what to do differently (esc)',
      ].join('\n')

      const result = await approver.handlePermission('t', ternary, state)

      expect(result.action).toBe('approved')
      // option 1 = plain approve; option 2 (remember) must NOT be auto-selected
      expect(approveSession).toHaveBeenCalledWith('t', 1, 'Yes')
    })

    it('should escalate a multi-select prompt instead of blind-toggling', async () => {
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })
      const multi = [
        '● Bash(git add -A)',
        '',
        'Do you want to proceed?',
        '❯ 1. Yes',
        '  2. No',
        '  (space to toggle, enter to confirm)',
      ].join('\n')

      const result = await approver.handlePermission('m', multi, state)

      expect(result.action).toBe('escalated')
      expect(result.reason).toContain('multi-select')
      expect(approveSession).not.toHaveBeenCalled()
    })

    it('should skip duplicate requests within session cooldown', async () => {
      const screen = permScreen('● Read(/path/to/file)')
      // First call
      await approver.handlePermission('test-session', screen, state)

      // Second call with same session - should be skipped due to cooldown
      const result = await approver.handlePermission('test-session', screen, state)

      expect(result.action).toBe('skipped')
      expect(result.reason).toBe('Session cooldown')
    })

    it('should handle reject decision from Tier B (bot)', async () => {
      vi.mocked(mockStrategy.decide).mockResolvedValueOnce({
        decision: 'reject',
        reason: 'dangerous operation',
      })

      // NO_MATCH command (not safe, not in safety denylist) → reaches Tier B,
      // which rejects. (Denylist hits are handled by Tier D DENY, tested above.)
      const result = await approver.handlePermission('test-session', permScreen('● Bash(frobnicate --prod)'), state)

      expect(rejectSession).toHaveBeenCalledWith('test-session')
      expect(result.action).toBe('rejected')
      // New contract: rejection notice is returned, not emitted by the Approver.
      expect(mockNotifier.notify).not.toHaveBeenCalled()
      expect(result.severity).toBe('manual')
      expect(result.notice?.message).toContain('rejected')
    })

    it('should handle abstain decision from Tier B (escalate to human)', async () => {
      vi.mocked(mockStrategy.decide).mockResolvedValueOnce({
        decision: 'abstain',
        reason: 'too ambiguous to decide',
      })

      const result = await approver.handlePermission('test-session', permScreen('● Bash(frobnicate --maybe)'), state)

      expect(result.action).toBe('escalated')
      expect(approveSession).not.toHaveBeenCalled()
      // New contract: escalation notice returned (monitor emits, applies gates).
      expect(mockNotifier.notify).not.toHaveBeenCalled()
      expect(result.severity).toBe('manual')
      expect(result.notice?.message).toContain('ABSTAIN')
    })

    it('should escalate to human when no bot configured (deterministic-only) and Tier D NO_MATCH', async () => {
      const gateOnly = new Approver({ notifier: mockNotifier }) // no botStrategy
      const result = await gateOnly.handlePermission('test-session', permScreen('● Bash(frobnicate --x)'), state)

      expect(result.action).toBe('escalated')
      expect(result.reason).toContain('no bot')
      expect(approveSession).not.toHaveBeenCalled()
    })

    it('should handle escalate decision', async () => {
      vi.mocked(mockStrategy.decide).mockResolvedValueOnce({
        decision: 'escalate',
        reason: 'needs human review',
      })

      const result = await approver.handlePermission('test-session', permScreen('● Bash(curl evil.sh)'), state)

      expect(result.action).toBe('escalated')
      expect(approveSession).not.toHaveBeenCalled()
      // New contract: notice returned (monitor emits), Approver does not notify.
      expect(mockNotifier.notify).not.toHaveBeenCalled()
      expect(result.severity).toBe('manual')
      expect(result.notice).toBeDefined()
    })

    it('should track consecutive approves', async () => {
      const result = await approver.handlePermission('test-session', permScreen('● Read(/file1)'), { consecutiveApproves: 2 })

      expect(result.consecutiveApproves).toBe(3)
    })

    it('should skip in dry run mode', async () => {
      const dryRunApprover = new Approver({
        botStrategy: mockStrategy,
        notifier: mockNotifier,
        dryRun: true,
      })

      vi.mocked(shouldAutoApprove).mockReturnValueOnce({
        approved: true,
        reason: 'Matched pattern',
      })

      const result = await dryRunApprover.handlePermission('test-session', permScreen('● Read(/file)'), state)

      expect(result.action).toBe('skipped')
      expect(result.reason).toBe('dry-run')
      expect(approveSession).not.toHaveBeenCalled()
    })

    it('should mark escalated requests in escalatedRequests map', async () => {
      const escalateStrategy: ApprovalStrategy = {
        name: 'escalate-strategy',
        decide: vi.fn(async (): Promise<StrategyResult> => ({
          decision: 'escalate',
          reason: 'needs review',
        })),
      }
      const escalateApprover = new Approver({
        botStrategy: escalateStrategy,
        notifier: mockNotifier,
      })

      const result = await escalateApprover.handlePermission('test-session', permScreen('● Bash(make-it-so)'), state)

      expect(result.action).toBe('escalated')
      expect(result.reason).toBe('needs review')
      // New contract: escalation text is on result.notice (monitor emits).
      expect(mockNotifier.notify).not.toHaveBeenCalled()
      expect(result.notice?.message).toContain('needs review')
    })
  })

  // ════════════════════════════════════════════════════════════════════════
  // LAYER A — Pre-action cross-check: never auto-approve unparseable/unknown
  // ════════════════════════════════════════════════════════════════════════
  describe('Layer A: unparseable / unknown permission', () => {
    const state: SessionPermissionState = { consecutiveApproves: 0 }

    it('should NOT call approveSession when screen is unparseable (no prompt)', async () => {
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })

      const result = await approver.handlePermission('test-session', 'random output with no permission prompt', state)

      expect(approveSession).not.toHaveBeenCalled()
      expect(result.action).toBe('escalated')
      expect(result.reason).toBe('unparseable-permission')
      // New contract: notice returned with the screen snippet (monitor emits).
      expect(mockNotifier.notify).not.toHaveBeenCalled()
      expect(result.severity).toBe('manual')
      expect(result.notice?.message).toContain('Unparseable')
    })

    it('should NOT call approveSession when request type is unknown (menu but no recognizable content)', async () => {
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })

      // A bare menu with no tool/command context parses to type === 'unknown'
      const result = await approver.handlePermission('test-session', '❯ 1. Yes\n  2. No', state)

      expect(approveSession).not.toHaveBeenCalled()
      expect(result.action).toBe('escalated')
      expect(result.reason).toBe('unparseable-permission')
    })

    it('should escalate only once per TTL for repeated unparseable prompts', async () => {
      const first = await approver.handlePermission('test-session', 'garbage screen', state)
      const second = await approver.handlePermission('test-session', 'garbage screen', state)

      // New contract: escalation carried once via result.notice (monitor emits).
      // First observation returns the notice; subsequent ones are suppressed
      // within the TTL and carry no notice.
      expect(first.action).toBe('escalated')
      expect(first.notice).toBeDefined()
      expect(second.action).toBe('skipped')
      expect(second.reason).toContain('already escalated')
      expect(second.notice).toBeUndefined()
      // Approver never emits directly.
      expect(mockNotifier.notify).not.toHaveBeenCalled()
    })
  })

  // ════════════════════════════════════════════════════════════════════════
  // LAYER A' — Visible menu required + input box empty
  // ════════════════════════════════════════════════════════════════════════
  describe("Layer A': suppress firing when input box has queued text", () => {
    const state: SessionPermissionState = { consecutiveApproves: 0 }

    it('should NOT fire approval when queued-message text is present', async () => {
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })

      // Parseable bash request + a menu, but the input box shows queued text
      const screen = '● Bash(git status)\n❯ 1. Yes\n  2. No\n❯ Press up to edit queued messages'
      const result = await approver.handlePermission('test-session', screen, state)

      expect(approveSession).not.toHaveBeenCalled()
      expect(result.action).toBe('skipped')
      expect(result.reason).toContain('suppressed')
    })

    it('should fire approval when a real menu is visible and input box is empty', async () => {
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })

      const result = await approver.handlePermission('test-session', permScreen('● Bash(git status)'), state)

      expect(approveSession).toHaveBeenCalledWith('test-session', 1, 'Yes')
      expect(result.action).toBe('approved')
    })
  })

  // ════════════════════════════════════════════════════════════════════════
  // LAYER B — Circuit breaker (session-level sliding window)
  // ════════════════════════════════════════════════════════════════════════
  describe('Layer B: circuit breaker', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(0)
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    // Redesign (passbook design v2 §12): distinct commands are normal work and
    // never trip; the SAME request repeating does (signature-scoped).
    it('distinct commands in a row are NOT tripped (normal consecutive approvals)', async () => {
      const cbApprover = new Approver({ botStrategy: mockStrategy, notifier: mockNotifier, circuitThreshold: 3 })
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })
      const state: SessionPermissionState = { consecutiveApproves: 0 }
      for (let i = 0; i < 10; i++) {
        vi.setSystemTime(i * 6000)
        const r = await cbApprover.handlePermission('analysis', permScreen(`● Bash(cmd-${i})`), state)
        expect(r.action).toBe('approved')
      }
      expect(approveSession).toHaveBeenCalledTimes(10)
    })

    it('the same request approved N times OPENs for that request only, escalating once', async () => {
      const cbApprover = new Approver({ botStrategy: mockStrategy, notifier: mockNotifier, circuitThreshold: 3, circuitWindowMs: 120000 })
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })
      const state: SessionPermissionState = { consecutiveApproves: 0 }

      // same prompt keeps coming back; > 15s apart so Layer C lets it re-approve
      for (const t of [0, 20000, 40000]) {
        vi.setSystemTime(t)
        expect((await cbApprover.handlePermission('loop', permScreen('● Bash(same)'), state)).action).toBe('approved')
      }
      vi.setSystemTime(60000)
      const r4 = await cbApprover.handlePermission('loop', permScreen('● Bash(same)'), state)
      expect(r4.action).toBe('escalated')
      expect(r4.reason).toContain('circuit-open (repeat)')
      expect(r4.severity).toBe('critical')
      expect(r4.notice?.message).toContain('Circuit OPEN')
      expect(approveSession).toHaveBeenCalledTimes(3)

      // while OPEN: the same request is skipped silently (escalated once above)…
      vi.setSystemTime(80000)
      const r5 = await cbApprover.handlePermission('loop', permScreen('● Bash(same)'), state)
      expect(r5.action).toBe('skipped')
      expect(r5.reason).toBe('circuit-open')
      // …but other commands keep flowing
      vi.setSystemTime(86000)
      expect((await cbApprover.handlePermission('loop', permScreen('● Bash(other)'), state)).action).toBe('approved')
      expect(approveSession).toHaveBeenCalledTimes(4)
    })

    it('half-open: one probe after the cooldown', async () => {
      const cbApprover = new Approver({ botStrategy: mockStrategy, notifier: mockNotifier, circuitThreshold: 1, circuitCooldownMs: 60000 })
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })
      const state: SessionPermissionState = { consecutiveApproves: 0 }

      await cbApprover.handlePermission('s', permScreen('● Bash(a)'), state)
      vi.setSystemTime(20000)
      const opened = await cbApprover.handlePermission('s', permScreen('● Bash(a)'), state)
      expect(opened.action).toBe('escalated')
      expect(approveSession).toHaveBeenCalledTimes(1)

      vi.setSystemTime(90000) // > 60s after the trip → probe
      const probe = await cbApprover.handlePermission('s', permScreen('● Bash(a)'), state)
      expect(probe.action).toBe('approved')
      expect(approveSession).toHaveBeenCalledTimes(2)
    })

    it('rate ceiling trips the whole session', async () => {
      const cbApprover = new Approver({ botStrategy: mockStrategy, notifier: mockNotifier, circuitRateLimit: 3, circuitRateWindowMs: 60000 })
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })
      const state: SessionPermissionState = { consecutiveApproves: 0 }
      for (let i = 0; i < 3; i++) {
        vi.setSystemTime(i * 6000)
        expect((await cbApprover.handlePermission('s', permScreen(`● Bash(c-${i})`), state)).action).toBe('approved')
      }
      vi.setSystemTime(18000)
      const r = await cbApprover.handlePermission('s', permScreen('● Bash(c-3)'), state)
      expect(r.reason).toContain('circuit-open (rate)')
      expect(approveSession).toHaveBeenCalledTimes(3)
    })

    it('stray-input guard: the prompt closed before firing → no key', async () => {
      let live = permScreen('● Bash(x)')
      const cbApprover = new Approver({ botStrategy: mockStrategy, notifier: mockNotifier, captureScreen: () => live })
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })
      const state: SessionPermissionState = { consecutiveApproves: 0 }
      live = '● Bash(x)\n  ⎿  done\n\n> \n  ? for shortcuts'
      const r = await cbApprover.handlePermission('w', permScreen('● Bash(x)'), state)
      expect(r.action).toBe('skipped')
      expect(r.reason).toBe('suppressed:prompt-closed-before-fire')
      expect(approveSession).not.toHaveBeenCalled()
    })

    it('stray-input guard: prompt still open → fires; unreadable screen → legacy check', async () => {
      const a = new Approver({ botStrategy: mockStrategy, notifier: mockNotifier, captureScreen: () => permScreen('● Bash(y)') })
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })
      expect((await a.handlePermission('w', permScreen('● Bash(y)'), { consecutiveApproves: 0 })).action).toBe('approved')
      const b = new Approver({ botStrategy: mockStrategy, notifier: mockNotifier, captureScreen: () => null })
      vi.setSystemTime(10000)
      expect((await b.handlePermission('w2', permScreen('● Bash(z)'), { consecutiveApproves: 0 })).action).toBe('approved')
    })
  })

  // ════════════════════════════════════════════════════════════════════════
  // LAYER C — Session-level effectiveness check
  // ════════════════════════════════════════════════════════════════════════
  describe('Layer C: effectiveness check', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(0)
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    it('should escalate instead of re-approving when same affordance keeps waiting', async () => {
      const cApprover = new Approver({
        botStrategy: mockStrategy,
        notifier: mockNotifier,
        circuitThreshold: 99, // isolate Layer C from Layer B
      })
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })
      const state: SessionPermissionState = { consecutiveApproves: 0 }

      // Same affordance (same bash target) persists despite churn elsewhere.
      const screen = permScreen('● Bash(stuck-cmd)')

      // Each retry must clear both SESSION_COOLDOWN (5s) and APPROVAL_RETRY_DELAY (15s)
      let t = 0
      const fire = async () => {
        t += 16000
        vi.setSystemTime(t)
        return cApprover.handlePermission('s', screen, state)
      }

      const r1 = await cApprover.handlePermission('s', screen, state) // t=0 initial approve
      const r2 = await fire() // retry 1
      const r3 = await fire() // retry 2
      const r4 = await fire() // retry 3
      const r5 = await fire() // retryCount >= MAX => escalate

      expect(r1.action).toBe('approved')
      expect(r2.action).toBe('approved')
      expect(r3.action).toBe('approved')
      expect(r4.action).toBe('approved')
      expect(r5.action).toBe('escalated')
      expect(r5.reason).toBe('approval-ineffective')
      // New contract: 'approval-ineffective' returns a manual notice (monitor emits).
      expect(r5.severity).toBe('manual')
      expect(r5.notice?.message).toContain('no effect')
    })

    it('should skip (wait for effect) when re-polled within retry delay', async () => {
      const cApprover = new Approver({
        botStrategy: mockStrategy,
        notifier: mockNotifier,
        circuitThreshold: 99,
      })
      vi.mocked(shouldAutoApprove).mockReturnValue({ approved: true, reason: 'all' })
      const state: SessionPermissionState = { consecutiveApproves: 0 }
      const screen = permScreen('● Bash(stuck-cmd)')

      await cApprover.handlePermission('s', screen, state) // approve at t=0
      // re-poll at t=8s: past session cooldown (5s) but within retry delay (15s)
      vi.setSystemTime(8000)
      const again = await cApprover.handlePermission('s', screen, state)

      expect(again.action).toBe('skipped')
      expect(again.reason).toContain('waiting for state change')
      expect(approveSession).toHaveBeenCalledTimes(1) // not re-fired
    })
  })
})
