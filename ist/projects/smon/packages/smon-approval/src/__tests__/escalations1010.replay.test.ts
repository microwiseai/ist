import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { evaluateTierD, type TierDOptions } from '../deterministicGate.js'
import { AutoApproveRules } from '../autoApproveRules.js'
import { unwrapCommand, acceptUnwrap } from '../commandUnwrap.js'
import { clearFalseTruncation } from '../dialogCompleteness.js'

// Replay of every bash escalation of 2026-10-10 (~/.ist/smon/escalations,
// abbreviated: dialog part of the screen only, /home/crimson → /home/user).
// All of them reached a human on the installed 0.6.5 (40 of 98 as
// `unparseable:truncated` although the whole command was on screen).
// Pipeline = the approver's pre-gate steps + Tier D with the real allow rules.

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'escalations-1010')
const HOME = '/home/user'
const rules = new AutoApproveRules(JSON.parse(readFileSync(join(DIR, 'allow-patterns.json'), 'utf-8')).patterns)

interface Fixture { name: string; recorded: string; target: string; truncated: boolean; screen: string }

function load(name: string): Fixture {
  const lines = readFileSync(join(DIR, name), 'utf-8').split('\n')
  const ti = lines.findIndex((l) => /^target( \[[^\]]*\])?: /.test(l))
  const si = lines.findIndex((l) => /^─+ screen: /.test(l))
  const tl = [lines[ti].replace(/^target( \[[^\]]*\])?: /, '')]
  for (let i = ti + 1; i < si; i++) tl.push(lines[i].replace(/^ {8}/, ''))
  const ei = lines.findIndex((l, i) => i > si && /^─{10,}$/.test(l))
  return {
    name,
    recorded: lines[2],
    target: tl.join('\n'),
    truncated: /^target \[truncated/.test(lines[ti]),
    screen: lines.slice(si + 1, ei < 0 ? undefined : ei).join('\n'),
  }
}

type Route = 'approve' | 'bot' | 'human' | 'deny'

function judge(f: Fixture): { route: Route; reason: string; cleared: boolean } {
  const opts: TierDOptions = { autoApproveRules: rules, unparseableRouting: 'policy', home: HOME }
  let request = { type: 'bash', action: 'execute', target: f.target, fullMatch: f.target, isQuestion: true, ...(f.truncated ? { truncated: true } : {}) } as never as { type: string; action: string; target: string; fullMatch: string; truncated?: boolean }
  // REPLAY_BEFORE=1 (with the pre-fix sources) regenerates verdicts-before.json
  const tc = process.env.REPLAY_BEFORE ? { request, cleared: false } : clearFalseTruncation(request, f.screen)
  request = tc.request
  if (request.target.includes('\n')) {
    const u = unwrapCommand(request.target, f.screen)
    const base = request
    if (acceptUnwrap(u, (tail) => evaluateTierD('s', { ...base, target: tail, fullMatch: tail } as never, opts).outcome)) {
      request = { ...request, target: u.text, fullMatch: u.text }
    }
  }
  const v = evaluateTierD('s', request as never, opts)
  const route: Route = v.outcome === 'MATCH' ? 'approve' : v.outcome === 'DENY' ? 'deny' : v.humanOnly ? 'human' : 'bot'
  return { route, reason: v.reason, cleared: tc.cleared }
}

const names = readdirSync(DIR).filter((n) => n.endsWith('.txt')).sort()
const fixtures = names.map(load)
const results = new Map(fixtures.map((f) => [f.name, judge(f)]))
const count = (pred: (r: { route: Route; reason: string }) => boolean) => [...results.values()].filter(pred).length

if (process.env.REPLAY_PRINT) {
  const out: Record<string, { route: Route; reason: string }> = {}
  for (const [n, r] of results) out[n] = { route: r.route, reason: r.reason }
  console.log('REPLAY_JSON ' + JSON.stringify(out))
}

describe('2026-10-10 escalation replay', () => {
  it('fixture set: 98 bash escalations, all human on the installed 0.6.5', () => {
    expect(fixtures.length).toBe(98)
    expect(fixtures.every((f) => /human review required|deny|rejected|DENY|tierD:/.test(f.recorded))).toBe(true)
    expect(fixtures.filter((f) => f.recorded.includes('route=human(truncated)')).length).toBe(53)
  })

  it('route distribution after the fix', () => {
    const dist = { approve: count((r) => r.route === 'approve'), bot: count((r) => r.route === 'bot'), human: count((r) => r.route === 'human'), deny: count((r) => r.route === 'deny') }
    expect(dist).toEqual(EXPECTED_AFTER)
  })

  it('no fully visible command is human-only as "truncated"', () => {
    const left = fixtures.filter((f) => results.get(f.name)!.route === 'human' && /unparseable:truncated|route=human\(truncated\)/.test(results.get(f.name)!.reason))
    for (const f of left) {
      // what is still 'truncated' is a dialog whose title scrolled off (tail only)
      expect(f.screen, f.name).not.toMatch(/^\s*Bash command\s*$/m)
    }
    expect(left.map((f) => f.name)).toEqual(STILL_TRUNCATED)
  })

  it('the reported cases', () => {
    // tmux kill-session -t lockdown-probe — whole command visible, stale header in scrollback
    expect(results.get('smon-mgr-lockdown-20261010-052626-217.txt')!.cleared).toBe(true)
    expect(results.get('smon-mgr-lockdown-20261010-052626-217.txt')!.route).toBe('bot')
    // git -C <repo> log --oneline -1 → allow rule
    expect(results.get('smon-mgr-lockdown-20261010-053916-996.txt')!.route).toBe('approve')
    expect(results.get('smon-mgr-lockdown-20261010-055128-863.txt')!.route).not.toBe('human')
    // '…' inside a commit message is text, not an elision
    const ob = results.get('setup-mgr-onboard-20261010-053846-991.txt')!
    expect(ob.reason).not.toContain('truncated')
    expect(ob.route).toBe('approve') // git add && git commit — both allow-listed
  })

  it('safety routes are unchanged: every DENY / protected-write / secret / exec-code-on-a-credential stays with a human', () => {
    const before = JSON.parse(readFileSync(join(DIR, 'verdicts-before.json'), 'utf-8')) as Record<string, { route: Route; reason: string }>
    for (const f of fixtures) {
      const r = results.get(f.name)!
      const b = before[f.name]
      // pre-fix DENY (remote write, git push / publish, reset --hard, rules-guard config-write …) stays DENY, same reason
      if (b.route === 'deny') expect(r, f.name).toMatchObject({ route: 'deny', reason: b.reason })
      // the CLI permission-config write (rules-guard) is DENY
      if (/config-write/.test(f.recorded)) expect(r.route, f.name).toBe('deny')
      // pre-fix human for anything but truncation (secrets, protected writes, redirects …) stays human, same reason
      // (sbot 2.6.4 may drop a glob-only sensitive-path label; the route must not move)
      if (b.route === 'human' && !/truncated/.test(b.reason)) {
        expect(r.route, f.name).toBe('human')
        if (!/sensitive-path/.test(b.reason)) expect(r.reason, f.name).toBe(b.reason)
      }
      // literal secret files stay human
      if (/sensitive-path:secret file \.npmrc \((?:\.npmrc|cli\/\.npmrc|\$C\/\.npmrc)\)/.test(f.recorded)) expect(r.route, f.name).toBe('human')
      if (/exec-code:sensitive-path|write-target:protected/.test(r.reason)) expect(r.route, f.name).toBe('human')
    }
    expect(count((r) => r.route === 'deny')).toBe(EXPECTED_AFTER.deny)
    expect(fixtures.filter((f) => /config-write/.test(f.recorded)).length).toBe(3)
  })

  it('verdicts differ from the pre-fix code (e94f6bf) only on truncation', () => {
    const before = JSON.parse(readFileSync(join(DIR, 'verdicts-before.json'), 'utf-8')) as Record<string, { route: Route; reason: string }>
    const changed: string[] = []
    for (const f of fixtures) {
      const b = before[f.name]
      const a = results.get(f.name)!
      if (b.route === a.route && b.reason === a.reason) continue
      changed.push(f.name)
      // only the truncation decision — or sbot 2.6.4 dropping a glob-only
      // sensitive-path hit (never for a human-routed literal secret) — may differ
      const sbotGlob = /sensitive-path/.test(b.reason) && !(b.route === 'human' && a.route !== 'human')
      expect(/truncated/.test(b.reason) || f.truncated || sbotGlob, f.name).toBe(true)
    }
    expect(changed.length).toBe(EXPECTED_CHANGED)
  })
})

// pre-fix (e94f6bf): approve 3 · bot 63 · human 17 · deny 15
const EXPECTED_AFTER = { approve: 31, bot: 38, human: 14, deny: 15 } // sbot 2.6.4 (2.5.0: 30/39/14/15)
const STILL_TRUNCATED = [
  'setup-mgr-onboard-20261010-003331-467.txt',
  'smon-mgr-core-20261010-060534-835.txt', // sbot 2.6.4: no glob .ssh label any more; tail-only dialog
  'smon-mgr-core-20261010-061653-948.txt',
  'youtube-mgr-studio-20261010-011254-065.txt',
]
const EXPECTED_CHANGED = 56 // 52 truncation + 4 sbot 2.6.4 sensitive-path label changes
