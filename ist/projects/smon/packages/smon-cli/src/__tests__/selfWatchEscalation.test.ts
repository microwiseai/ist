import { describe, it, expect } from 'vitest'
import { createSelfWatchEscalator, needsSelfWatchEscalation, promptIdentity, isValidEscalateTo } from '../cli/selfWatchEscalation.js'
import { createApproveOnlyHandler } from '../cli/approveOnlyHandler.js'
import type { ApprovalHandler, ApprovalResult } from '@ist/smon-core'

const rule = '─'.repeat(60)
const dialog = (cmd: string) => [rule, ' Bash command', '', `   ${cmd}`, '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ''].join('\n')
const BLOCK = { action: 'skipped' as const, reason: 'manager-guard:block:imessenger-key-undecidable' }

function harness(escalateTo: string | null = null) {
  const sent: Array<{ target: string; line: string }> = []
  const logs: string[] = []
  const esc = createSelfWatchEscalator({
    escalateTo,
    send: async (target, line) => { sent.push({ target, line }); return { status: 'delivered' } },
    formatLine: (session, message) => ({ line: `[smon] ESCALATE ${session}: ${message.split('\n')[0]}`, key: message.split('\n')[0] }),
    log: (m) => logs.push(m),
  })
  return { esc, sent, logs }
}

describe('B2 (2026-10-24): self-watch escalation', () => {
  it('which results escalate: guard blocks and approver escalations; not approved / plain skips', () => {
    expect(needsSelfWatchEscalation(BLOCK)).toBe(true)
    expect(needsSelfWatchEscalation({ action: 'skipped', reason: 'manager-guard:block:imessenger-key-force' })).toBe(true)
    expect(needsSelfWatchEscalation({ action: 'escalated', reason: 'tierD:no-match' })).toBe(true)
    expect(needsSelfWatchEscalation({ action: 'approved', reason: 'x' })).toBe(false)
    expect(needsSelfWatchEscalation({ action: 'skipped', reason: 'Already escalated (waiting for manual handling)' })).toBe(false)
    expect(needsSelfWatchEscalation({ action: 'skipped', reason: 'bot-decision-discarded' })).toBe(false)
  })

  it('unset selfWatchEscalateTo → the manager itself; set → that session', () => {
    const a = harness()
    a.esc.onResult('smon-mgr', dialog('imessenger key w 1 2>&1'), BLOCK, 'imessenger key w 1 2>&1')
    expect(a.sent.map((x) => x.target)).toEqual(['smon-mgr'])
    expect(a.sent[0].line).toContain('imessenger-key-undecidable')
    const b = harness('general-mgr')
    b.esc.onResult('smon-mgr', dialog('x'), BLOCK)
    expect(b.sent.map((x) => x.target)).toEqual(['general-mgr'])
  })

  it('once per prompt: re-calls on the same prompt are not re-sent; a new prompt or reset escalates again', () => {
    const h = harness()
    const s1 = dialog('imessenger key w 1 2>&1 | tail -1')
    for (let i = 0; i < 5; i++) h.esc.onResult('m', s1, BLOCK)
    expect(h.sent).toHaveLength(1)
    h.esc.onResult('m', dialog('imessenger key w 2'), BLOCK)
    expect(h.sent).toHaveLength(2)
    h.esc.reset('m')
    h.esc.onResult('m', dialog('imessenger key w 2'), BLOCK)
    expect(h.sent).toHaveLength(3)
  })

  it('promptIdentity ignores whitespace churn; isValidEscalateTo is a literal session name', () => {
    expect(promptIdentity(dialog('a  b'))).toBe(promptIdentity(dialog('a b')))
    expect(promptIdentity(dialog('a'))).not.toBe(promptIdentity(dialog('b')))
    expect(isValidEscalateTo('general2-mgr')).toBe(true)
    for (const bad of ['', 'a b', '$X', 'x;y', 3]) expect(isValidEscalateTo(bad)).toBe(false)
  })
})

describe('approve-only handler + escalate hook', () => {
  const inner = (r: Omit<ApprovalResult, 'consecutiveApproves'>): ApprovalHandler => ({
    async handlePermission() { return { consecutiveApproves: 0, ...r } },
  })

  it('self-watch: non-approved → escalate hook called, result still a silent skip for the monitor', async () => {
    const calls: string[] = []
    const h = createApproveOnlyHandler(inner(BLOCK), () => {}, (s, _scr, r) => calls.push(`${s}:${r.reason}`))
    const r = await h.handlePermission('m', 'screen', { consecutiveApproves: 0 } as any)
    expect(r.action).toBe('skipped')
    expect(r.reason).toBe('approve-only:skipped:manager-guard:block:imessenger-key-undecidable')
    expect(calls).toEqual(['m:manager-guard:block:imessenger-key-undecidable'])
  })

  it('safe prompts are still auto-approved (hook not called); worker approve-only (no hook) stays silent', async () => {
    const calls: string[] = []
    const ok = createApproveOnlyHandler(inner({ action: 'approved', reason: 'rule' }), () => {}, () => calls.push('x'))
    expect((await ok.handlePermission('m', 's', { consecutiveApproves: 0 } as any)).action).toBe('approved')
    expect(calls).toEqual([])
    const logs: string[] = []
    const worker = createApproveOnlyHandler(inner(BLOCK), (m) => logs.push(m))
    expect((await worker.handlePermission('w', 's', { consecutiveApproves: 0 } as any)).action).toBe('skipped')
    expect(logs[0]).toContain('nobody notified')
  })

  it('a throwing hook never breaks the handler', async () => {
    const h = createApproveOnlyHandler(inner(BLOCK), () => {}, () => { throw new Error('boom') })
    expect((await h.handlePermission('m', 's', { consecutiveApproves: 0 } as any)).action).toBe('skipped')
  })
})
