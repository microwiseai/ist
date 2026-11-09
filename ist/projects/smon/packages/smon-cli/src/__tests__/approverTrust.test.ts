/**
 * smon-cli 0.8.6: sbot approver one-time setup discoverability (read-only) and
 * the long-judgment notice threshold wiring.
 */
import { describe, it, expect } from 'vitest'
import {
  readApproverTrust,
  formatApproverTrust,
  approverTrustWarning,
  usesClaudeApprover,
  parseApproverPanes,
  findStaleApprovers,
} from '../cli/approverTrust.js'
import { approverStartupCheck, buildDaemonArgs } from '../cli/watch.js'
import { resolveLongJudgmentNotice, parseLongJudgmentNoticeMs, formatLongJudgmentNotice, DEFAULT_LONG_JUDGMENT_NOTICE_MS } from '../cli/config.js'

const WS = '/home/u/.ist/sbot/workspace'

describe('approver trust (read-only)', () => {
  it('maps true / false / null / throw', () => {
    expect(readApproverTrust({ workspace: () => WS, isTrusted: () => true })).toEqual({ trusted: true, workspace: WS })
    expect(readApproverTrust({ workspace: () => WS, isTrusted: () => false }).trusted).toBe(false)
    expect(readApproverTrust({ workspace: () => WS, isTrusted: () => null }).trusted).toBeNull()
    expect(readApproverTrust({ workspace: () => WS, isTrusted: () => { throw new Error('x') } }).trusted).toBeNull()
  })
  it('status line and warning always name `sbot approver-setup` unless trusted', () => {
    expect(formatApproverTrust({ trusted: true, workspace: WS })).toBe(`trusted (${WS})`)
    expect(formatApproverTrust({ trusted: false, workspace: WS })).toBe(`untrusted — run once: sbot approver-setup (${WS})`)
    expect(formatApproverTrust({ trusted: null, workspace: WS })).toMatch(/^unknown — .*sbot approver-setup/)
    expect(approverTrustWarning({ trusted: true, workspace: WS })).toBeNull()
    expect(approverTrustWarning({ trusted: false, workspace: WS })).toMatch(/NOT trusted.*sbot approver-setup.*never accepts it for you/)
    expect(approverTrustWarning({ trusted: null, workspace: WS })).toMatch(/cannot tell.*sbot approver-setup/)
  })
  it('only a bot-using daemon with a Claude approver is checked', () => {
    expect(usesClaudeApprover({ mode: 'bot', notifyOnly: false })).toBe(true)
    expect(usesClaudeApprover({ mode: 'bot-first', notifyOnly: false, approverCli: 'claude' })).toBe(true)
    expect(usesClaudeApprover({ mode: 'gate', notifyOnly: false })).toBe(false)
    expect(usesClaudeApprover({ mode: 'bot', notifyOnly: true })).toBe(false)
    expect(usesClaudeApprover({ mode: 'bot', notifyOnly: false, approverCli: 'codex' })).toBe(false)
  })
})

describe('stale approvers (pane cwd ≠ approver folder)', () => {
  const out = [
    `ist--sbot-edu-mgr-approver\t/proj/smon`,
    `ist--sbot-x-approver\t${WS}/`,
    `ist--edu-mgr\t/proj`,
    `ist--sbot-y-approver\t${WS}`,
    '',
  ].join('\n')
  it('parses approver sessions only and flags the ones outside the folder', () => {
    const panes = parseApproverPanes(out)
    expect(panes.map((p) => p.tmuxSession)).toEqual(['ist--sbot-edu-mgr-approver', 'ist--sbot-x-approver', 'ist--sbot-y-approver'])
    expect(findStaleApprovers(panes, WS)).toEqual([
      { tmuxSession: 'ist--sbot-edu-mgr-approver', cwd: '/proj/smon', restart: 'tmux kill-session -t ist--sbot-edu-mgr-approver' },
    ])
    expect(findStaleApprovers(panes, '')).toEqual([])
  })
})

describe('approverStartupCheck (smon watch start)', () => {
  const panes = () => [{ tmuxSession: 'ist--sbot-w-approver', cwd: '/proj' }]
  it('gate-only / notify-only / role notify / non-Claude approver → no check', () => {
    const trust = () => { throw new Error('must not be read') }
    for (const o of [
      { strategy: 'gate-only' },
      { strategy: 'gate-then-bot', notifyOnly: true },
      { strategy: 'gate-then-bot', role: 'notify' },
      { strategy: 'gate-then-bot', role: 'approve' },
      { strategy: 'bot-first', approverCli: 'codex' },
    ]) {
      expect(approverStartupCheck(o, { trust, panes })).toBeNull()
    }
  })
  it('untrusted → terminal warning + one notice naming sbot approver-setup (and stale approvers)', () => {
    const r = approverStartupCheck({ strategy: 'gate-then-bot' }, { trust: () => ({ trusted: false, workspace: WS }), panes })!
    expect(r.lines[0]).toMatch(/^⚠️  sbot approver: .*NOT trusted.*sbot approver-setup/)
    expect(r.lines).toContain('     tmux kill-session -t ist--sbot-w-approver    (cwd /proj)')
    expect(r.notice).toMatch(/sbot approver-setup.*\| 1 approver session\(s\).*tmux kill-session -t ist--sbot-w-approver/)
  })
  it('trusted and nothing stale → no lines, no notice; role approve with --self-watch is checked', () => {
    const r = approverStartupCheck({ strategy: 'bot-first', role: 'approve', selfWatch: true }, { trust: () => ({ trusted: true, workspace: WS }), panes: () => [] })!
    expect(r).toEqual({ trust: { trusted: true, workspace: WS }, lines: [], notice: null })
  })
})

describe('long-judgment notice threshold', () => {
  it('parse: non-negative integer ms; 0 = off', () => {
    expect(parseLongJudgmentNoticeMs('0')).toBe(0)
    expect(parseLongJudgmentNoticeMs(' 120000 ')).toBe(120000)
    expect(parseLongJudgmentNoticeMs(60000)).toBe(60000)
    for (const bad of ['-1', '5m', '1.5', '', -5, 1.5, null]) expect(parseLongJudgmentNoticeMs(bad)).toBeNull()
  })
  it('precedence: CLI > config > default (5 min); bad CLI errors, bad config warns', () => {
    expect(resolveLongJudgmentNotice('0', 600000)).toEqual({ ms: 0, source: 'cli' })
    expect(resolveLongJudgmentNotice(undefined, 600000)).toEqual({ ms: 600000, source: 'config' })
    expect(resolveLongJudgmentNotice(undefined, undefined)).toEqual({ ms: DEFAULT_LONG_JUDGMENT_NOTICE_MS, source: 'default' })
    expect(resolveLongJudgmentNotice('5m', undefined).error).toMatch(/--long-judgment-notice/)
    const w = resolveLongJudgmentNotice(undefined, 'soon')
    expect(w.ms).toBe(300000)
    expect(w.warning).toMatch(/longJudgmentNoticeMs/)
  })
  it('format', () => {
    expect(formatLongJudgmentNotice(0)).toBe('0 (off)')
    expect(formatLongJudgmentNotice(300000)).toBe('300000ms (5 min)')
    expect(formatLongJudgmentNotice(90000)).toBe('90000ms (90 s)')
  })
  it('daemon argv carries --long-judgment-notice only when typed', () => {
    const base = { interval: '1500', profile: 'sbot', timeout: '40000' }
    const typed = buildDaemonArgs(['w1'], 'mgr', { ...base, longJudgmentNoticeMs: 0, longJudgmentNoticeSource: 'cli' })
    expect(typed.slice(typed.indexOf('--long-judgment-notice'), typed.indexOf('--long-judgment-notice') + 2)).toEqual(['--long-judgment-notice', '0'])
    for (const src of ['config', 'default']) {
      expect(buildDaemonArgs(['w1'], 'mgr', { ...base, longJudgmentNoticeMs: 600000, longJudgmentNoticeSource: src })).not.toContain('--long-judgment-notice')
    }
  })
})
