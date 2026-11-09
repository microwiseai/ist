/**
 * Existing watch approval path (role both, workers) with the REAL published
 * @ist/smon-approval Approver — configured the way watch.ts builds it — must
 * behave as before the passbook work: rule / SAFE matches fire the approve key,
 * DENY escalates, NO_MATCH goes to the bot, notify-only never fires.
 * dry-run: reaching the key fire is the observable "would approve" (the real
 * fire is `imessenger approve` / approve-key via KeySender).
 */
import { describe, it, expect, vi, beforeAll } from 'vitest'
import { Approver, AutoApproveRules } from '@ist/smon-approval'
import { registerPatternProvider } from '@ist/sbot'
import { createPatternProvider, extractCanonicalRequest, resolveApprovalKey } from '../cli/patternProvider.js'

/** dry-run Approver returns { action: 'skipped', reason: 'dry-run' } exactly where it would send the key. */
const fired = (r: { action: string; reason?: string }) => r.action === 'approved' || /(^|:)dry-run$/.test(r.reason ?? '')
const rule = '─'.repeat(60)
const claudeBash = (cmd: string) =>
  [rule, ' Bash command', '', `   ${cmd}`, '   Run it', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend'].join('\n')
const codexExec = (cmd: string) =>
  ['Would you like to run the following command?', '', `  $ ${cmd}`, '', '› 1. Yes, proceed (y)',
    "  2. Yes, and don't ask again for commands that start with `x` (p)", '  3. No, and tell Codex what to do differently (esc)', '',
    'Press enter to confirm or esc to cancel'].join('\n')

function worker(cliType: 'claude' | 'codex', opts: { notifyOnly?: boolean } = {}) {
  const bot = { name: 'stub-bot', decide: vi.fn(async () => ({ decision: 'approve' as const, reason: 'bot ok', riskLevel: 'safe' as const })) }
  const notifier = { notify: vi.fn(), log: vi.fn() }
  const approver = new Approver({
    botStrategy: bot,
    entryLevel: 'gate-then-bot',
    autoApproveRules: new AutoApproveRules(['^git (status|log|diff)\\b', '^npm test\\b']),
    notifier: notifier as any,
    dryRun: true,
    cliTypeResolver: () => cliType,
    permissionExtractor: extractCanonicalRequest,
    approvalKeyResolver: resolveApprovalKey,
    escalationDetail: 'line',
    captureScreen: () => current, // pre-fire re-check sees the same prompt — never real tmux
    ...(opts.notifyOnly ? { notifyOnly: () => true, notifyOnlyAtFire: () => true } : {}),
  } as any)
  let current = ''
  return { bot, notifier, run: (screen: string) => { current = screen; return approver.handlePermission('w1', screen, { consecutiveApproves: 0 } as any) } }
}

beforeAll(async () => {
  const p = await createPatternProvider('codex')
  registerPatternProvider('codex', p!)
})

describe('legacy watch approval path (published smon-approval)', () => {
  it('claude: rule match fires the approve key, bot not asked', async () => {
    const w = worker('claude')
    expect(fired(await w.run(claudeBash('git status')))).toBe(true)
    expect(w.notifier.log.mock.calls.flat().join('\n')).toMatch(/Would auto-approve \(tierD:rule:/)
    expect(w.bot.decide).not.toHaveBeenCalled()
  })

  it('claude: built-in SAFE fires', async () => {
    expect(fired(await worker('claude').run(claudeBash('ls -la')))).toBe(true)
  })

  it('claude: DENY escalates, bot not asked', async () => {
    const w = worker('claude')
    const r = await w.run(claudeBash('sudo rm -rf /etc'))
    expect(fired(r)).toBe(false)
    expect(r.action).toBe('escalated')
    expect(w.bot.decide).not.toHaveBeenCalled()
  })

  it('claude: NO_MATCH → bot approves → fires', async () => {
    const w = worker('claude')
    expect(fired(await w.run(claudeBash('make build')))).toBe(true)
    expect(w.bot.decide).toHaveBeenCalledTimes(1)
  })

  it('codex: rule match fires via the adapter key', async () => {
    const w = worker('codex')
    expect(fired(await w.run(codexExec('git status')))).toBe(true)
    expect(w.bot.decide).not.toHaveBeenCalled()
  })

  it('notify-only: never fires', async () => {
    const r = await worker('claude', { notifyOnly: true }).run(claudeBash('git status'))
    expect(fired(r)).toBe(false)
  })
})
