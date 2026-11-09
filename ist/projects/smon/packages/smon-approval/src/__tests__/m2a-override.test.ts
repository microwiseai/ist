import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock firing + allowedTools (only autoApproveRules/safety decide).
vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  approveWithKey: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
}))
vi.mock('../allowedTools.js', () => ({
  shouldAutoApprove: vi.fn(() => ({ approved: false })),
}))
// Override sbot's Claude-oriented detectPermissionRequest to reproduce the real
// integration gap: for a codex screen it returns a *bogus, non-'unknown'* bash
// request (grabbing "Environment: local" as the command). Everything else real.
vi.mock('@ist/sbot', async (importActual) => {
  const actual = await importActual<typeof import('@ist/sbot')>()
  return { ...actual, detectPermissionRequest: vi.fn() }
})

import { Approver, NotificationSender } from '../approver.js'
import { approveWithKey, approveSession } from '../actions.js'
import { detectPermissionRequest } from '@ist/sbot'
import { AutoApproveRules } from '../autoApproveRules.js'

const BOGUS_CLAUDE_PARSE = {
  type: 'bash' as const,
  action: 'execute',
  target: 'Environment: local', // the mis-extracted noise line
  fullMatch: 'recovered-menu-command',
  isQuestion: true,
}

describe('M2a-1 override: adapter canonical target beats Claude mis-parse (codex)', () => {
  let notifier: NotificationSender
  beforeEach(() => {
    vi.clearAllMocks()
    notifier = { notify: vi.fn(), log: vi.fn() }
  })

  it('auto-approves using the ADAPTER canonical target even when the Claude parser returns a bogus non-unknown request', async () => {
    vi.mocked(detectPermissionRequest).mockReturnValue(BOGUS_CLAUDE_PARSE as any)

    const approver = new Approver({
      notifier,
      autoApproveRules: new AutoApproveRules(['^echo ']), // matches the REAL command only
      requireVisibleMenu: false,
      cliTypeResolver: () => 'codex',
      // adapter extraction yields the correct command line
      permissionExtractor: (cliType) =>
        cliType === 'codex' ? { kind: 'exec', target: 'echo hello-A' } : null,
      approvalKeyResolver: () => ({ keys: 'y', sendEnter: false, named: false }),
    })

    const res = await approver.handlePermission('codex-sess', 'CODEX SCREEN', {
      consecutiveApproves: 0,
    })

    // If the bogus 'Environment: local' target had reached Tier D, '^echo ' would
    // NOT match → escalate. Approval proves the adapter canonical overrode it.
    expect(res.action).toBe('approved')
    expect(approveWithKey).toHaveBeenCalledWith('codex-sess', {
      keys: 'y',
      sendEnter: false,
      named: false,
    })
    expect(approveSession).not.toHaveBeenCalled()
  })

  it('claude sessions keep the Claude parse (adapter extractor NOT preferred)', async () => {
    // A valid claude parse whose target matches the rule → approve via legacy path.
    vi.mocked(detectPermissionRequest).mockReturnValue({
      type: 'bash',
      action: 'execute',
      target: 'echo claude-cmd',
      fullMatch: 'x',
      isQuestion: true,
    } as any)

    const extractor = vi.fn(() => ({ kind: 'exec', target: 'SHOULD-NOT-BE-USED' }))
    const approver = new Approver({
      notifier,
      autoApproveRules: new AutoApproveRules(['^echo ']),
      requireVisibleMenu: false,
      cliTypeResolver: () => 'claude',
      permissionExtractor: extractor as any,
    })
    const res = await approver.handlePermission('claude-sess', 'CLAUDE SCREEN\n❯ 1. Yes\n  2. No', {
      consecutiveApproves: 0,
    })
    // Claude path used (rule matches 'echo claude-cmd') → approved; extractor never consulted.
    expect(res.action).toBe('approved')
    expect(extractor).not.toHaveBeenCalled()
  })
})
