import { describe, it, expect } from 'vitest'
import { evaluateTierD, type TierDOptions } from '../deterministicGate.js'
import { parseScope, viewFor, type PassEntry, type PassEffect } from '../passbook.js'
import type { CommandAnalyzer } from '../analyzerContract.js'
// The real analyzer (local checkout, 49c0969 — not yet released). Test-only
// read of its source; the package itself takes it injected (TierDOptions.analyzer).
import { analyze, programWords } from '../../../command-analyzer/src/index.js'

const analyzer = { analyze, programWords } as unknown as CommandAnalyzer
const SP = '/tmp/claude-1000/-home-u-proj/sid/scratchpad'
const WS = '/home/u/proj'
const session = { workspace: WS, scratchpad: SP, realpath: (p: string) => p }
const HOME = '/home/u'

let n = 0
const entry = (scope: string, effect: PassEffect, match: PassEntry['match'], extra: Partial<PassEntry> = {}): PassEntry => {
  const s = parseScope(scope)
  if (!s.ok) throw new Error(s.error)
  return { id: extra.id ?? `p_${++n}`, scope: s.value, effect, match, by: 'owner', at: '2026-10-09T00:00:00Z', ...extra }
}
const bash = (t: string) => ({ type: 'bash', action: 'execute', target: t, fullMatch: t } as never)
const who = { name: 'smon-mgr-a-xref', profile: 'tda-worker', manager: 'smon-mgr' }
const gate = (t: string, entries: PassEntry[] = [], extra: Partial<TierDOptions> = {}) =>
  evaluateTierD(who.name, bash(t), { analyzer, passbook: entries, identity: who, session, home: HOME, unparseableRouting: 'policy', ...extra })

const pbSkit = [entry('fleet', 'pass', { cmd: 'skit prompt' }, { id: 'skit' })]

describe('P4: unparseable → per-segment judgment via command-analyzer', () => {
  // §10-2 real incident (smon-mgr-a-xref 08:02:19): for-loop over $(…) pipelines
  const forLoop = `for p in $(skit prompt list 2>/dev/null | grep -oE '^[ ]*[a-z0-9:_-]+' | sort -u); do skit prompt show $p 2>/dev/null | grep -nE "settings|allowedTools" | sed "s|^|$p: |"; done | head -40`

  it('for-loop: every segment passes (passbook skit prompt + sed print, SAFE readers) → MATCH', () => {
    // sed is not sbot-SAFE (it can write in place) → its own entry
    const v = gate(forLoop, [...pbSkit, entry('fleet', 'pass', { re: '^sed "s\\|' }, { id: 'sedp' })])
    expect(v.outcome).toBe('MATCH')
    expect(v.reason).toMatch(/^tierD:analyzed\[passbook:skit\|safe:.*passbook:sedp/)
  })

  it('for-loop with an unmatched segment (sed) → bot, and the evidence names it', () => {
    const v = gate(forLoop, pbSkit)
    expect(v).toMatchObject({ outcome: 'NO_MATCH' })
    expect(v.reason).toContain('?:sed')
  })

  it('for-loop without the skit entry → NO_MATCH for the bot (not human)', () => {
    const v = gate(forLoop)
    expect(v.outcome).toBe('NO_MATCH')
    expect(v.humanOnly).toBeFalsy()
    expect(v.reason).toMatch(/^tierD:no-match:analyzed\[/)
  })

  it('without an analyzer the legacy unparseable routing is unchanged', () => {
    const a = evaluateTierD(who.name, bash(forLoop), { session, home: HOME, unparseableRouting: 'policy' })
    expect(a.reason).toMatch(/^tierD:no-match:unparseable:/)
  })

  // §10-1 owner case (smon-mgr-audit 07:54:25): executing heredoc in the own scratchpad
  it("cd <SP>; python3 -I - <<'EOF' … → bot (exec-code), never human-only", () => {
    const cmd = `cd ${SP}; python3 -I - <<'EOF'\nimport glob\nprint(1)\nEOF`
    const v = gate(cmd, [entry('fleet', 'pass', { cmd: 'python3' })])
    expect(v.outcome).toBe('NO_MATCH')
    expect(v.humanOnly).toBeFalsy()
    expect(v.reason).toContain('exec-code:python3')
  })

  it('data heredoc (cat <<EOF > SP file) with all segments passing → MATCH', () => {
    const v = gate(`cat > ${SP}/notes.txt <<'EOF'\nhello\nEOF`, [entry('fleet', 'pass', { cmd: 'cat' })])
    // a redirect into the scratchpad is fine (owner decision B)
    expect(v.outcome).toBe('MATCH')
  })

  it('$( ) substitution: inner commands are judged too', () => {
    const ok = gate('echo "$(git rev-parse HEAD)"', [entry('fleet', 'pass', { cmd: 'git rev-parse' })])
    expect(ok.outcome).toBe('MATCH')
    const blk = gate('echo "$(tmux send-keys -t x Enter)"', [entry('fleet', 'block', { cmd: 'tmux send-keys' }, { id: 'tk' })])
    expect(blk).toMatchObject({ outcome: 'DENY', entry: 'tk' })
  })

  it('a passbook hold on any inner segment → human', () => {
    const v = gate('for f in a b; do git log -1 $f; done', [entry('fleet', 'hold', { cmd: 'git log' }, { id: 'h' })])
    expect(v).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true, entry: 'h' })
  })

  // §10-9: write targets the analyzer cannot resolve
  it('cp to an unresolved variable → human; to a literal scratchpad var → judged', () => {
    const bad = gate('for f in $(ls); do cp $f $X/; done', [entry('fleet', 'pass', { cmd: 'cp' }), entry('fleet', 'pass', { cmd: 'ls' })])
    expect(bad).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true })
    expect(bad.reason).toContain('write-target')
    const good = gate(`S=${SP}; for f in $(ls); do cp $f $S/; done`, [entry('fleet', 'pass', { cmd: 'cp' }), entry('fleet', 'pass', { cmd: 'ls' })])
    expect(good.outcome).toBe('MATCH')
  })

  it('a write outside workspace/scratchpad → human', () => {
    const v = gate('for f in a; do echo x > /etc/$f.conf; done', [entry('fleet', 'pass', { cmd: 'echo' })])
    expect(v.outcome).not.toBe('MATCH')
  })

  it('remote write inside a loop → DENY', () => {
    expect(gate('for b in main; do git push origin $b; done').outcome).toBe('DENY')
  })

  it.each([
    ['opaque eval', 'for x in a; do eval "$x"; done'],
    ['sensitive env', 'for x in a; do PATH=/tmp/evil:$PATH ls; done'],
    ['truncated', 'for x in a; do ls …'],
  ])('%s → stays on the legacy human-only routing', (_l, cmd) => {
    const v = gate(cmd, [entry('fleet', 'pass', { cmd: 'ls' })])
    expect(v.outcome).not.toBe('MATCH')
  })

  it('built-in rules-guard still outranks (write to the real ~/.ist/smon in a loop)', () => {
    const v = gate(`for f in a; do cp $f ${HOME}/.ist/smon/x; done`, [entry('fleet', 'pass', { cmd: 'cp' })])
    expect(v.outcome).toBe('DENY')
  })
})

describe('P4: passbook cmd: matching uses the analyzer programWords', () => {
  it('wrappers handled the bash-accurate way (timeout duration, env assignments)', () => {
    const view = viewFor([entry('fleet', 'pass', { cmd: 'npm test' }, { id: 'npm' })], who)
    const ctx = { programWords }
    expect(view.judge({ text: 'timeout 60 npm test' }, ctx)?.entry.id).toBe('npm')
    expect(view.judge({ text: 'env FOO=1 npm test' }, ctx)?.entry.id).toBe('npm')
    expect(view.judge({ text: 'command x=1 npm test' }, ctx)).toBeNull() // `x=1` IS the program after `command`
  })
})
