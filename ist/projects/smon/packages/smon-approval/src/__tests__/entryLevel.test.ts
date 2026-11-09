import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Approver, NotificationSender, SessionPermissionState, EntryLevel } from '../approver.js'
import type { ApprovalStrategy, ApprovalResult as StrategyResult } from '@ist/sbot'

// Mock actions so firing an approval/rejection never touches tmux.
vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  approveWithKey: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
}))

// Mock allowedTools (RETIRED path) so the migration hint never fires.
vi.mock('../allowedTools.js', () => ({
  shouldAutoApprove: vi.fn(() => ({ approved: false })),
}))

import { approveSession, rejectSession } from '../actions.js'
import { shouldAutoApprove } from '../allowedTools.js'

/**
 * A realistic, parseable permission prompt WITH a visible menu (Layer A' needs
 * a visible menu + empty input box). The header drives the Tier D verdict:
 *   SAFE     → `git status`   (safety allowlist → MATCH)
 *   DENY     → `rm -rf /`     (safety denylist  → DENY)
 *   NO_MATCH → `frobnicate …` (ambiguous        → NO_MATCH → bot)
 */
function permScreen(command: string): string {
  return `● Bash(${command})\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No`
}

const SAFE = permScreen('git status')
const DENY = permScreen('rm -rf /')
const NO_MATCH = permScreen('frobnicate --xyz')

const state: SessionPermissionState = { consecutiveApproves: 0 }

/** Build an Approver at a given entry level with a controllable bot. */
function makeApprover(entryLevel: EntryLevel, botDecision?: StrategyResult['decision']) {
  const notifier: NotificationSender = { notify: vi.fn(), log: vi.fn() }
  const decide = vi.fn(async (): Promise<StrategyResult> => ({
    decision: botDecision ?? 'approve',
    reason: `bot:${botDecision ?? 'approve'}`,
  }))
  const botStrategy: ApprovalStrategy = { name: 'test-bot', decide }
  const approver = new Approver({ botStrategy, entryLevel, notifier })
  return { approver, decide, notifier }
}

describe('WS3 3-level entry tier', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(shouldAutoApprove).mockReturnValue({ approved: false })
  })

  describe('universal hard-guard: denylist pre-blocks the bot at every level', () => {
    for (const level of ['gate-only', 'gate-then-bot', 'bot-first'] as EntryLevel[]) {
      it(`${level}: DENY escalates CRITICAL and never calls the bot`, async () => {
        const { approver, decide } = makeApprover(level, 'approve')
        const r = await approver.handlePermission('s', DENY, state)
        expect(r.action).toBe('escalated')
        expect(r.severity).toBe('critical')
        expect(r.reason).toContain('tierD:deny')
        // Bot is pre-blocked — zero calls even in bot-first.
        expect(decide).not.toHaveBeenCalled()
        expect(approveSession).not.toHaveBeenCalled()
      })
    }
  })

  describe('humanOnly NO_MATCH (sensitive path) bypasses the bot at every level', () => {
    const SENSITIVE = permScreen('cat ~/.npmrc')
    for (const level of ['gate-only', 'gate-then-bot', 'bot-first'] as EntryLevel[]) {
      it(`${level}: escalates manual, bot 0 calls, no approval`, async () => {
        const { approver, decide } = makeApprover(level, 'approve')
        const r = await approver.handlePermission('s', SENSITIVE, state)
        expect(r.action).toBe('escalated')
        expect(r.severity).toBe('manual')
        expect(r.reason).toContain('sensitive-path')
        expect(r.reason).toContain('human only')
        expect(decide).not.toHaveBeenCalled()
        expect(approveSession).not.toHaveBeenCalled()
      })
    }

    // Owner 2026-10-09 ("sbot by default"): with a bot, an unparseable but
    // readable command goes to the bot; dangerous / uninterpretable ones
    // (executing heredoc, eval, truncated …) stay human only (FP 1001 d).
    for (const level of ['gate-then-bot', 'bot-first'] as EntryLevel[]) {
      it(`${level}: unparseable command → bot decides`, async () => {
        const { approver, decide } = makeApprover(level, 'escalate')
        await approver.handlePermission('s', permScreen('x=$(frobnicate --xyz) && echo $x'), state)
        expect(decide).toHaveBeenCalledTimes(1)
      })
      // 0.6.6: eval itself goes to the bot; executed code naming a credential path stays human-only
      it(`${level}: eval naming ~/.ssh → human only, bot 0 calls`, async () => {
        const { approver, decide } = makeApprover(level, 'approve')
        const r = await approver.handlePermission('s', permScreen('x=$(frobnicate --xyz) && eval "cat ~/.ssh/id_rsa"'), state)
        expect(r.action).toBe('escalated')
        expect(r.reason).toContain('human only')
        expect(decide).not.toHaveBeenCalled()
      })
    }
    it('gate-only: unparseable command → human, bot 0 calls (legacy routing)', async () => {
      const { approver, decide } = makeApprover('gate-only', 'approve')
      const r = await approver.handlePermission('s', permScreen('x=$(frobnicate --xyz) && echo $x'), state)
      expect(r.action).toBe('escalated')
      expect(r.reason).toContain('unparseable')
      expect(decide).not.toHaveBeenCalled()
    })
  })

  describe('L1 gate-only', () => {
    it('SAFE → auto-approve, bot 0 calls', async () => {
      const { approver, decide } = makeApprover('gate-only', 'approve')
      const r = await approver.handlePermission('s', SAFE, state)
      expect(r.action).toBe('approved')
      expect(decide).not.toHaveBeenCalled()
      expect(approveSession).toHaveBeenCalledWith('s', 1, 'Yes')
    })

    it('NO_MATCH → escalate to human, bot 0 calls (even with a bot configured)', async () => {
      const { approver, decide } = makeApprover('gate-only', 'approve')
      const r = await approver.handlePermission('s', NO_MATCH, state)
      expect(r.action).toBe('escalated')
      expect(r.severity).toBe('manual')
      expect(r.reason).toContain('gate-only')
      expect(decide).not.toHaveBeenCalled()
      expect(approveSession).not.toHaveBeenCalled()
    })
  })

  describe('L2 gate-then-bot (default)', () => {
    it('defaults to gate-then-bot when entryLevel is omitted', async () => {
      const notifier: NotificationSender = { notify: vi.fn(), log: vi.fn() }
      const decide = vi.fn(async (): Promise<StrategyResult> => ({ decision: 'approve', reason: 'x' }))
      const approver = new Approver({ botStrategy: { name: 'b', decide }, notifier })
      // NO_MATCH must reach the bot under the default level.
      await approver.handlePermission('s', NO_MATCH, state)
      expect(decide).toHaveBeenCalledTimes(1)
    })

    it('SAFE → auto-approve WITHOUT calling the bot (Tier D short-circuits)', async () => {
      const { approver, decide } = makeApprover('gate-then-bot', 'approve')
      const r = await approver.handlePermission('s', SAFE, state)
      expect(r.action).toBe('approved')
      expect(decide).not.toHaveBeenCalled()
    })

    it('NO_MATCH + bot approve → approved via Tier B, bot 1 call', async () => {
      const { approver, decide } = makeApprover('gate-then-bot', 'approve')
      const r = await approver.handlePermission('s', NO_MATCH, state)
      expect(r.action).toBe('approved')
      expect(r.reason).toContain('tierB:')
      expect(decide).toHaveBeenCalledTimes(1)
      expect(approveSession).toHaveBeenCalledWith('s', 1, 'Yes')
    })

    it('NO_MATCH + bot escalate → escalated, bot 1 call', async () => {
      const { approver, decide } = makeApprover('gate-then-bot', 'escalate')
      const r = await approver.handlePermission('s', NO_MATCH, state)
      expect(r.action).toBe('escalated')
      expect(decide).toHaveBeenCalledTimes(1)
    })

    it('NO_MATCH + bot reject → rejected, bot 1 call', async () => {
      const { approver, decide } = makeApprover('gate-then-bot', 'reject')
      const r = await approver.handlePermission('s', NO_MATCH, state)
      expect(r.action).toBe('rejected')
      expect(rejectSession).toHaveBeenCalledWith('s')
      expect(decide).toHaveBeenCalledTimes(1)
    })
  })

  describe('L3 bot-first', () => {
    it('SAFE → bot IS routed first (differentiator vs L1/L2); approve → approved', async () => {
      const { approver, decide } = makeApprover('bot-first', 'approve')
      const r = await approver.handlePermission('s', SAFE, state)
      expect(decide).toHaveBeenCalledTimes(1) // bot runs even for a SAFE command
      expect(r.action).toBe('approved')
      expect(r.reason).toContain('tierB:')
      expect(approveSession).toHaveBeenCalledWith('s', 1, 'Yes')
    })

    it('NO_MATCH + bot approve → approved, bot 1 call', async () => {
      const { approver, decide } = makeApprover('bot-first', 'approve')
      const r = await approver.handlePermission('s', NO_MATCH, state)
      expect(decide).toHaveBeenCalledTimes(1)
      expect(r.action).toBe('approved')
    })

    it('bot abstain on a SAFE command → falls back to Tier D MATCH (deterministic approve), bot 1 call', async () => {
      const { approver, decide } = makeApprover('bot-first', 'abstain')
      const r = await approver.handlePermission('s', SAFE, state)
      expect(decide).toHaveBeenCalledTimes(1) // bot consulted once, then abstains
      expect(r.action).toBe('approved') // Tier D SAFE fallback fires
      expect(approveSession).toHaveBeenCalledWith('s', 1, 'Yes')
    })

    it('bot abstain on NO_MATCH → escalate to human, no second bot pass', async () => {
      const { approver, decide } = makeApprover('bot-first', 'abstain')
      const r = await approver.handlePermission('s', NO_MATCH, state)
      expect(decide).toHaveBeenCalledTimes(1)
      expect(r.action).toBe('escalated')
      expect(r.reason).toContain('abstain')
      expect(approveSession).not.toHaveBeenCalled()
    })

    it('bot escalate → escalated (bot decision honored)', async () => {
      const { approver, decide } = makeApprover('bot-first', 'escalate')
      const r = await approver.handlePermission('s', SAFE, state)
      expect(decide).toHaveBeenCalledTimes(1)
      expect(r.action).toBe('escalated')
    })

    // Low1: matrix completeness — L3 reject path.
    it('bot reject → rejected (matrix completeness)', async () => {
      const { approver, decide } = makeApprover('bot-first', 'reject')
      const r = await approver.handlePermission('s', SAFE, state)
      expect(decide).toHaveBeenCalledTimes(1)
      expect(r.action).toBe('rejected')
      expect(rejectSession).toHaveBeenCalledWith('s')
      expect(approveSession).not.toHaveBeenCalled()
    })
  })

  // ══════════════════════════════════════════════════════════════════════
  // M2(a) — circuit breaker interaction under L3. The Layer B sliding-window
  // circuit lives at the firing stage (performApproval), so it must convert a
  // bot-approve into an escalate once the threshold is reached, even though the
  // bot was consulted first (bot-first).
  // ══════════════════════════════════════════════════════════════════════
  describe('L3 × circuit breaker (Layer B firing-stage hard-guard)', () => {
    it('a bot-approve is converted to a CRITICAL escalate once the threshold is reached', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-08-12T00:00:00Z'))
      try {
        const notifier: NotificationSender = { notify: vi.fn(), log: vi.fn() }
        const decide = vi.fn(async (): Promise<StrategyResult> => ({ decision: 'approve', reason: 'ok' }))
        const approver = new Approver({
          botStrategy: { name: 'test-bot', decide },
          entryLevel: 'bot-first',
          notifier,
          // redesigned breaker (design v2 §12): distinct requests count only
          // toward the session rate ceiling — set it to 2 here.
          circuitRateLimit: 2,
          circuitRateWindowMs: 30_000,
        })
        // Three DISTINCT requests, each >5s apart (past SESSION_COOLDOWN) but
        // within the 30s window. Distinct targets also reset Layer C so the
        // "waiting for effect" gate never intervenes.
        const r1 = await approver.handlePermission('s', permScreen('git status'), state)
        expect(r1.action).toBe('approved')

        vi.setSystemTime(new Date('2026-08-12T00:00:06Z'))
        const r2 = await approver.handlePermission('s', permScreen('git diff'), state)
        expect(r2.action).toBe('approved')

        vi.setSystemTime(new Date('2026-08-12T00:00:12Z'))
        const r3 = await approver.handlePermission('s', permScreen('git log'), state)
        // window now holds 2 fired approvals (>= threshold 2) → circuit trips.
        expect(r3.action).toBe('escalated')
        expect(r3.severity).toBe('critical')
        expect(r3.reason).toContain('circuit-open')

        // Bot was consulted on ALL three (L3 routes before Tier D), but only the
        // first two actually fired a key — the third was blocked by the circuit.
        expect(decide).toHaveBeenCalledTimes(3)
        expect(approveSession).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })
  })

  // ══════════════════════════════════════════════════════════════════════
  // M2(b) — visible-menu (Layer A') absence under L3. NOTE: the upstream
  // detector only parses a permission request when an actionable menu is
  // present, so a screen that PARSES but reports `no-visible-menu` at the fire
  // stage is not realistically constructible. We therefore cover the two real
  // "menu absent / not fireable" shapes:
  //   (1) no actionable menu at all → escalates at Layer A, bot NOT routed;
  //   (2) menu present but NOT safe to fire (queued input) → the Layer A'
  //       firing guard suppresses the key even after a bot-approve.
  // ══════════════════════════════════════════════════════════════════════
  describe('L3 × Layer A/A\' visible-menu guards', () => {
    it('a screen with no actionable menu escalates at Layer A — bot is NOT routed', async () => {
      const { approver, decide } = makeApprover('bot-first', 'approve')
      // Parses to null (no menu) → Layer A unparseable escalate, before the L3
      // bot pre-route can run.
      const noMenu = '● Bash(frobnicate --xyz)\n\nrunning command, please wait'
      const r = await approver.handlePermission('s', noMenu, state)
      expect(r.action).toBe('escalated')
      expect(r.reason).toContain('unparseable')
      expect(decide).not.toHaveBeenCalled()
      expect(approveSession).not.toHaveBeenCalled()
    })

    it("Layer A' firing guard suppresses the key even after a bot-approve (queued input present)", async () => {
      const { approver, decide } = makeApprover('bot-first', 'approve')
      // Parseable request WITH a menu, but the input box holds queued text →
      // canFireApproval is not-ok. The bot approves (L3 routes it first), yet the
      // firing hard-guard must still block the actual keystroke.
      const queued = '● Bash(git status)\n❯ 1. Yes\n  2. No\n❯ Press up to edit queued messages'
      const r = await approver.handlePermission('s', queued, state)
      expect(decide).toHaveBeenCalledTimes(1) // bot consulted under L3
      expect(approveSession).not.toHaveBeenCalled() // but no key fired
      expect(r.action).toBe('skipped')
      expect(r.reason).toContain('suppressed')
    })
  })

  // ══════════════════════════════════════════════════════════════════════
  // M1 — bot fault fail-safe (runBot try/catch). A throwing/timing-out bot must
  // degrade to a HUMAN escalate, never tear down handlePermission and never
  // fall through to a deterministic auto-approve.
  // ══════════════════════════════════════════════════════════════════════
  describe('M1 bot fail-safe (runBot try/catch)', () => {
    it('L3: bot throws on a SAFE command → escalate to human, NO Tier D auto-approve', async () => {
      const notifier: NotificationSender = { notify: vi.fn(), log: vi.fn() }
      const decide = vi.fn(async (): Promise<StrategyResult> => { throw new Error('llm timeout') })
      const approver = new Approver({ botStrategy: { name: 'test-bot', decide }, entryLevel: 'bot-first', notifier })
      // SAFE would auto-approve under Tier D, but a bot fault must NOT silently
      // fall back to approve — it escalates to a human instead.
      const r = await approver.handlePermission('s', SAFE, state)
      expect(r.action).toBe('escalated')
      expect(approveSession).not.toHaveBeenCalled()
      expect(notifier.log).toHaveBeenCalledWith(expect.stringContaining('threw/timed out'))
    })

    it('L2: bot throws on NO_MATCH → escalate (fail-safe, unchanged behaviour)', async () => {
      const notifier: NotificationSender = { notify: vi.fn(), log: vi.fn() }
      const decide = vi.fn(async (): Promise<StrategyResult> => { throw new Error('boom') })
      const approver = new Approver({ botStrategy: { name: 'test-bot', decide }, entryLevel: 'gate-then-bot', notifier })
      const r = await approver.handlePermission('s', NO_MATCH, state)
      expect(r.action).toBe('escalated')
      expect(approveSession).not.toHaveBeenCalled()
    })
  })
})
