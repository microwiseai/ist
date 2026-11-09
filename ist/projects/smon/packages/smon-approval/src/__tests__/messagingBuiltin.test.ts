import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { evaluateTierD } from '../deterministicGate.js'
import { parseScope, type PassEntry } from '../passbook.js'

// Owner decision 2026-10-09 (decision-guard-crew-1009): imessenger / isesh are
// a built-in fleet pass whatever the caller–target relation; `imessenger approve
// <S> N` (N ≥ 2) is blocked; in a compound only the other segments are judged;
// a long / multi-line / wrapped message is data unless it executes ($(…), `…`).

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'messaging')
function load(name: string): { target: string; truncated: boolean } {
  const lines = readFileSync(join(DIR, name), 'utf-8').split('\n')
  const ti = lines.findIndex((l) => /^target( \[[^\]]*\])?: /.test(l))
  const si = lines.findIndex((l) => /^─+ screen: /.test(l))
  const tl = [lines[ti].replace(/^target( \[[^\]]*\])?: /, '')]
  for (let i = ti + 1; i < si; i++) tl.push(lines[i].replace(/^ {8}/, ''))
  return { target: tl.join('\n'), truncated: /^target \[truncated/.test(lines[ti]) }
}
const bash = (t: string, truncated = false) => ({ type: 'bash', action: 'execute', target: t, fullMatch: t, ...(truncated ? { truncated: true } : {}) } as never)
const gate = (t: string, truncated = false, extra: Record<string, unknown> = {}) =>
  evaluateTierD('smon-mgr', bash(t, truncated), { unparseableRouting: 'policy', ...extra })

describe('real escalations (smon-mgr / smon-mgr-approval / keeper-mgr)', () => {
  it('smon-mgr 10:25:54 — approve; sleep; long multi-line send (sbot-truncated) → MATCH', () => {
    const { target, truncated } = load('smon-mgr-20261009-102554-219.txt')
    expect(truncated).toBe(true)
    const v = gate(target, truncated, { autoApproveRules: undefined })
    expect(v.outcome).toBe('NO_MATCH') // `sleep 2` has no rule here …
    expect(v.reason).toContain('builtin:imessenger')
    const withSleep = gate(target, truncated, { autoApproveRules: { match: (t: string | undefined) => (/^sleep \d+$/.test(t ?? '') ? '^sleep' : null) } })
    expect(withSleep.outcome).toBe('MATCH') // … the messaging segments pass, sleep is judged normally
  })

  it('smon-mgr-approval 07:15:34 — worker → manager report with an escaped \\$(pwd) in the text → MATCH', () => {
    const { target, truncated } = load('smon-mgr-approval-20261009-071534-489.txt')
    expect(target).toContain('\\$(pwd)')
    const v = gate(target, truncated, { autoApproveRules: { match: (t: string | undefined) => (/^tail /.test(t ?? '') ? '^tail' : null) } })
    expect(v.outcome).toBe('MATCH')
  })

  it('smon-mgr 03:06:48 — long message mentioning ~/.ist/smon, ~/.claude/settings.json, rm … is data; only the rest is judged', () => {
    const { target, truncated } = load('smon-mgr-20261009-030648-432.txt')
    // `imessenger send general-mgr "…" | tail -1; grep -v … ~/.ist/smon/escalations/… | sed -n '1,40p'`
    const v = gate(target, truncated)
    expect(v.reason).not.toContain('rules-guard') // mentions inside the message no longer count
    expect(v.humanOnly).toBeFalsy()
    expect(v.reason).toContain('builtin:imessenger')
    const all = gate(target, truncated, { autoApproveRules: { match: (t: string | undefined) => (/^sed -n /.test(t ?? '') ? '^sed -n' : null) } })
    expect(all.outcome).toBe('MATCH')
  })

  it('keeper-mgr 06:56:54 — isesh start … -w\\n<path> (wrapped argument) → MATCH', () => {
    const { target } = load('keeper-mgr-20261009-065654-158.txt')
    expect(target).toContain('-w\n/home/')
    expect(gate(target).outcome).toBe('MATCH')
  })

  it('keeper-mgr 06:57:52 — imessenger approve <S> 2 → DENY (remember option)', () => {
    const { target } = load('keeper-mgr-20261009-065752-791.txt')
    const v = gate(target)
    expect(v.outcome).toBe('DENY')
    expect(v.reason).toContain('imessenger approve <session> 2')
  })
})

describe('rules', () => {
  it.each([
    'imessenger send glpkg-mgr-npm "hi"', // unrelated session
    'imessenger approve glpkg-mgr-npm', // unrelated session, default option
    'imessenger approve glpkg-mgr-npm 1',
    'imessenger cancel some-other-session',
    'imessenger list',
    'isesh state get x --session other-mgr',
    'isesh start w -p tda-worker -w /tmp/x',
    'isesh stop other-worker',
    'timeout 10 imessenger send w "x"',
    'imessenger send w "line one\nline two (with parens) and \'quotes\' and rm -rf / mentioned"',
    'imessenger send w "release: run glpkg publish and git push later"',
  ])('%s → MATCH', (t) => {
    expect(gate(t)).toMatchObject({ outcome: 'MATCH' })
  })

  it.each([
    ['imessenger approve T 2', 'DENY'],
    ['imessenger approve --force T 3', 'DENY'],
    ['imessenger approve-key T 2', 'DENY'],
    ['imessenger key T 2', 'DENY'],
    ['imessenger key T 3 --expect "Yes, and"', 'DENY'],
    ['imessenger key T Down Enter --expect "Yes"', 'DENY'],
    ['imessenger key --force T Tab Enter', 'DENY'],
    ['imessenger key T 1 --expect "Yes"', 'MATCH'],
    ['imessenger key T 1 --expect "2"', 'MATCH'],
    ['imessenger key T y', 'MATCH'],
    ['imessenger key T Escape', 'MATCH'],
    ['imessenger key T Enter', 'MATCH'],
    ['imessenger send x "$(rm -rf ~)"', 'DENY'],
    ['imessenger send x "`git push`"', 'DENY'],
    ['imessenger send x "a"; rm -rf ~', 'DENY'],
    ['isesh state list\nrm -rf ~', 'DENY'], // a real newline + command is not joined
    ['tmux send-keys -t x Enter', 'NO_MATCH'], // not messaging; general judgment
  ])('%s → %s', (t, want) => {
    expect(gate(t).outcome).toBe(want)
  })

  it('$(…) inside the message is never passed', () => {
    expect(gate('imessenger send x "$(cat ~/.npmrc)"').outcome).not.toBe('MATCH')
  })

  it('compound: messaging passes, the rest is judged normally', () => {
    expect(gate('imessenger send w "go"; frobnicate --x').outcome).toBe('NO_MATCH')
    expect(gate('imessenger send w "go"; frobnicate --x').reason).toContain('builtin:imessenger')
    expect(gate('cd /tmp && imessenger send w "go"').outcome).toBe('MATCH')
  })

  it('a passbook block / hold still wins over the built-in pass', () => {
    const s = parseScope('fleet')
    const e = (effect: 'block' | 'hold'): PassEntry => ({ id: `p_${effect}`, scope: s.ok ? s.value : { kind: 'fleet' }, effect, match: { cmd: 'imessenger cancel' }, by: 'owner', at: 't' })
    expect(gate('imessenger cancel w', false, { passbook: [e('block')] }).outcome).toBe('DENY')
    expect(gate('imessenger cancel w', false, { passbook: [e('hold')] })).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true })
  })
})
