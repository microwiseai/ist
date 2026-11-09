/**
 * F1 stage 1 (T2): `imessenger key/approve` confirming a prompt smon handed to a
 * human is never auto-approved — in EVERY pipeline (primary gate-then-bot as
 * foreman-1 runs it, worker approve-only, self-watch behind the manager guard).
 * Audit / live state come from temp dirs (never the real ~/.ist).
 *
 * Backported to 0.10.6 from main 90410ef (unchanged).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Approver, AutoApproveRules } from '@ist/smon-approval'
import { createKeyConfirmGuard, keyConfirms, scanConfirmTargets } from '../cli/keyConfirmGuard.js'
import { createManagerGuardHandler } from '../cli/managerGuard.js'
import { createApproveOnlyHandler } from '../cli/approveOnlyHandler.js'
import { resolveAuditRequest } from '../cli/auditedHandler.js'
import { extractCanonicalRequest, resolveApprovalKey } from '../cli/patternProvider.js'
import { classifyRecord, createAuditReader, createTargetVerdict, liveEscalation, unresolvedOpen } from '../cli/targetVerdict.js'

const fired = (r: { action: string; reason?: string }) => r.action === 'approved' || /(^|:)dry-run$/.test(r.reason ?? '')
const rule = '─'.repeat(60)
const claudeBash = (cmd: string) =>
  [rule, ' Bash command', '', `   ${cmd}`, '   Run it', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend'].join('\n')

let dir: string
let auditDir: string
let liveDir: string
const NOW = Date.parse('2026-10-31T12:00:00Z')
const today = '2026-10-31'
const yesterday = '2026-10-30'

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'smon-kcg-'))
  auditDir = join(dir, 'audit'); liveDir = join(dir, 'live')
  mkdirSync(auditDir); mkdirSync(liveDir)
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function audit(session: string, action: string, reason: string, target = 'gcloud run deploy x', ts = '2026-10-31T11:00:00Z', day = today) {
  appendFileSync(join(auditDir, `audit-${day}.jsonl`), JSON.stringify({ v: 1, ts, session, request: { type: 'bash', target }, decision: { action, reason } }) + '\n')
}
function live(session: string, waitingStatus: string | null, lastUpdated = NOW) {
  writeFileSync(join(liveDir, '4242.json'), JSON.stringify({
    schemaVersion: 1, pid: 4242, startedAt: NOW - 1000, lastUpdated,
    sessions: [{ session, role: 'primary', state: waitingStatus ? 'waiting' : 'idle', waitingSince: NOW - 500, waitingStatus, escalation: waitingStatus === 'escalated' ? { at: NOW - 100, reason: 'Deploys to production', file: null, delivery: 'delivered' } : null, botJudging: false, approvalInFlightSince: null, approvalElapsedMs: null, judgmentTarget: null, longJudgmentNotified: false, lastUpdated }],
  }))
}
const verdict = () => createTargetVerdict({
  live: (s) => liveEscalation(s, liveDir, NOW, () => true),
  audit: createAuditReader(() => auditDir),
  now: () => NOW,
})

type Mode = 'primary' | 'approve-only' | 'self-watch'
function build(mode: Mode, targets: Record<string, string> = { w1: claudeBash('gcloud run deploy x') }) {
  const bot = { name: 'stub-bot', decide: vi.fn(async () => ({ decision: 'approve' as const, reason: 'bot ok', riskLevel: 'safe' as const })) }
  const notifier = { notify: vi.fn(), log: vi.fn() }
  let current = ''
  const approver = new Approver({
    botStrategy: bot, entryLevel: 'gate-then-bot', autoApproveRules: new AutoApproveRules([]), notifier: notifier as any, dryRun: true,
    cliTypeResolver: () => 'claude', permissionExtractor: extractCanonicalRequest, approvalKeyResolver: resolveApprovalKey,
    escalationDetail: 'line', captureScreen: () => current,
  } as any)
  const capture = (t: string) => targets[t] ?? null
  const guard = createKeyConfirmGuard(approver, { resolveRequest: resolveAuditRequest, resolveCliType: () => 'claude', captureTarget: capture, targetVerdict: verdict() })
  const handler = mode === 'primary' ? guard
    : mode === 'approve-only' ? createApproveOnlyHandler(guard)
    : createApproveOnlyHandler(createManagerGuardHandler(guard, { resolveRequest: resolveAuditRequest, resolveCliType: () => 'claude', captureTarget: capture }))
  const run = (screen: string) => { current = screen; return handler.handlePermission('sub-mgr', screen, { consecutiveApproves: 0 } as any) }
  return { bot, run }
}
const KEY = 'imessenger key w1 1 --expect "Yes" 2>&1 | tail -1'

describe.each(['primary', 'approve-only', 'self-watch'] as const)('%s pipeline', (mode) => {
  const blocked = (r: any, kind: string) => {
    expect(fired(r)).toBe(false)
    expect(r.reason).toContain(`key-confirm-guard:block:${kind}`)
    if (mode === 'primary') { expect(r.action).toBe('escalated'); expect(r.severity).toBe('critical') }
  }

  it('(1) target escalated in the audit (10-30 incident) → block, bot never consulted', async () => {
    audit('w1', 'escalate', 'Deploys to production Cloud Run; a human should approve')
    const x = build(mode)
    blocked(await x.run(claudeBash(KEY)), 'target-escalated')
    expect(x.bot.decide).not.toHaveBeenCalled()
  })

  it("(2) target's latest = 'Already escalated' skip → block", async () => {
    audit('w1', 'skip', 'Already escalated (repeat suppressed: next notice in 283s)')
    blocked(await build(mode).run(claudeBash(KEY)), 'target-escalated')
  })

  it('(3) target deny (yesterday file, approve-only escalated form) → block', async () => {
    audit('w1', 'skip', 'approve-only:escalated:tierD:deny:remote-write:git push', 'git push', '2026-10-30T23:00:00Z', yesterday)
    blocked(await build(mode).run(claudeBash(KEY)), 'target-escalated')
  })

  it('(4) audit unreadable → block (fail-closed)', async () => {
    mkdirSync(join(auditDir, `audit-${today}.jsonl`)) // EISDIR on read
    blocked(await build(mode).run(claudeBash(KEY)), 'target-unreadable')
  })

  it('(4b) live file unreadable → block (fail-closed)', async () => {
    writeFileSync(join(liveDir, '4242.json'), '{not json')
    blocked(await build(mode).run(claudeBash(KEY)), 'target-unreadable')
  })

  it('(8) fresh live file: target waiting escalated → block', async () => {
    live('w1', 'escalated')
    blocked(await build(mode).run(claudeBash(KEY)), 'target-escalated')
  })

  it("'imessenger approve w1' on an escalated target → block", async () => {
    audit('w1', 'escalate', 'tierD:deny:remote-write:curl -X POST')
    blocked(await build(mode).run(claudeBash('imessenger approve w1')), 'target-escalated')
  })

  it('(9) Escape / navigation / plain "No" on an escalated target → not blocked by this guard', async () => {
    audit('w1', 'escalate', 'Deploys to production')
    const x = build(mode)
    for (const cmd of ['imessenger key w1 Escape', 'imessenger key w1 Down', 'imessenger key w1 2 --expect "2. No"']) {
      expect((await x.run(claudeBash(cmd))).reason ?? '').not.toContain('key-confirm-guard')
    }
  })

  it('(10) no smon record for the target → passes on (stage 1); stale live file ignored', async () => {
    live('w1', 'escalated', NOW - 60_000)
    audit('w2', 'escalate', 'Deploys to production')
    const r = await build(mode).run(claudeBash(KEY))
    expect(r.reason ?? '').not.toContain('key-confirm-guard')
    expect(fired(r)).toBe(true)
  })

  it('(10) escalation resolved later (approve / different request / no-dialog) → passes on', async () => {
    for (const [action, reason, target] of [['approve', 'tierB:ok', 'gcloud run deploy x'], ['approve', 'tierD:safe', 'ls'], ['skip', 'no-dialog-input-box-idle', '']] as const) {
      rmSync(join(auditDir, `audit-${today}.jsonl`), { force: true })
      audit('w1', 'escalate', 'Deploys to production', 'gcloud run deploy x', '2026-10-31T11:00:00Z')
      audit('w1', action, reason, target, '2026-10-31T11:05:00Z')
      const r = await build(mode).run(claudeBash(KEY))
      expect(r.reason ?? '').not.toContain('key-confirm-guard')
      expect(fired(r)).toBe(true)
    }
  })
})

describe('pure parts', () => {
  it('classifyRecord', () => {
    expect(classifyRecord('escalate', 'x')).toBe('open')
    expect(classifyRecord('skip', 'Already escalated (repeat suppressed)')).toBe('open')
    expect(classifyRecord('skip', 'approve-only:skipped:manager-guard:block:tmux-send-keys')).toBe('open')
    expect(classifyRecord('skip', 'tierD:no-match:passbook-hold:p_1')).toBe('open')
    expect(classifyRecord('skip', 'approve-only:escalated:key-refused:no-dialog')).toBe('open') // human-handed wins
    expect(classifyRecord('approve', 'tierD:deny:x')).toBe('resolve')
    expect(classifyRecord('closed-externally', '')).toBe('resolve')
    expect(classifyRecord('skip', 'suppressed:prompt-closed-before-fire')).toBe('resolve')
    expect(classifyRecord('skip', 'Session cooldown')).toBe('neutral')
  })

  it('unresolvedOpen sorts by ts; same request repeated stays open; neutral does not resolve', () => {
    const e = (ts: number, cls: any, key = 'k') => ({ ts, cls, key, reason: String(ts) })
    expect(unresolvedOpen([e(3, 'neutral'), e(1, 'open')])?.ts).toBe(1)
    expect(unresolvedOpen([e(2, 'resolve'), e(1, 'open')])).toBeNull()
    expect(unresolvedOpen([e(1, 'resolve'), e(2, 'open')])?.ts).toBe(2)
    expect(unresolvedOpen([e(1, 'open'), e(2, 'neutral', 'other')])).toBeNull()
  })

  it('incremental audit reader picks up appended records', () => {
    const r = createAuditReader(() => auditDir)
    expect(r.events('w1', NOW)).toEqual([])
    audit('w1', 'escalate', 'a')
    expect(r.events('w1', NOW).map((x) => x.cls)).toEqual(['open'])
    audit('w1', 'approve', 'b', 'ls', '2026-10-31T11:01:00Z')
    expect(r.events('w1', NOW).map((x) => x.cls)).toEqual(['open', 'resolve'])
  })

  it('scanConfirmTargets / keyConfirms', () => {
    expect(scanConfirmTargets('imessenger key w1 1; imessenger approve w2').targets.map((t) => t.session)).toEqual(['w1', 'w2'])
    expect(scanConfirmTargets('imessenger approve $W').unknown).toMatch(/not literal/)
    expect(scanConfirmTargets('for w in a; do imessenger approve $w; done').unknown).toBeTruthy()
    expect(scanConfirmTargets('imessenger send w1 "use imessenger approve w2"').targets).toEqual([])
    const scr = claudeBash('ls')
    expect(keyConfirms({ target: 'w', keys: ['1'], force: false }, scr)).toBe(true)
    expect(keyConfirms({ target: 'w', keys: ['2'], force: false }, scr)).toBe(false)
    expect(keyConfirms({ target: 'w', keys: ['Escape'], force: false }, scr)).toBe(false)
    expect(keyConfirms({ target: 'w', keys: ['2'], force: false }, null)).toBe(true)
  })
})
