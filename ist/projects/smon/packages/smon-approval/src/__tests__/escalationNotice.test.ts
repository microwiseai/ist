import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { Approver, NotificationSender, SessionPermissionState, EntryLevel } from '../approver.js'
import type { EscalationDetailMode } from '../escalationDetail.js'
import type { ApprovalStrategy, ApprovalResult as StrategyResult } from '@ist/sbot'

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  approveWithKey: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
}))
vi.mock('../allowedTools.js', () => ({
  shouldAutoApprove: vi.fn(() => ({ approved: false })),
}))

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
// Real 2.1.156 capture of a NO_MATCH command (`e2e-notacmd-xyz --run`).
const REAL_NO_MATCH = readFileSync(join(FX, 'claude-ternary-prompt-2.1.156.txt'), 'utf8')

function dialog(command: string): string {
  return [
    '● Bash(' + command + ')',
    '  ⎿  Waiting…',
    '',
    '─'.repeat(120),
    ' Bash command',
    '',
    '   ' + command,
    '   Describe it',
    '',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. No',
    '',
    ' Esc to cancel · Tab to amend',
  ].join('\n')
}

const state: SessionPermissionState = { consecutiveApproves: 0 }

function make(
  mode: EscalationDetailMode | undefined,
  entryLevel: EntryLevel = 'gate-only',
  bot?: StrategyResult['decision'] | 'throw',
  structured?: StrategyResult['structured']
) {
  const notifier: NotificationSender = { notify: vi.fn(), log: vi.fn() }
  const botStrategy: ApprovalStrategy | undefined = bot
    ? {
        name: 'test-bot',
        decide: vi.fn(async (): Promise<StrategyResult> => {
          if (bot === 'throw') throw new Error('boom')
          return { decision: bot, reason: `bot said ${bot}`, ...(structured ? { structured } : {}) }
        }),
      }
    : undefined
  return new Approver({ notifier, entryLevel, botStrategy, ...(mode ? { escalationDetail: mode } : {}) })
}

/** Assert the default ('prompt') layout: reason, target, delimited question block. */
function expectPromptLayout(msg: string, reasonRe: RegExp, target: string) {
  const lines = msg.split('\n')
  expect(lines[0]).toMatch(reasonRe)
  expect(lines[1]).toBe(`target: ${target}`)
  expect(lines[2]).toBe('──────── screen: prompt ────────')
  expect(lines[3]).toBe(' Bash command')
  expect(msg).toContain(' Esc to cancel · Tab to amend')
  expect(msg).not.toContain('Waiting…') // transcript above the dialog is excluded
}

describe('escalation notices carry the question screen (default = prompt)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('default mode is prompt', () => {
    expect(make(undefined).escalationDetailMode).toBe('prompt')
  })

  it('NO_MATCH (gate-only) on a real capture', async () => {
    const r = await make(undefined).handlePermission('s', REAL_NO_MATCH, state)
    expect(r.action).toBe('escalated')
    const msg = r.notice!.message
    expect(msg.split('\n')[0]).toBe('bash:execute — no deterministic match (entry level: gate-only); manual check needed.')
    expect(msg.split('\n')[1]).toBe('target: e2e-notacmd-xyz --run')
    expect(msg).toContain('──────── screen: prompt ────────\n Bash command')
    expect(msg).toContain('2. Yes, and don’t ask again for: e2e-notacmd-xyz *')
    expect(msg).not.toContain('Welcome back')
  })

  it('DENY', async () => {
    const r = await make(undefined).handlePermission('s', dialog('rm -rf /'), state)
    expect(r.severity).toBe('critical')
    expectPromptLayout(r.notice!.message, /^bash:execute — DENY \(safety\): /, 'rm -rf /')
  })

  it('bot-first abstain + no match', async () => {
    const r = await make(undefined, 'bot-first', 'abstain').handlePermission('s', dialog('frobnicate --x'), state)
    expectPromptLayout(r.notice!.message, /bot abstained and no deterministic match/, 'frobnicate --x')
  })

  it('L2 bot abstain / escalate / bot error', async () => {
    for (const d of ['abstain', 'escalate', 'throw'] as const) {
      const r = await make(undefined, 'gate-then-bot', d).handlePermission('s', dialog('frobnicate --x'), state)
      expect(r.action).toBe('escalated')
      expectPromptLayout(r.notice!.message, d === 'abstain' ? /— ABSTAIN: / : /— escalate: /, 'frobnicate --x')
    }
  })

  it('bot reject', async () => {
    const r = await make(undefined, 'gate-then-bot', 'reject').handlePermission('s', dialog('frobnicate --x'), state)
    expect(r.action).toBe('rejected')
    expectPromptLayout(r.notice!.message, /rejected — bot said reject/, 'frobnicate --x')
  })

  it('unexpected bot decision', async () => {
    const r = await make(undefined, 'gate-then-bot', 'weird' as never).handlePermission('s', dialog('frobnicate --x'), state)
    expectPromptLayout(r.notice!.message, /unexpected decision: weird/, 'frobnicate --x')
  })

  // (a `select` of the plain approve now goes through the approval key — see
  //  botSelectNoResponder.test.ts; other rich kinds still need a responder)
  it('rich response without a responder', async () => {
    const r = await make(undefined, 'gate-then-bot', 'approve', { kind: 'text', text: 'use the other file' } as never)
      .handlePermission('s', dialog('frobnicate --x'), state)
    expect(r.reason).toBe('rich-response:no-responder')
    const lines = r.notice!.message.split('\n')
    expect(lines[0]).toMatch(/^text response but no responder configured/)
    expect(lines[1]).toBe('──────── screen: prompt ────────') // no request in scope → no target line
  })

  it('unparseable prompt → full question block (no 120-char cut, no 10-line cap)', async () => {
    const longOpt = 'Option ' + 'q'.repeat(200)
    const screen = ['old', '─'.repeat(80), ' ☐ Pick one', '', ...Array.from({ length: 14 }, (_, i) => `  ${i + 1}. ${longOpt}`), '', 'Enter to select · Esc to cancel'].join('\n')
    const r = await make(undefined).handlePermission('s', screen, state)
    expect(r.reason).toBe('unparseable-permission')
    const msg = r.notice!.message
    expect(msg.split('\n')[0]).toMatch(/^Unparseable\/unknown permission prompt/)
    expect(msg).toContain('──────── screen: prompt ────────\n ☐ Pick one')
    expect(msg).toContain(`14. ${longOpt}`)
    expect(msg).not.toContain('old')
  })

  it("'line' mode keeps the legacy one-line notices", async () => {
    const r = await make('line').handlePermission('s', dialog('frobnicate --x'), state)
    expect(r.notice!.message).toBe('bash:execute — no deterministic match (entry level: gate-only); manual check needed.')
    const d = await make('line').handlePermission('s2', dialog('rm -rf /'), state)
    expect(d.notice!.message.includes('\n')).toBe(false)
  })

  it("'line' mode keeps the legacy unparseable snippet", async () => {
    const r = await make('line').handlePermission('s', 'garbage\nEnter to select', state)
    expect(r.notice!.message).toContain("Full prompt: run 'ilogsession screen s'")
  })

  it("'tail:3' and 'full' modes", async () => {
    const t = await make('tail:3').handlePermission('s', dialog('frobnicate --x'), state)
    expect(t.notice!.message).toContain('──────── screen: tail 3 ────────\n ❯ 1. Yes\n   2. No\n Esc to cancel · Tab to amend')
    const f = await make('full').handlePermission('s', dialog('frobnicate --x'), state)
    expect(f.notice!.message).toContain('──────── screen: full screen ────────\n● Bash(frobnicate --x)')
  })
})
