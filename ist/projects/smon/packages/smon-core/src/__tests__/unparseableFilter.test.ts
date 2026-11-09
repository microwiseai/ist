/**
 * feat/unparseable-filter — input-box gate for "Unparseable/unknown permission
 * prompt" false positives (2026-09-30: 189 escalation screens, 0 real dialogs).
 * Fixtures fp-*.txt: 10 masked escalation screens from ~/.ist/smon/logs, one
 * per distinct shape (spinner / no spinner, subagent list under footer, manual
 * mode, "paste again to expand" notice, queued-message hint, bare footer after a
 * long draft). Paths, tokens, emails and domains are masked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import {
  hasInputBox,
  hasPermissionTrace,
  gateVerdict,
  recordSuppression,
  emptySuppression,
  suppressionSummaryMessage,
  SUPPRESSION_SUMMARY_MS,
  UNPARSEABLE_RECHECK_MS,
} from '../unparseableFilter.js'
import type { ApprovalHandler, ApprovalResult } from '../monitor.js'
import { classifyWaitingScreen } from '../noise.js'

vi.mock('child_process', () => ({ execSync: vi.fn(() => '') }))
vi.mock('@ist/messenger-inbox', () => ({ InboxProcessor: class { start() {} stop() {} } }))
vi.mock('@ist/connection-config', () => ({
  getDetectionServer: vi.fn(() => 'http://localhost:3456'),
  getLoggedInUserId: vi.fn(() => 'test-user'),
}))
let statusCb: ((s: any) => void) | null = null
vi.mock('@ist/detector-client', () => ({
  DetectionClient: class {
    isConnected = true
    onStatus(_n: string, cb: (s: any) => void) { statusCb = cb; return () => {} }
    onConnect(cb: () => void) { setTimeout(cb, 0) }
    onDisconnect() {}
    onError() {}
    getStatus() { return undefined }
    async connect() {}
    disconnect() {}
  },
}))

import { SessionMonitor } from '../monitor.js'
import { execSync } from 'child_process'

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const fpFiles = readdirSync(join(FX, 'unparseable')).filter((f) => /^fp-\d+\.txt$/.test(f)).sort()
const fp = (f: string) => readFileSync(join(FX, 'unparseable', f), 'utf-8')
const permFiles = readdirSync(FX).filter((f) => /^claude-permission-.*\.txt$/.test(f)).sort()
const perm = (f: string) => readFileSync(join(FX, f), 'utf-8')

const RULE = '─'.repeat(60)

// ── Real permission dialogs (from prompt captures 2026-09-27/28, masked) ──
const PERM_NORMAL = `● Bash(npm run build)
  ⎿  Waiting…

${RULE}
 Bash command

   npm run build
   Build the package

 Do you want to proceed?
 ❯ 1. Yes
   2. No

 Esc to cancel · Tab to amend`

// Variant: short "────" top border, earlier user inputs "❯ [ESCALATION] …" in
// history, 3 options incl. "Yes, and don't ask again".
const PERM_VARIANT = `❯ [ESCALATION] w: bash:execute — no deterministic match; manual check needed.

● Bash(skit list 2>/dev/null | grep -i smon)
  ⎿  Waiting…

────
 Bash command

   skit list 2>/dev/null | grep -i smon
   Locate smon-kit

 This command requires approval

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don’t ask again for: skit list *
   3. No

 Esc to cancel · Tab to amend`

// Variant: dialog scrolled so only the options remain, cursor moved to 2.
const PERM_OPTIONS_ONLY = `   2>&1 | tail -5
 Contains simple_expansion
 Do you want to proceed?
   1. Yes
 ❯ 2. No
 Esc to cancel · Tab to amend`

const ASK_MENU = `  2. PR 생성
     push 후 두 repo에 대해 PR을 생성합니다.
  5. Type something.
${RULE}
  6. Chat about this
Enter to select · ↑/↓ to navigate · Esc to cancel`

// Input box with typed text that LOOKS like a menu line, and a numbered option
// under the cursor INSIDE rules (defensive: never treat "❯ 1. Yes" as input).
const BOX_TYPED_MENU_LIKE = `✻ Baked for 3s
${RULE}
❯ 1
${RULE}
  ⏵⏵ accept edits on (shift+tab to cycle)`
const RULES_AROUND_OPTION = `${RULE}
❯ 1. Yes
${RULE}
  ⏵⏵ accept edits on (shift+tab to cycle)`

// F-1: text questions answered IN the input box (question header + numbered
// options above the box) → noise.classifyWaitingScreen 'prompt' → never suppressed.
const TEXT_Q_EN = `● I can do this two ways.
  Which approach should I take?
  1. Patch
  2. Split
${RULE}
❯
${RULE}
  ⏸ manual mode on · ? for shortcuts · ← for agents`
const TEXT_Q_KO = `● 두 가지 방법이 있습니다.
  어떤 방식으로 진행할까요?
  1. 패치로 최소 수정
  2. 커밋을 둘로 분리
${RULE}
❯
${RULE}
  ⏵⏵ accept edits on (shift+tab to cycle) · ← for agents`

// F-2: permission prompt with UNNUMBERED options (cursor on "Yes"), lowercase footer.
const PERM_UNNUMBERED = `────
Allow network access to example.com?
────
❯ Yes
  No
────
esc to cancel`
// …same, footer scrolled out / missing (option list alone must decide).
const PERM_UNNUMBERED_NO_FOOTER = `────
Allow network access to example.com?
────
❯ Yes
  No
────`
// …footer in other capitalisations.
const PERM_UNNUMBERED_CAPS = PERM_UNNUMBERED.replace('esc to cancel', 'ESC TO CANCEL')
// AskUserQuestion-style select (current Claude): must stay 'trace'.
const ASK_SELECT = `● User answered Claude's questions:
${RULE}
 ☐ Approach

Which approach should I take?

❯ 1. Patch
     Minimal change.
  2. Split
     Two commits.
  3. Type something.
${RULE}
  4. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel`

// Plain idle box (no question) — classified 'unknown', suppressed.
const BOX_IDLE = `✻ Baked for 12s · done 9:20 PM
${RULE}
❯
${RULE}
  ⏸ manual mode on · ? for shortcuts · ← for agents`

// A box screen the (E) classifier still calls 'prompt' (weak signal in prose, not active).
const BOX_WITH_PROSE_QUESTION = `● Do you want to proceed with the refactor? I can split it into two commits.
✻ Baked for 12s · done 9:20 PM
${RULE}
❯
${RULE}
  ⏸ manual mode on · ? for shortcuts · ← for agents`

// Ambiguous: neither box nor dialog traces.
const AMBIGUOUS = `some tool output
more output
last line`

// tty prompt inside a running tool: the box stays visible but the tool IS blocked.
const TTY_UNDER_BOX = `● Bash(git push origin main)
  ⎿  Username for 'https://gitlab.com':
✢ Pushing… (40s · ↓ 1.1k tokens)
${RULE}
❯
${RULE}
  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt`

describe('unparseableFilter — pure rules', () => {
  it('has fp fixtures (≤10 distinct shapes) and real permission fixtures', () => {
    expect(fpFiles.length).toBeGreaterThanOrEqual(5)
    expect(fpFiles.length).toBeLessThanOrEqual(10)
    expect(permFiles.length).toBeGreaterThanOrEqual(1)
  })

  it.each(fpFiles)('today FP screen %s → input box visible (rule 1 suppresses)', (f) => {
    expect(hasInputBox(fp(f))).toBe(true)
    expect(gateVerdict(fp(f))).toBe('input-box')
  })

  it.each([
    ['normal', PERM_NORMAL],
    ['variant (short border, 3 options, ❯ history)', PERM_VARIANT],
    ['options only, cursor on 2', PERM_OPTIONS_ONLY],
    ['ask menu', ASK_MENU],
  ])('real dialog (%s) → no input box, traces present', (_n, s) => {
    expect(hasInputBox(s)).toBe(false)
    expect(hasPermissionTrace(s)).toBe(true)
    expect(gateVerdict(s)).toBe('trace')
  })

  it.each(permFiles)('real permission fixture %s → trace, not input box', (f) => {
    expect(hasInputBox(perm(f))).toBe(false)
    expect(gateVerdict(perm(f))).toBe('trace')
  })

  it('idle claude fixture (placeholder text in box) → input box', () => {
    expect(gateVerdict(readFileSync(join(FX, 'claude-idle-fresh-2.1.283.txt'), 'utf-8'))).toBe('input-box')
  })

  it('typed "❯ 1" in the box is input; "❯ 1. Yes" between rules is not', () => {
    expect(hasInputBox(BOX_TYPED_MENU_LIKE)).toBe(true)
    expect(hasInputBox(RULES_AROUND_OPTION)).toBe(false)
  })

  it.each([
    ['en', TEXT_Q_EN],
    ['ko', TEXT_Q_KO],
  ])('F-1 text question above the box (%s) → question (not suppressed)', (_n, s) => {
    expect(hasInputBox(s)).toBe(true)
    expect(classifyWaitingScreen(s)).toBe('prompt')
    expect(gateVerdict(s)).toBe('question')
  })

  it('F-1 prose question (no options) above the box → question (classifier says prompt)', () => {
    expect(gateVerdict(BOX_WITH_PROSE_QUESTION)).toBe('question')
  })

  it.each([
    ['lowercase footer', PERM_UNNUMBERED],
    ['no footer', PERM_UNNUMBERED_NO_FOOTER],
    ['caps footer', PERM_UNNUMBERED_CAPS],
  ])('F-2 unnumbered-option permission prompt (%s) → trace, not input box', (_n, s) => {
    expect(hasInputBox(s)).toBe(false)
    expect(hasPermissionTrace(s)).toBe(true)
    expect(gateVerdict(s)).toBe('trace')
  })

  it('F-2 AskUserQuestion select → trace', () => {
    expect(hasInputBox(ASK_SELECT)).toBe(false)
    expect(gateVerdict(ASK_SELECT)).toBe('trace')
  })

  it('F-2 typed single-line / multi-line drafts in the box are still input', () => {
    expect(gateVerdict(BOX_IDLE.replace(/^❯$/m, '❯ run the tests'))).toBe('input-box')
    expect(gateVerdict(BOX_IDLE.replace(/^❯$/m, '❯ please update the docs.\n  then rerun the build.'))).toBe('input-box')
  })

  it('plain idle box → input-box', () => expect(gateVerdict(BOX_IDLE)).toBe('input-box'))

  it('ambiguous screen → ambiguous (escalates)', () => {
    expect(gateVerdict(AMBIGUOUS)).toBe('ambiguous')
    expect(gateVerdict('')).toBe('ambiguous')
  })

  it('tty prompt under a visible box → tty (never suppressed)', () => {
    expect(gateVerdict(TTY_UNDER_BOX)).toBe('tty')
  })

  it('suppression summary fires once after 10 min continuous', () => {
    let s = emptySuppression()
    let fired = 0
    for (let t = 0; t <= SUPPRESSION_SUMMARY_MS + 60_000; t += 1500) {
      const r = recordSuppression(s, t)
      s = r.state
      if (r.summarize) { fired++; expect(t).toBeGreaterThanOrEqual(SUPPRESSION_SUMMARY_MS) }
    }
    expect(fired).toBe(1)
    expect(suppressionSummaryMessage(s, SUPPRESSION_SUMMARY_MS)).toMatch(/억제 중 .*확인 권장/)
  })
})

// ── Monitor integration ──
type Handler = (screen: string) => Omit<ApprovalResult, 'consecutiveApproves'>
function harness(handler: Handler) {
  const calls: string[] = []
  const approvalHandler: ApprovalHandler = {
    async handlePermission(_s, screen, state) {
      calls.push(screen)
      return { consecutiveApproves: state.consecutiveApproves, ...handler(screen) }
    },
  }
  const monitor = new SessionMonitor(['w'], { notifySession: 'm', interval: 1500, approvalHandler, dryRun: true })
  const notes: Array<{ type: string; msg: string }> = []
  const logs: string[] = []
  const notifier = (monitor as any).notifier
  vi.spyOn(notifier, 'notify').mockImplementation((...a: any[]) => { notes.push({ type: a[1], msg: a[2] }) })
  vi.spyOn(notifier, 'log').mockImplementation((m: any) => { logs.push(String(m)) })
  return { monitor, calls, notes, logs, esc: () => notes.filter((n) => n.type === 'escalation') }
}
const waiting = (tail: string) => statusCb!({ primary: 'waiting', tailContent: tail })
const active = () => statusCb!({ primary: 'active', tailContent: '' })
let paneNow: string | null = null
// Mirrors the real approver's 1× dedup: first call escalates, later calls skip.
const UNPARSEABLE = (): Handler => {
  let n = 0
  return () => (n++ === 0
    ? { action: 'escalated', reason: 'unparseable-permission', severity: 'manual', notice: { message: 'Unparseable/unknown permission prompt' } }
    : { action: 'skipped', reason: 'unparseable-permission (already escalated)' })
}

describe('unparseableFilter — SessionMonitor gate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    statusCb = null
    paneNow = null
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      if (cmd.includes('#{pane_pid}')) return '4242'
      if (cmd.startsWith('pstree')) return 'bash(4242)---claude(4243)'
      if (cmd.includes('capture-pane')) return paneNow ?? ''
      return ''
    }) as any)
  })
  afterEach(() => vi.useRealTimers())

  it.each(fpFiles)('FP fixture %s as waiting → approver not called, no escalation', async (f) => {
    const h = harness(UNPARSEABLE())
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(fp(f))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.calls).toHaveLength(0)
    expect(h.esc()).toHaveLength(0)
    h.monitor.stop()
  })

  it('plain idle box as waiting → suppressed by gate (DEBUG log)', async () => {
    const h = harness(UNPARSEABLE())
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(BOX_IDLE)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.calls).toHaveLength(0)
    expect(h.esc()).toHaveLength(0)
    expect(h.logs.some((l) => l.includes('input box visible on fresh capture'))).toBe(true)
    h.monitor.stop()
  })

  // F-1 (qa): the gate must NOT swallow text questions answered in the input box.
  it.each([
    ['prose question', BOX_WITH_PROSE_QUESTION],
    ['en options', TEXT_Q_EN],
    ['ko options', TEXT_Q_KO],
  ])('F-1 box screen classified as prompt (%s) → approver called, escalated', async (_n, s) => {
    const h = harness(UNPARSEABLE())
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(s)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.calls.length).toBeGreaterThanOrEqual(1)
    expect(h.esc().map((n) => n.msg)).toContain('Unparseable/unknown permission prompt')
    expect(h.logs.some((l) => l.includes('input box visible on fresh capture'))).toBe(false)
    h.monitor.stop()
  })

  // F-2 (qa): unnumbered-option permission prompt reaches the approval path.
  it.each([
    ['lowercase footer', PERM_UNNUMBERED],
    ['no footer', PERM_UNNUMBERED_NO_FOOTER],
  ])('F-2 unnumbered-option prompt (%s) → approver called', async (_n, s) => {
    const h = harness(() => ({ action: 'approved', reason: 'tierD:safe' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(s)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.calls.length).toBeGreaterThanOrEqual(1)
    h.monitor.stop()
  })

  it('stale waiting: server tail shows the (approved) dialog, fresh capture shows the box → suppressed', async () => {
    const h = harness(UNPARSEABLE())
    paneNow = fp(fpFiles[0])
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(PERM_NORMAL)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h.calls).toHaveLength(0)
    expect(h.esc()).toHaveLength(0)
    h.monitor.stop()
  })

  it.each([
    ['normal', PERM_NORMAL],
    ['variant', PERM_VARIANT],
  ])('real dialog (%s) → approved normally', async (_n, s) => {
    const h = harness(() => ({ action: 'approved', reason: 'tierD:safe' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(s)
    await vi.advanceTimersByTimeAsync(1600)
    expect(h.calls).toEqual([s])
    h.monitor.stop()
  })

  it.each([
    ['normal', PERM_NORMAL],
    ['variant', PERM_VARIANT],
  ])('real dialog (%s) unparseable → held, re-checked, escalated once', async (_n, s) => {
    const h = harness(UNPARSEABLE())
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(s)
    await vi.advanceTimersByTimeAsync(1600)
    expect(h.calls).toHaveLength(1)
    expect(h.esc()).toHaveLength(0) // held for re-check
    await vi.advanceTimersByTimeAsync(UNPARSEABLE_RECHECK_MS + 1600)
    expect(h.esc().map((n) => n.msg)).toEqual(['Unparseable/unknown permission prompt'])
    await vi.advanceTimersByTimeAsync(20_000)
    expect(h.esc()).toHaveLength(1) // dedup kept
    h.monitor.stop()
  })

  it.each(permFiles)('real permission fixture %s → approver called (approval path)', async (f) => {
    const h = harness(() => ({ action: 'approved', reason: 'tierD:safe' }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(perm(f))
    await vi.advanceTimersByTimeAsync(1600)
    expect(h.calls).toEqual([perm(f)])
    expect(h.esc()).toHaveLength(0)
    h.monitor.stop()
  })

  it.each(permFiles)('real permission fixture %s unparseable → escalated after re-check', async (f) => {
    const h = harness(UNPARSEABLE())
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(perm(f))
    await vi.advanceTimersByTimeAsync(UNPARSEABLE_RECHECK_MS + 3200)
    expect(h.calls.length).toBeGreaterThanOrEqual(1)
    expect(h.esc().map((n) => n.msg)).toEqual(['Unparseable/unknown permission prompt'])
    h.monitor.stop()
  })

  it('held unparseable dropped when the re-check capture shows the box (approval lag)', async () => {
    const h = harness(UNPARSEABLE())
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(PERM_NORMAL)
    await vi.advanceTimersByTimeAsync(1600)
    expect(h.calls).toHaveLength(1)
    paneNow = fp(fpFiles[0]) // the dialog is gone by now
    await vi.advanceTimersByTimeAsync(UNPARSEABLE_RECHECK_MS + 1600)
    expect(h.esc()).toHaveLength(0)
    h.monitor.stop()
  })

  it('tty prompt under the box still reaches the approver', async () => {
    const h = harness(() => ({ action: 'escalated', reason: 'tty', severity: 'manual', notice: { message: 'tty' } }))
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(TTY_UNDER_BOX)
    await vi.advanceTimersByTimeAsync(1600)
    expect(h.calls).toHaveLength(1)
    h.monitor.stop()
  })

  it('10-min safety summary: sent once during continuous suppression, re-armed after active', async () => {
    const h = harness(UNPARSEABLE())
    await h.monitor.start(); await vi.advanceTimersByTimeAsync(10)
    waiting(BOX_IDLE)
    await vi.advanceTimersByTimeAsync(SUPPRESSION_SUMMARY_MS - 60_000)
    const summaries = () => h.esc().filter((n) => /억제 중/.test(n.msg))
    expect(summaries()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(summaries()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(SUPPRESSION_SUMMARY_MS)
    expect(summaries()).toHaveLength(1) // once per streak
    expect(h.calls).toHaveLength(0)
    // active resets the streak; a new 10-min streak may summarize again
    active(); await vi.advanceTimersByTimeAsync(1600)
    waiting(BOX_IDLE); await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(summaries()).toHaveLength(1)
    h.monitor.stop()
  })
})
