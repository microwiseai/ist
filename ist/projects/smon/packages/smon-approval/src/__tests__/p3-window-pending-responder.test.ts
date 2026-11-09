import { describe, it, expect, vi } from 'vitest'
import { extractWindow, windowStillOpen, windowSignature } from '../promptWindow.js'
import { PendingTracker, OncePasses } from '../pending.js'
import { buildJudgeRequest, formatPendingEscalation, REMEMBER_PRINCIPLE } from '../pendingMessage.js'
import { Responder, type ResponderTransport } from '../responder.js'
import { ApprovalBreaker } from '../breaker.js'
import { evaluateTierD } from '../deterministicGate.js'

// ─── fixtures: reference (non-waiting) / current (waiting) frames ───

const history = [
  '● Read(src/a.ts)',
  '  ⎿  Read 120 lines',
  '',
  '● I will now count reason phrases per day.',
  '',
]
const claudeInputBox = ['╭────────────────────────────╮', '│ >                          │', '╰────────────────────────────╯', '  ? for shortcuts']
const claudePrompt = [
  ' Bash command',
  '   cd /tmp/x; python3 -I - <<\'EOF\'',
  '   print(1)',
  '   EOF',
  ' Count reason phrases per day',
  '',
  ' Contains zsh =cmd equals expansion',
  '',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. No',
  '',
  ' Esc to cancel · Tab to amend',
]
const codexPrompt = [
  '▌ Allow command?',
  '▌ $ npm test',
  '▌ [y] Yes  [a] Always  [n] No',
]
const geminiPrompt = [
  '╭──────────────────────────╮',
  '│ ? Shell  ls -la          │',
  '│ Allow execution?         │',
  '│ ● 1. Yes, allow once     │',
  '│ ○ 2. Yes, allow always   │',
  '│ ○ 3. No                  │',
  '╰──────────────────────────╯',
]

const ref = [...history, ...claudeInputBox].join('\n')

describe('extractWindow (§3B.1-2)', () => {
  it.each([
    ['claude', claudePrompt],
    ['codex', codexPrompt],
    ['gemini', geminiPrompt],
  ])('%s: only the changed bottom region is the window', (_cli, prompt) => {
    const cur = [...history, ...prompt].join('\n')
    const w = extractWindow(ref, cur)
    expect(w.method).toBe('diff')
    expect(w.text).toBe(prompt.join('\n').replace(/^\n+/, ''))
    expect(w.omittedLines).toBe(0)
  })

  it('scrolled reference → the same window', () => {
    const scrolledRef = ['old 1', 'old 2', ...history, ...claudeInputBox].join('\n')
    const cur = [...history.slice(1), ...claudePrompt].join('\n') // first line scrolled off
    const w = extractWindow(scrolledRef, cur)
    expect(w.method).toBe('diff')
    expect(w.text.split('\n')[0]).toBe(' Bash command')
  })

  it('spinner / clock changes in history do not break the anchor', () => {
    const r = ['✻ Working… 12s', ...history, ...claudeInputBox].join('\n')
    const c = ['✶ Working… 14s', ...history, ...claudePrompt].join('\n')
    expect(extractWindow(r, c).text.startsWith(' Bash command')).toBe(true)
  })

  it('no reference → tail fallback', () => {
    const w = extractWindow(null, [...history, ...claudePrompt].join('\n'), { tailLines: 5 })
    expect(w.method).toBe('tail')
    expect(w.lines).toBe(5)
  })

  it('a 300-line heredoc command: start omitted, options and reason kept at the end', () => {
    const body = Array.from({ length: 300 }, (_, i) => `   line ${i} ${'x'.repeat(40)}`)
    const prompt = [' Bash command', '   python3 - <<EOF', ...body, '   EOF', ...claudePrompt.slice(4)]
    const w = extractWindow(ref, [...history, ...prompt].join('\n'), { maxChars: 2000, fullRef: 'snap/x.txt.gz' })
    expect(w.text.length).toBeLessThanOrEqual(2000 + 80)
    expect(w.text.split('\n')[0]).toMatch(/^\[… \d+ lines omitted — full: snap\/x\.txt\.gz\]$/)
    expect(w.text).toContain('Contains zsh =cmd equals expansion')
    expect(w.text.endsWith(' Esc to cancel · Tab to amend')).toBe(true)
    expect(w.omittedLines).toBeGreaterThan(0)
    expect(w.full).toContain('line 0 ')
    expect(w.hash).toBe(windowSignature(w.full))
  })

  it('signature ignores spinner/time noise but not content', () => {
    expect(windowSignature('a ✻ 12:01\nb 3s')).toBe(windowSignature('a ✶ 12:59\nb 9s'))
    expect(windowSignature('rm a')).not.toBe(windowSignature('rm b'))
  })
})

describe('windowStillOpen', () => {
  const win = extractWindow(ref, [...history, ...claudePrompt].join('\n'))
  it('open while the same prompt is at the bottom', () => {
    expect(windowStillOpen(win, [...history, ...claudePrompt].join('\n'))).toBe(true)
  })
  it('closed once the input box is back / a different prompt is shown', () => {
    expect(windowStillOpen(win, [...history, '● Bash(...)', '  ⎿ done', ...claudeInputBox].join('\n'))).toBe(false)
    const other = claudePrompt.map((l) => l.replace('print(1)', 'print(2)'))
    expect(windowStillOpen(win, [...history, ...other].join('\n'))).toBe(false)
  })
})

describe('PendingTracker (§3A.3)', () => {
  it('re-detections of the same window merge into one pending; a new window opens a new one', () => {
    let n = 0
    const t = new PendingTracker({ now: () => 1000, newId: () => `pd_${String(++n).padStart(8, '0')}` })
    const a = t.observe('w', 'h1')
    const b = t.observe('w', 'h1')
    const c = t.observe('w', 'h1')
    expect(a.isNew).toBe(true)
    expect(b.isNew || c.isNew).toBe(false)
    expect(c.pending.id).toBe(a.pending.id)
    expect(c.pending.seen).toBe(3)
    const d = t.observe('w', 'h2')
    expect(d.isNew).toBe(true)
    expect(d.replaced?.id).toBe(a.pending.id)
    expect(t.get(a.pending.id)?.closeReason).toBe('window-changed')
    expect(t.close('w')?.id).toBe(d.pending.id)
    expect(t.openFor('w')).toBeUndefined()
  })
})

describe('OncePasses (§3A.4)', () => {
  it('first re-run passes, second does not; one issue per pending; ttl', () => {
    let now = 0
    const o = new OncePasses({ now: () => now })
    expect(o.issue({ session: 'w', command: 'git  push  origin', from: 'pd_1', by: 'smon-bot' })).not.toBeNull()
    expect(o.issue({ session: 'w', command: 'git push origin', from: 'pd_1', by: 'smon-bot' })).toBeNull()
    expect(o.consume('w', 'git push origin')).not.toBeNull()
    expect(o.consume('w', 'git push origin')).toBeNull()
    o.issue({ session: 'w', command: 'ls', from: 'pd_2', by: 'm' })
    now = 11 * 60_000
    expect(o.consume('w', 'ls')).toBeNull()
    expect(o.consume('other', 'ls')).toBeNull()
  })

  it('gate: a one-use pass turns NO_MATCH into MATCH once, never a DENY', () => {
    const o = new OncePasses()
    const cmd = "cd /tmp/x; python3 -I - <<'EOF'\nprint(1)\nEOF"
    o.issue({ session: 'w', command: cmd, from: 'pd_1', by: 'smon-mgr' })
    const opts = { oncePass: (s: string, c: string) => !!o.consume(s, c) }
    const req = { type: 'bash', action: 'execute', target: cmd, fullMatch: cmd } as never
    expect(evaluateTierD('w', req, opts)).toMatchObject({ outcome: 'MATCH' })
    expect(evaluateTierD('w', req, opts).outcome).toBe('NO_MATCH')
    o.issue({ session: 'w', command: 'rm -rf /', from: 'pd_2', by: 'smon-mgr' })
    const deny = { type: 'bash', action: 'execute', target: 'rm -rf /', fullMatch: 'rm -rf /' } as never
    expect(evaluateTierD('w', deny, opts).outcome).toBe('DENY')
  })
})

describe('judge request + escalation message (§3B.3-4)', () => {
  const window = extractWindow(ref, [...history, ...claudePrompt].join('\n'))
  const info = {
    pending: 'pd_7f3a91c2', session: 'smon-mgr-a-xref', profile: 'tda-worker', manager: 'smon-mgr', cli: 'claude', kind: 'bash',
    window, snap: 'ledger/snap/2026-10-09/pd_7f3a91c2.txt.gz',
    gate: { effect: 'none' as const, entry: null, reason: 'tierD:no-match:unparseable:heredoc' },
  }
  it('judge request carries the whole window, pending, identity and gate', () => {
    const r = buildJudgeRequest(info)
    expect(r.pending).toBe('pd_7f3a91c2')
    expect(r.window.text).toBe(window.text)
    expect(r.window.hash).toBe('nocache:pd_7f3a91c2') // gate none → never served from the answer cache (v3)
    expect(r.window.snap).toBe(info.snap)
    expect(r.session).toEqual({ name: 'smon-mgr-a-xref', profile: 'tda-worker', manager: 'smon-mgr', cli: 'claude' })
    expect(r.gate.effect).toBe('none')
  })
  it('escalation message: header, verbatim window, reply guide, principle, screen=', () => {
    const m = formatPendingEscalation(info)
    const lines = m.split('\n')
    expect(lines[0]).toBe('[smon] PENDING pd_7f3a91c2 smon-mgr-a-xref (tda-worker, crew smon-mgr) bash — gate=none reason="tierD:no-match:unparseable:heredoc"')
    expect(m).toContain(window.text)
    expect(m).toContain("python3 -I - <<'EOF'")
    expect(m).toContain('Contains zsh =cmd equals expansion')
    expect(m).toContain('smon pass reply pd_7f3a91c2')
    expect(m).toContain(REMEMBER_PRINCIPLE)
    expect(lines[lines.length - 1]).toBe('screen=ledger/snap/2026-10-09/pd_7f3a91c2.txt.gz')
  })
})

describe('Responder (§3A.5) — stray-input guard', () => {
  const win = extractWindow(ref, [...history, ...claudePrompt].join('\n'))
  const openScreen = [...history, ...claudePrompt].join('\n')
  const closedScreen = [...history, '● done', ...claudeInputBox].join('\n')
  function transport(screens: Array<string | null>): ResponderTransport & { sent: unknown[]; cancelled: number } {
    const t = {
      sent: [] as unknown[],
      cancelled: 0,
      send: vi.fn((s: string, text: string, enter: boolean) => { t.sent.push({ s, text, enter }); return true }),
      cancel: vi.fn(() => { t.cancelled++; return true }),
      capture: vi.fn(() => (screens.length > 1 ? screens.shift()! : screens[0])),
    }
    return t
  }
  const base = { session: 'w', pending: 'pd_1', window: win }

  it('input: types the judge text when the prompt is still open', async () => {
    const t = transport([openScreen])
    const r = await new Responder({ transport: t }).respond({ ...base, output: { mode: 'input', text: '1', enter: false } })
    expect(r).toEqual({ ok: true, action: 'input' })
    expect(t.sent).toEqual([{ s: 'w', text: '1', enter: false }])
  })

  it('prompt already closed → nothing typed, abort recorded (live stray-1 bug)', async () => {
    const t = transport([closedScreen])
    const events: unknown[] = []
    const r = await new Responder({ transport: t, record: (e) => events.push(e) }).respond({ ...base, output: { mode: 'input', text: '1', enter: true } })
    expect(r).toMatchObject({ ok: false, action: 'aborted' })
    expect(t.sent).toEqual([])
    expect(events).toEqual([expect.objectContaining({ kind: 'aborted', pending: 'pd_1' })])
  })

  it('unreadable screen → abort (never type blind)', async () => {
    const t = transport([null])
    expect((await new Responder({ transport: t }).respond({ ...base, output: { mode: 'input', text: '1', enter: true } })).action).toBe('aborted')
    expect(t.sent).toEqual([])
  })

  it('cancel-reply: cancel, wait until the window is gone, then reply (+ once)', async () => {
    const t = transport([openScreen, openScreen, closedScreen])
    const once = new OncePasses()
    const r = await new Responder({ transport: t, once, sleep: async () => {} })
      .respond({ ...base, command: 'git push', output: { mode: 'cancel-reply', reply: 'approved — run it again', once: true } })
    expect(r).toEqual({ ok: true, action: 'cancel-reply', once: true })
    expect(t.cancelled).toBe(1)
    expect(t.sent).toEqual([{ s: 'w', text: 'approved — run it again', enter: true }])
    expect(once.consume('w', 'git push')).not.toBeNull()
  })

  it('cancel had no effect → reply NOT sent', async () => {
    const t = transport([openScreen])
    const r = await new Responder({ transport: t, sleep: async () => {}, settlePolls: 3 })
      .respond({ ...base, output: { mode: 'cancel-reply', reply: 'x' } })
    expect(r.action).toBe('aborted')
    expect(t.sent).toEqual([])
  })

  it('escalate → nothing typed; notify-only → aborted', async () => {
    const t = transport([openScreen])
    expect((await new Responder({ transport: t }).respond({ ...base, output: { mode: 'escalate', why: 'unsure' } })).action).toBe('escalate')
    expect((await new Responder({ transport: t, isNotifyOnly: () => true }).respond({ ...base, output: { mode: 'input', text: '1', enter: false } })).action).toBe('aborted')
    expect(t.sent).toEqual([])
  })
})

describe('ApprovalBreaker (§12)', () => {
  it('30 distinct reads in 30s → no trip', () => {
    const b = new ApprovalBreaker()
    for (let i = 0; i < 30; i++) {
      expect(b.check('s', `read-${i}`, i * 1000).ok).toBe(true)
      b.record('s', `read-${i}`, i * 1000)
    }
  })

  it('same signature 3× → only that signature trips; escalate exactly once', () => {
    const b = new ApprovalBreaker()
    for (const t of [0, 20_000, 40_000]) { expect(b.check('s', 'x', t).ok).toBe(true); b.record('s', 'x', t) }
    const trip = b.check('s', 'x', 60_000)
    expect(trip).toMatchObject({ ok: false, kind: 'repeat', scope: 'signature', notify: true })
    expect(b.check('s', 'x', 61_000)).toMatchObject({ ok: false, notify: false })
    expect(b.check('s', 'y', 61_000).ok).toBe(true)
  })

  it('half-open probe; a re-trip doubles the open time (≤ max)', () => {
    const b = new ApprovalBreaker({ repeat: { n: 1, windowMs: 120_000 }, halfOpenMs: 60_000, maxOpenMs: 100_000 })
    b.record('s', 'x', 0)
    expect(b.check('s', 'x', 1000)).toMatchObject({ ok: false, retryInMs: 60_000 })
    const probe = b.check('s', 'x', 62_000)
    expect(probe).toEqual({ ok: true, probe: true })
    b.record('s', 'x', 62_000)
    expect(b.check('s', 'x', 63_000)).toMatchObject({ ok: false, notify: true, retryInMs: 100_000 })
  })

  it('effect: input with no effect 2× in a row trips the session; reset clears', () => {
    const b = new ApprovalBreaker()
    b.noEffect('s'); b.noEffect('s')
    expect(b.check('s', 'any', 0)).toMatchObject({ ok: false, kind: 'effect', scope: 'session' })
    b.reset('s')
    expect(b.check('s', 'any', 1).ok).toBe(true)
  })
})
