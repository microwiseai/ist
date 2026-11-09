/**
 * The 40s waiting safety net must carry the same "reason line + screen block"
 * format as Approver escalations when a screenDetailFormatter is injected, and
 * keep the legacy one-liner (never break) when it is absent or throws.
 */
import { describe, it, expect, vi } from 'vitest'
import type { ApprovalHandler } from '../monitor.js'

vi.mock('child_process', () => ({ execSync: vi.fn(() => ''), spawn: vi.fn(() => ({ unref() {} })) }))
vi.mock('@ist/messenger-inbox', () => ({ InboxProcessor: class { start() {} stop() {} } }))
vi.mock('@ist/connection-config', () => ({
  getDetectionServer: vi.fn(() => 'http://localhost:3456'),
  getLoggedInUserId: vi.fn(() => 'test-user'),
}))
vi.mock('@ist/detector-client', () => ({
  DetectionClient: class {
    isConnected = true
    onStatus() { return () => {} }
    onConnect() {}
    onDisconnect() {}
    onError() {}
    getStatus() { return undefined }
    async connect() {}
    disconnect() {}
  },
}))

import { SessionMonitor, promptIdentitySig } from '../monitor.js'

const SCREEN = `● Bash(npm run build)
────────────────────────────────────────
 Bash command
   npm run build
 Do you want to proceed?
 ❯ 1. Yes
   2. No
 Esc to cancel · Tab to amend`

// Approver answers "approve-failed" → not handled → safety net path.
const handler: ApprovalHandler = {
  handlePermission: vi.fn(async () => ({ action: 'skipped' as const, reason: 'approve-failed', consecutiveApproves: 0 })),
}

async function runSafetyNet(formatter?: (r: string, s: string) => string) {
  const m = new SessionMonitor(['w'], { notifySession: 'mgr', approvalHandler: handler, screenDetailFormatter: formatter })
  const notify = vi.spyOn((m as any).notifier, 'notify').mockImplementation(() => {})
  vi.spyOn((m as any).notifier, 'log').mockImplementation(() => {})
  const info = (m as any).sessions.get('w')
  info.waitingSince = Date.now() - 45_000
  info.curIdentity = promptIdentitySig(SCREEN) // this prompt has been on screen 45s too
  info.curIdentitySince = info.waitingSince
  info.escalationReason = 'tierD:no-match'
  await (m as any).handleWaiting('w', info, SCREEN)
  return notify
}

describe('safety-net alert format', () => {
  it('without a formatter → legacy one-liner', async () => {
    const notify = await runSafetyNet()
    expect(notify).toHaveBeenCalledTimes(1)
    const msg = notify.mock.calls[0][2] as string
    expect(msg).toMatch(/^Waiting for 45s: tierD:no-match \| /)
    expect(msg.includes('\n')).toBe(false)
  })

  it('with a formatter → reason line + formatter screen block', async () => {
    const fmt = vi.fn((r: string, s: string) => `${r}\n──── screen ────\n${s}`)
    const notify = await runSafetyNet(fmt)
    expect(fmt).toHaveBeenCalledWith('Waiting for 45s: tierD:no-match', SCREEN)
    const msg = notify.mock.calls[0][2] as string
    expect(msg.split('\n')[0]).toBe('Waiting for 45s: tierD:no-match')
    expect(msg).toContain(' Esc to cancel · Tab to amend')
  })

  it('formatter throws → legacy message, alert still sent', async () => {
    const notify = await runSafetyNet(() => { throw new Error('boom') })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][2]).toMatch(/^Waiting for 45s: tierD:no-match \| /)
  })
})

describe('notify-only wiring', () => {
  it('inbox processor is ALWAYS guarded (prompt check for every session; notify-only when a policy is given)', async () => {
    const { GuardedInboxProcessor } = await import('../inboxGuard.js')
    const guarded = new SessionMonitor(['w'], { notifySession: 'mgr', notifyOnly: () => true })
    const plain = new SessionMonitor(['w'], { notifySession: 'mgr' })
    expect((guarded as any).inboxProcessor).toBeInstanceOf(GuardedInboxProcessor)
    expect((plain as any).inboxProcessor).toBeInstanceOf(GuardedInboxProcessor)
  })
})
