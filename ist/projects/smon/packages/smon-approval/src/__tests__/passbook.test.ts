import { describe, it, expect } from 'vitest'
import {
  parseScope, formatScope, scopeApplies, validateEntry, parsePassbook, passEntriesFromPatterns,
  programWords, splitWords, matchEntry, viewFor,
  type PassEntry, type PassScope, type PassEffect, type SessionIdentity,
} from '../passbook.js'
import { evaluateTierD } from '../deterministicGate.js'
import { AutoApproveRules } from '../autoApproveRules.js'

let n = 0
function entry(scope: string, effect: PassEffect, match: PassEntry['match'], extra: Partial<PassEntry> = {}): PassEntry {
  const s = parseScope(scope)
  if (!s.ok) throw new Error(s.error)
  return { id: extra.id ?? `p_${++n}`, scope: s.value, effect, match, by: 'owner', at: extra.at ?? '2026-10-09T00:00:00Z', ...extra }
}

const worker: SessionIdentity = { name: 'smon-mgr-a-cli', profile: 'tda-worker', manager: 'smon-mgr' }
const manager: SessionIdentity = { name: 'smon-mgr', profile: 'tda-manager' }
const other: SessionIdentity = { name: 'glpkg-mgr-npm', profile: 'tda-worker', manager: 'glpkg-mgr' }

describe('parseScope / formatScope', () => {
  it.each([
    ['fleet', 'fleet'],
    ['profile:tda-manager', 'profile:tda-manager'],
    ['session:smon-mgr-a-*', 'session:smon-mgr-a-*'],
    ['session:ist--smon-mgr', 'session:smon-mgr'],
    ['session:*', 'fleet'],
    ['crew:ist--smon-mgr', 'crew:smon-mgr'],
  ])('%s → %s', (input, out) => {
    const r = parseScope(input)
    expect(r.ok && formatScope(r.value)).toBe(out)
  })
  it.each(['all', 'global', 'profile=x', 'workers-of:x', 'crew:', 'session:a b', ''])('rejects %j', (input) => {
    expect(parseScope(input).ok).toBe(false)
  })
})

describe('scopeApplies', () => {
  const cases: Array<[string, SessionIdentity, boolean]> = [
    ['fleet', worker, true],
    ['fleet', manager, true],
    ['profile:tda-worker', worker, true],
    ['profile:tda-worker', manager, false],
    ['profile:tda-manager', manager, true],
    ['session:smon-mgr-a-cli', worker, true],
    ['session:smon-mgr-a-*', worker, true],
    ['session:smon-mgr-a-*', manager, false],
    ['session:smon-mgr', manager, true],
    ['crew:smon-mgr', worker, true],
    ['crew:smon-mgr', manager, false], // crew excludes the manager itself
    ['crew:smon-mgr', other, false],
    ['profile:tda-worker', { name: 'x' }, false], // unknown profile → selector does not apply
  ]
  it.each(cases)('%s on %o → %s', (scope, who, want) => {
    const s = parseScope(scope)
    expect(s.ok && scopeApplies(s.value as PassScope, who)).toBe(want)
  })
})

describe('validateEntry / parsePassbook', () => {
  it('accepts a well-formed entry', () => {
    expect(validateEntry(entry('fleet', 'pass', { cmd: 'git status' }))).toBeNull()
  })
  it.each<[string, unknown]>([
    ['bad effect', { ...entry('fleet', 'pass', { cmd: 'x' }), effect: 'allow' }],
    ['bad regex', entry('fleet', 'pass', { re: '(' })],
    ['two matchers', { ...entry('fleet', 'pass', { cmd: 'x' }), match: { cmd: 'x', re: 'y' } }],
    ['relative script', entry('fleet', 'pass', { script: 'esc.sh' })],
    ['answer:crew without cmd', entry('crew:smon-mgr', 'pass', { re: 'x' }, { answer: 'crew' })],
  ])('rejects %s', (_label, e) => {
    expect(validateEntry(e)).not.toBeNull()
  })
  it('owner 2026-10-09: answer:crew / imessenger cancel pass entries may be stored under any scope', () => {
    expect(validateEntry(entry('crew:smon-mgr', 'pass', { cmd: 'imessenger send' }, { answer: 'crew' }))).toBeNull()
    expect(validateEntry(entry('fleet', 'pass', { cmd: 'imessenger send' }, { answer: 'crew' }))).toBeNull()
    expect(validateEntry(entry('profile:tda-manager', 'pass', { cmd: 'imessenger send' }, { answer: 'crew' }))).toBeNull()
    expect(validateEntry(entry('fleet', 'pass', { cmd: 'imessenger cancel' }))).toBeNull()
  })
  it('refuses an unknown schemaVersion and drops invalid / duplicate entries', () => {
    expect(parsePassbook({ schemaVersion: 2, entries: [] }).ok).toBe(false)
    const good = entry('fleet', 'pass', { cmd: 'ls' }, { id: 'p_a' })
    const r = parsePassbook({ schemaVersion: 1, entries: [good, { ...good }, { id: 'p_b' }] })
    expect(r.ok && r.entries.map((e) => e.id)).toEqual(['p_a'])
    expect(r.ok && r.invalid.map((i) => i.error)).toEqual(['duplicate id', expect.any(String)])
  })
})

describe('command normalization (temporary, TODO P4)', () => {
  it.each<[string, string[]]>([
    ["imessenger send smon-mgr '[COMPLETE] x y'", ['imessenger', 'send', 'smon-mgr', '[COMPLETE] x y']],
    ['timeout 30 /usr/bin/git -C /r status --short', ['git', '/r', 'status']],
    ['FOO=1 nice -n 5 npm run build', ['npm', 'run', 'build']],
  ])('%s', (text, want) => {
    expect(programWords(splitWords(text))).toEqual(want)
  })
})

describe('matchEntry', () => {
  const hashes: Record<string, string> = { '/home/u/bin/esc.sh': 'a'.repeat(64) }
  const ctx = { hashFile: (p: string) => hashes[p] ?? null, managerOf: (s: string) => ({ 'smon-mgr-a-cli': 'smon-mgr', 'glpkg-mgr-npm': 'glpkg-mgr' } as Record<string, string>)[s] }
  const cases: Array<[string, PassEntry, string, SessionIdentity, boolean]> = [
    ['cmd prefix', entry('fleet', 'pass', { cmd: 'imessenger send' }), "imessenger send x 'hi'", worker, true],
    ['cmd other subcommand', entry('fleet', 'pass', { cmd: 'imessenger send' }), 'imessenger approve x 1', worker, false],
    ['cmd through wrapper', entry('fleet', 'pass', { cmd: 'npm run' }), 'timeout 60 npm run build', worker, true],
    ['re case-sensitive', entry('fleet', 'pass', { re: '^git status' }), 'GIT STATUS', worker, false],
    ['re legacy ignoreCase', entry('fleet', 'pass', { re: '^git status', ignoreCase: true }), 'GIT STATUS', worker, true],
    ['script direct', entry('fleet', 'pass', { script: '/home/u/bin/esc.sh' }), '/home/u/bin/esc.sh a', worker, true],
    ['script via bash', entry('fleet', 'pass', { script: '/home/u/bin/esc.sh' }), 'bash /home/u/bin/esc.sh', worker, true],
    ['script bash -c is not a run', entry('fleet', 'pass', { script: '/home/u/bin/esc.sh' }), 'bash -c /home/u/bin/esc.sh', worker, false],
    ['script hash ok', entry('fleet', 'pass', { script: '/home/u/bin/esc.sh', sha256: 'a'.repeat(64) }), '/home/u/bin/esc.sh', worker, true],
    ['script hash changed', entry('fleet', 'pass', { script: '/home/u/bin/esc.sh', sha256: 'b'.repeat(64) }), '/home/u/bin/esc.sh', worker, false],
    ['answer:crew own worker', entry('crew:smon-mgr', 'pass', { cmd: 'imessenger send' }, { answer: 'crew' }), 'imessenger send smon-mgr-a-cli 1', manager, true],
    ['answer:crew other team', entry('crew:smon-mgr', 'pass', { cmd: 'imessenger send' }, { answer: 'crew' }), 'imessenger send glpkg-mgr-npm 1', manager, false],
    ['answer:crew worker → manager', entry('crew:smon-mgr', 'pass', { cmd: 'imessenger send' }, { answer: 'crew' }), 'imessenger send smon-mgr done', worker, false],
  ]
  it.each(cases)('%s', (_l, e, text, who, want) => {
    expect(matchEntry(e, { text }, who, ctx)).toBe(want)
  })
})

describe('viewFor().judge — scope × effect × precedence', () => {
  type Row = [string, PassEntry[], SessionIdentity, string, PassEffect | null, string | null]
  const rows: Row[] = [
    ['no entries', [], worker, 'ls', null, null],
    ['fleet pass', [entry('fleet', 'pass', { cmd: 'ls' }, { id: 'a' })], worker, 'ls -la', 'pass', 'a'],
    ['scope not applicable', [entry('crew:glpkg-mgr', 'pass', { cmd: 'ls' }, { id: 'a' })], worker, 'ls', null, null],
    // §10-10: a wide block beats a narrow pass
    ['fleet block > session pass', [
      entry('fleet', 'block', { cmd: 'tmux send-keys' }, { id: 'blk' }),
      entry('session:smon-mgr-a-cli', 'pass', { cmd: 'tmux send-keys' }, { id: 'ps' }),
    ], worker, 'tmux send-keys -t x Enter', 'block', 'blk'],
    ['hold > pass', [
      entry('fleet', 'pass', { cmd: 'git' }, { id: 'p' }),
      entry('profile:tda-worker', 'hold', { cmd: 'git push' }, { id: 'h' }),
    ], worker, 'git push origin', 'hold', 'h'],
    ['block > hold', [
      entry('crew:smon-mgr', 'hold', { cmd: 'rm' }, { id: 'h' }),
      entry('fleet', 'block', { re: '^rm -rf /$' }, { id: 'b' }),
    ], worker, 'rm -rf /', 'block', 'b'],
    ['same effect: narrower scope is representative', [
      entry('fleet', 'pass', { cmd: 'npm' }, { id: 'f' }),
      entry('crew:smon-mgr', 'pass', { cmd: 'npm test' }, { id: 'c' }),
      entry('session:smon-mgr-a-cli', 'pass', { cmd: 'npm' }, { id: 's' }),
    ], worker, 'npm test', 'pass', 's'],
    ['same effect and scope: newest wins', [
      entry('fleet', 'pass', { cmd: 'npm' }, { id: 'old', at: '2026-01-01T00:00:00Z' }),
      entry('fleet', 'pass', { cmd: 'npm' }, { id: 'new', at: '2026-10-01T00:00:00Z' }),
    ], worker, 'npm ci', 'pass', 'new'],
    ['whole entries do not apply to segments', [entry('fleet', 'pass', { re: 'x' }, { id: 'w', reach: 'whole' })], worker, 'x', null, null],
  ]
  it.each(rows)('%s', (_l, entries, who, text, effect, id) => {
    const j = viewFor(entries, who).judge({ text })
    expect(j?.effect ?? null).toBe(effect)
    expect(j?.entry.id ?? null).toBe(id)
  })
})

describe('passEntriesFromPatterns (legacy adapter)', () => {
  it('maps regexes to fleet pass entries, case-insensitive, skipping invalid ones', () => {
    const es = passEntriesFromPatterns(['^git status', '(bad'])
    expect(es).toHaveLength(1)
    expect(es[0]).toMatchObject({ scope: { kind: 'fleet' }, effect: 'pass', match: { re: '^git status', ignoreCase: true } })
    expect(viewFor(es, worker).judge({ text: 'GIT STATUS' })?.effect).toBe('pass')
  })
})

describe('evaluateTierD with a passbook', () => {
  const bash = (target: string) => ({ type: 'bash', action: 'execute', target, fullMatch: target } as never)
  const gate = (target: string, entries: PassEntry[], extra: Record<string, unknown> = {}) =>
    evaluateTierD('smon-mgr-a-cli', bash(target), { passbook: entries, identity: worker, ...extra })

  it('no passbook → legacy behaviour unchanged', () => {
    const rules = new AutoApproveRules(['^imessenger '])
    const a = evaluateTierD('w', bash("imessenger send m 'x'"), { autoApproveRules: rules })
    const b = evaluateTierD('w', bash("imessenger send m 'x'"), { autoApproveRules: rules, passbook: [] })
    expect(b).toEqual(a)
    expect(a.outcome).toBe('MATCH')
  })

  it('pass → MATCH with entry id', () => {
    const v = gate('npm run build', [entry('crew:smon-mgr', 'pass', { cmd: 'npm run' }, { id: 'npmr' })])
    expect(v).toMatchObject({ outcome: 'MATCH', reason: 'tierD:passbook:npmr', entry: 'npmr' })
  })

  it('block → DENY even when a legacy rule would pass', () => {
    const v = gate('tmux send-keys -t x Enter', [entry('fleet', 'block', { cmd: 'tmux send-keys' }, { id: 'tk' })], {
      autoApproveRules: new AutoApproveRules(['^tmux ']),
    })
    expect(v).toMatchObject({ outcome: 'DENY', reason: 'tierD:deny:passbook:tk' })
  })

  it('hold → human-only NO_MATCH even when SAFE would pass', () => {
    const v = gate('ls -la', [entry('fleet', 'hold', { cmd: 'ls' }, { id: 'h' })])
    expect(v).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true, reason: 'tierD:no-match:passbook-hold:h' })
  })

  it('compound: every segment passes (passbook + SAFE) → MATCH; a held segment → human', () => {
    const es = [entry('fleet', 'pass', { cmd: 'skit prompt' }, { id: 's' })]
    expect(gate('skit prompt show x && ls', es).outcome).toBe('MATCH')
    const held = [...es, entry('fleet', 'hold', { cmd: 'ls' }, { id: 'h' })]
    expect(gate('skit prompt show x && ls', held)).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true })
  })

  it('a segment block anywhere in a compound → DENY', () => {
    const v = gate('ls && tmux send-keys -t x y', [entry('fleet', 'block', { cmd: 'tmux send-keys' }, { id: 'tk' })])
    expect(v).toMatchObject({ outcome: 'DENY', entry: 'tk' })
  })

  it('built-in safety outranks a passbook pass (rules-guard, output redirect)', () => {
    const es = [entry('fleet', 'pass', { cmd: 'smon' }), entry('fleet', 'pass', { cmd: 'grep' })]
    expect(gate("smon allow add '^x'", es).outcome).not.toBe('MATCH')
    expect(gate('grep a b > out.txt', es)).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true })
    expect(gate('grep a b > /etc/out', es).outcome).toBe('DENY') // sbot built-in
  })

  // §10-1 (P1 part): unparseable — a segment pass cannot reach it (TODO P4); a whole block can.
  it('unparseable executing heredoc: pass entries do not reach it; whole block does', () => {
    const cmd = "cd /tmp/x; python3 -I - <<'EOF'\nprint(1)\nEOF"
    const v = gate(cmd, [entry('fleet', 'pass', { cmd: 'python3' }), entry('fleet', 'pass', { re: 'python3' }, { reach: 'whole' })])
    expect(v.outcome).toBe('NO_MATCH')
    const b = gate(cmd, [entry('fleet', 'block', { re: 'python3 -I -' }, { id: 'wb', reach: 'whole' })])
    expect(b).toMatchObject({ outcome: 'DENY', entry: 'wb' })
  })

  // §10-4 (P1 part): answering another session's prompt only for one's own crew.
  it('owner 2026-10-09: imessenger to ANY session passes (built-in, caller–target relation irrelevant)', () => {
    const es = [entry('crew:smon-mgr', 'pass', { cmd: 'imessenger send' }, { id: 'ans', answer: 'crew' })]
    const ctx = { passbookContext: { managerOf: (s: string) => (s.startsWith('smon-mgr-') ? 'smon-mgr' : 'glpkg-mgr') } }
    const mine = evaluateTierD('smon-mgr', bash('imessenger send smon-mgr-a-cli 1'), { passbook: es, identity: manager, ...ctx })
    expect(mine.outcome).toBe('MATCH')
    const theirs = evaluateTierD('smon-mgr', bash('imessenger send glpkg-mgr-npm 1'), { passbook: es, identity: manager, ...ctx })
    expect(theirs).toMatchObject({ outcome: 'MATCH', reason: 'tierD:builtin:messaging[imessenger]' })
  })

  it('identity defaults to the session name (session: scope)', () => {
    const v = evaluateTierD('smon-mgr-a-cli', bash('npm test'), { passbook: [entry('session:smon-mgr-a-cli', 'pass', { cmd: 'npm test' }, { id: 'me' })] })
    expect(v.entry).toBe('me')
  })
})
