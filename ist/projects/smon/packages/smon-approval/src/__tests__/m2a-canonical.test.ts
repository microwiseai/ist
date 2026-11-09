import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Approver, NotificationSender } from '../approver.js'

// Mock the firing actions so no real tmux/imessenger is invoked.
vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  approveWithKey: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
}))
// allowedTools stays "not approved" so ONLY autoApproveRules / safety decide.
vi.mock('../allowedTools.js', () => ({
  shouldAutoApprove: vi.fn(() => ({ approved: false })),
}))

import { approveSession, approveWithKey } from '../actions.js'
import { AutoApproveRules } from '../autoApproveRules.js'

// Stand-in for smon-cli's adapter-backed resolveApprovalKey: codex 'yes' = 'y',
// raw key, no Enter.
const codexKeyResolver = (cliType: string) =>
  cliType === 'codex' ? { keys: 'y', sendEnter: false, named: false } : null

// A real codex "run command?" screen. The Claude-oriented sbot extractor cannot
// parse this (no ❯, "Would you like to run"), so pre-M2a it escalated as
// type:'unknown'. The injected permissionExtractor supplies the canonical target.
const CODEX_EXEC_UI = [
  'Would you like to run the following command?',
  '',
  '  $ npm run build',
  '',
  '› 1. Yes, proceed (y)',
  '  3. No, and tell Codex what to do differently (esc)',
  '',
  'Press enter to confirm or esc to cancel',
].join('\n')

// Stand-in for smon-cli's adapter-backed extractCanonicalRequest.
const codexExtractor = (cliType: string, screen: string) =>
  cliType === 'codex' && /Would you like to run/.test(screen)
    ? { kind: 'exec', target: 'npm run build' }
    : null

describe('M2a canonical-target auto-approve (codex)', () => {
  let notifier: NotificationSender
  beforeEach(() => {
    vi.clearAllMocks()
    notifier = { notify: vi.fn(), log: vi.fn() }
  })

  it('auto-approves a codex exec command by firing the adapter key (M2a-1+2+3)', async () => {
    // Full path: canonical target → Tier D MATCH → adapter 'yes' key delivered
    // via approveWithKey (raw 'y', no Enter), NOT the Claude number-menu path.
    const approver = new Approver({
      notifier,
      autoApproveRules: new AutoApproveRules(['npm run build']),
      requireVisibleMenu: false,
      cliTypeResolver: () => 'codex',
      permissionExtractor: codexExtractor,
      approvalKeyResolver: codexKeyResolver,
    })
    const res = await approver.handlePermission('codex-sess', CODEX_EXEC_UI, {
      consecutiveApproves: 0,
    })
    expect(res.action).toBe('approved')
    expect(approveWithKey).toHaveBeenCalledWith('codex-sess', {
      keys: 'y',
      sendEnter: false,
      named: false,
    })
    // The legacy Claude number-menu path must NOT be used for codex.
    expect(approveSession).not.toHaveBeenCalled()
  })

  it('falls back to the legacy path (no adapter key) → codex escalates safely', async () => {
    // approvalKeyResolver returns null (e.g. canFire=false) → Claude option
    // resolver runs, cannot parse the codex '›' menu → escalate, fire nothing.
    const approver = new Approver({
      notifier,
      autoApproveRules: new AutoApproveRules(['npm run build']),
      requireVisibleMenu: false,
      cliTypeResolver: () => 'codex',
      permissionExtractor: codexExtractor,
      approvalKeyResolver: () => null,
    })
    const res = await approver.handlePermission('codex-sess', CODEX_EXEC_UI, {
      consecutiveApproves: 0,
    })
    expect(res.reason).not.toBe('unparseable-permission') // Tier D MATCH was reached
    expect(approveWithKey).not.toHaveBeenCalled()
    expect(approveSession).not.toHaveBeenCalled()
  })

  it('escalates the same codex prompt when no permissionExtractor is supplied (backward compat)', async () => {
    const approver = new Approver({
      notifier,
      autoApproveRules: new AutoApproveRules(['npm run build']),
      requireVisibleMenu: false,
      cliTypeResolver: () => 'codex',
      // no permissionExtractor → unparseable → escalate, never approve
    })
    const res = await approver.handlePermission('codex-sess', CODEX_EXEC_UI, {
      consecutiveApproves: 0,
    })
    expect(res.action).toBe('escalated')
    expect(approveSession).not.toHaveBeenCalled()
  })

  it('safety DENY overrides an autoApproveRule on the extracted codex target', async () => {
    const approver = new Approver({
      notifier,
      // Even though the rule would match, the safety denylist must win.
      autoApproveRules: new AutoApproveRules(['rm -rf /']),
      requireVisibleMenu: false,
      cliTypeResolver: () => 'codex',
      permissionExtractor: () => ({ kind: 'exec', target: 'rm -rf /' }),
      approvalKeyResolver: codexKeyResolver, // must NOT fire on a DENY
    })
    const res = await approver.handlePermission('codex-sess', CODEX_EXEC_UI, {
      consecutiveApproves: 0,
    })
    expect(res.action).toBe('escalated')
    expect(approveWithKey).not.toHaveBeenCalled()
    expect(approveSession).not.toHaveBeenCalled()
  })
})
