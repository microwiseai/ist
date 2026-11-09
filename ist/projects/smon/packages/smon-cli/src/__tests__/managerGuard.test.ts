/**
 * Self-watched manager: real Approver (gate-then-bot, dry-run) behind the
 * manager guard + approve-only swallow — the exact handler chain watch.ts
 * builds for --self-watch. Claude AND codex manager screens (CLI-neutral).
 *
 * Owner decision 2026-10-09 (decision-guard-crew-1009, correction 20:10): every
 * imessenger / isesh command is judged normally whatever the caller–target
 * relation; only `imessenger key` choosing a persistent/exit/unresolvable option on
 * the target's screen, deprecated `imessenger approve <S> N` (N ≥ 2) and
 * `tmux send-keys` are blocked.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest'
import * as approval from '@ist/smon-approval'
import { Approver, AutoApproveRules } from '@ist/smon-approval'
import { createManagerGuardHandler, judgeBlocked, matchBlockedText, blockedSegment, stripWrappers } from '../cli/managerGuard.js'
import { createApproveOnlyHandler } from '../cli/approveOnlyHandler.js'
import { resolveAuditRequest } from '../cli/auditedHandler.js'
import { registerPatternProvider } from '@ist/sbot'
import { createPatternProvider, extractCanonicalRequest, resolveApprovalKey } from '../cli/patternProvider.js'

/** Unparseable → bot routing ships in smon-approval > 0.5.0 (routeUnparseable). */
const BOT_ROUTING = typeof (approval as Record<string, unknown>).routeUnparseable === 'function'
/** dry-run Approver: reaching the key fire = would approve. */
const fired = (r: { action: string; reason?: string }) =>
  r.action === 'approved' || /(^|:)dry-run$/.test(r.reason ?? '')

const rule = '─'.repeat(60)
const claudeBash = (cmd: string) =>
  [rule, ' Bash command', '', `   ${cmd}`, '   Run it', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend'].join('\n')
const codexExec = (cmd: string) =>
  [
    'Would you like to run the following command?', '', `  $ ${cmd}`, '',
    '› 1. Yes, proceed (y)',
    "  2. Yes, and don't ask again for commands that start with `x` (p)",
    '  3. No, and tell Codex what to do differently (esc)', '',
    'Press enter to confirm or esc to cancel',
  ].join('\n')

function build(cliType: 'claude' | 'codex', rules: string[] = ['^ilogsession\\b', '^grep\\b'], targets: Record<string, string> = {}) {
  const bot = { name: 'stub-bot', decide: vi.fn(async () => ({ decision: 'approve' as const, reason: 'bot ok', riskLevel: 'safe' as const })) }
  const notifier = { notify: vi.fn(), log: vi.fn() }
  let current = ''
  const approver = new Approver({
    botStrategy: bot,
    entryLevel: 'gate-then-bot',
    autoApproveRules: new AutoApproveRules(rules),
    notifier: notifier as any,
    dryRun: true,
    cliTypeResolver: () => cliType,
    permissionExtractor: extractCanonicalRequest,
    approvalKeyResolver: resolveApprovalKey,
    escalationDetail: 'line',
    captureScreen: () => current, // pre-fire re-check sees the same prompt — never real tmux
  } as any)
  const handler = createApproveOnlyHandler(
    createManagerGuardHandler(approver, { resolveRequest: resolveAuditRequest, resolveCliType: () => cliType, captureTarget: (t) => targets[t] ?? null }),
  )
  const run = (caller: string, screen: string) => { current = screen; return handler.handlePermission(caller, screen, { consecutiveApproves: 0 } as any) }
  return { bot, notifier, run }
}

beforeAll(async () => {
  const p = await createPatternProvider('codex')
  registerPatternProvider('codex', p!)
})

// ─── pure ───────────────────────────────────────────────────────────────────

describe('judgeBlocked', () => {
  it.each([
    // blocked
    ['imessenger approve smon-mgr-a-cli 2', 'imessenger-approve-option'],
    ['imessenger approve smon-mgr-a-cli 3', 'imessenger-approve-option'],
    ['imessenger --quiet approve w1 02', 'imessenger-approve-option'],
    ['timeout 5 imessenger approve w1 2', 'imessenger-approve-option'],
    ['imessenger send w1 "ok" && imessenger approve w1 2', 'imessenger-approve-option'],
    ['for w in a b; do imessenger approve $w 2; done', 'imessenger-approve-option'], // unsegmentable → regex
    ['tmux send-keys -t ist--w1 y Enter', 'tmux-send-keys'],
    ['tmux -L x send -t w y', 'tmux-send-keys'],
    ['ls; tmux send-keys -t w Enter', 'tmux-send-keys'],
    // passes the guard (normal judgement)
    ['imessenger approve smon-mgr', null],
    ['imessenger approve smon-mgr 1', null],
    ['imessenger approve-key w1 y', null],
    ['imessenger approve-key w1 p', null],
    ['imessenger cancel w1', null],
    ['imessenger send w1 "please run: imessenger approve w2 2 and tmux send-keys -t x y"', null], // message text is data
    ['imessenger list', null],
    ['isesh start w9 -p tda-worker', null],
    ['isesh state set smon.notifyOnly true --session w1', null],
    ['for w in a b; do imessenger approve $w; done', null],
    ['git status', null],
  ])('%s → %s', (cmd, want) => {
    expect(judgeBlocked(cmd)).toBe(want)
  })

  it('helpers', () => {
    expect(matchBlockedText('imessenger approve x 10')).toBe('imessenger-approve-option')
    expect(matchBlockedText('imessenger approve x 1')).toBeNull()
    expect(blockedSegment(['nice', '-n', '3', 'imessenger', 'approve', 'x', '2'])).toBe('imessenger-approve-option')
    expect(stripWrappers(['A=1', 'timeout', '-s', 'KILL', '5', 'env', '-i', 'B=2', 'command', 'imessenger'])).toEqual(['imessenger'])
  })
})

// ─── handler chain ──────────────────────────────────────────────────────────

describe('guard in the self-watch chain (real Approver)', () => {
  it('unrelated session: imessenger send / approve → normal judgement → auto-approved by the rule', async () => {
    const x = build('claude', ['^imessenger '])
    expect(fired(await x.run('other-mgr', claudeBash('imessenger send smon-mgr-a-cli "hi"')))).toBe(true)
    expect(fired(await x.run('other-mgr', claudeBash('imessenger approve smon-mgr-a-cli')))).toBe(true)
    expect(fired(await x.run('general-mgr', claudeBash('imessenger approve smon-mgr')))).toBe(true)
    expect(x.bot.decide).not.toHaveBeenCalled()
  })

  it('imessenger without any rule → approved by the gate (smon-approval >= 0.6.4 built-in fleet pass), no human, no bot', async () => {
    const x = build('claude', [])
    expect(fired(await x.run('other-mgr', claudeBash('imessenger cancel w1')))).toBe(true)
    expect(x.bot.decide).not.toHaveBeenCalled()
  })

  it("'imessenger approve T 2' → block (rule and bot never consulted)", async () => {
    const x = build('claude', ['^imessenger '])
    const r = await x.run('smon-mgr', claudeBash('imessenger approve smon-mgr-a-cli 2'))
    expect(fired(r)).toBe(false)
    expect(r.reason).toMatch(/manager-guard:block:imessenger-approve-option/)
    expect(x.bot.decide).not.toHaveBeenCalled()
  })

  it("'imessenger key T 1' (target option 1 = Yes) → normal judgement → auto-approved", async () => {
    const x = build('claude', ['^imessenger '], { w1: claudeBash('ls') })
    const r = await x.run('smon-mgr', claudeBash('imessenger key w1 1 --expect "Yes"'))
    expect(fired(r)).toBe(true)
  })

  it("'imessenger key T 2' where option 2 = \"don't ask again\" (codex target) → block", async () => {
    const x = build('claude', ['^imessenger '], { w1: codexExec('ls') })
    const r = await x.run('smon-mgr', claudeBash('imessenger key w1 2'))
    expect(r.reason).toMatch(/manager-guard:block:imessenger-key-persistent/)
    expect(x.bot.decide).not.toHaveBeenCalled()
  })

  it("'imessenger key T 2' where option 2 = No (number carries no meaning) → guard passes it to normal judgement", async () => {
    const x = build('claude', ['^imessenger '], { w1: claudeBash('ls') })
    const r = await x.run('smon-mgr', claudeBash('imessenger key w1 2'))
    // The guard does not block it; the inner smon-approval gate (>= 0.6.11-dev)
    // independently holds `key <S> N>=2` / focus moves for the human.
    expect(r.reason ?? '').not.toMatch(/manager-guard/)
    expect(fired(r)).toBe(false)
    expect(x.bot.decide).not.toHaveBeenCalled()
  })

  it("'imessenger key T 1' with target screen not captured → block (undecidable)", async () => {
    const x = build('claude', ['^imessenger '])
    const r = await x.run('smon-mgr', claudeBash('imessenger key w1 1'))
    expect(r.reason).toMatch(/manager-guard:block:imessenger-key-undecidable/)
  })

  it("'tmux send-keys' → block", async () => {
    const x = build('claude', ['^tmux '])
    const r = await x.run('smon-mgr', claudeBash('tmux send-keys -t ist--smon-mgr-a-cli y Enter'))
    expect(r.reason).toMatch(/manager-guard:block:tmux-send-keys/)
    expect(x.bot.decide).not.toHaveBeenCalled()
  })
})

describe.each(['claude', 'codex'] as const)('self-watched %s manager', (cli) => {
  const screen = cli === 'claude' ? claudeBash : codexExec

  it("'ilogsession tail X | grep y' → auto-approved by the rules (no bot)", async () => {
    const { bot, run } = build(cli)
    const r = await run('mgr', screen('ilogsession tail w1 | grep y'))
    expect(fired(r)).toBe(true)
    expect(bot.decide).not.toHaveBeenCalled()
  })

  it("'imessenger approve w 2' → blocked (bot never consulted, nothing notified)", async () => {
    const { bot, notifier, run } = build(cli)
    const r = await run('mgr', screen('imessenger approve w1 2'))
    expect(r.action).toBe('skipped')
    expect(r.reason).toMatch(/manager-guard:block:imessenger-approve-option/)
    expect(bot.decide).not.toHaveBeenCalled()
    expect(notifier.notify).not.toHaveBeenCalled()
  })

  it("'imessenger approve w' → not guarded; the gate approves it (built-in imessenger fleet pass)", async () => {
    const { bot, run } = build(cli)
    const r = await run('mgr', screen('imessenger approve w1'))
    expect(r.reason ?? '').not.toMatch(/manager-guard/)
    expect(fired(r)).toBe(true)
    expect(bot.decide).not.toHaveBeenCalled()
  })

  it.runIf(BOT_ROUTING)("'for w in a b; do ilogsession tail $w; done' → decided by the bot", async () => {
    const { bot, run } = build(cli)
    const r = await run('mgr', screen('for w in a b; do ilogsession tail $w; done'))
    expect(bot.decide).toHaveBeenCalledTimes(1)
    if (cli === 'claude') {
      expect(fired(r)).toBe(true)
    } else {
      // Known smon-approval gap (unchanged since 0.3.0, promptSelection.ts): a BOT
      // approve picks the option with the Claude-oriented option parser, not the
      // adapter key, so on a codex screen it fails SAFE to a human — never a wrong
      // key. Rule (Tier D) approvals on codex do fire (test above). Goes away with
      // the v2 Responder (passbook design §3A.5).
      expect(fired(r)).toBe(false)
      expect(r.reason).toBe('approve-only:escalated:no plain-approve option present')
    }
  })

  it.runIf(BOT_ROUTING)('bot escalates → swallowed (prompt left on screen, manager not notified)', async () => {
    const { bot, notifier, run } = build(cli)
    bot.decide.mockResolvedValueOnce({ decision: 'escalate' as any, reason: 'unsure', riskLevel: 'moderate' as any })
    const r = await run('mgr', screen('for w in a b; do ilogsession tail $w; done'))
    expect(r.action).toBe('skipped')
    expect(r.reason).toMatch(/^approve-only:/)
    void notifier // watch.ts gives this pipeline a dry-run notifier: nothing is sent
  })
})
