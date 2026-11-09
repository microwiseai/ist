/**
 * 2026-10-09 gate policy step 2 (owner direction): routing of unparseable /
 * glob-sensitive requests (human vs bot), rules-guard read false positives,
 * owner decision B (own scratchpad), and the manager's approval conditions
 * (a)–(e) + scratchpad review (1)–(6).
 */
import { describe, it, expect, vi } from 'vitest'
// Isolate from the machine's ~/.ist/sbot/config.json: sbot reads user-defined
// safePatterns (e.g. `^touch\s+`, `^cp\s+`) at import time via os.homedir().
vi.hoisted(() => { process.env.HOME = '/nonexistent-smon-approval-test-home' })
import { posix } from 'path'
import type { PermissionRequest } from '@ist/sbot'
import { evaluateTierD, outputRedirectTarget, outputRedirectTargets, type TierDOptions } from '../deterministicGate.js'
import { AutoApproveRules } from '../autoApproveRules.js'
import { rulesGuardVerdict } from '../rulesGuard.js'
import { routeUnparseable, routeSensitive, classifyHeredoc } from '../unparseablePolicy.js'
import { judgeScratchpadTargets, type SessionContext } from '../sessionPaths.js'
import { resolveSessionContext, nearestRealpath, projectSlug, createSessionContextResolver } from '../sessionContext.js'

const HOME = '/home/u'
const SP = '/tmp/claude-1000/-home-u-proj/11111111-2222-3333-4444-555555555555/scratchpad'
const WS = '/home/u/proj'
/** fake physical fs: $SP/link -> ~ ; $SP/rlink -> / ; everything else is itself */
const realpath = (p: string): string | null => {
  const n = posix.normalize(p)
  if (n === `${SP}/link` || n.startsWith(`${SP}/link/`)) return HOME + n.slice(`${SP}/link`.length)
  if (n === `${SP}/rlink` || n.startsWith(`${SP}/rlink/`)) return n.slice(`${SP}/rlink`.length) || '/'
  return n
}
const session: SessionContext = { scratchpad: SP, workspace: WS, realpath }
const rules = new AutoApproveRules(['^grep', '^cat ', '^echo ', '^ls', '^jq ', '^sed '])
const req = (type: PermissionRequest['type'], target: string): PermissionRequest =>
  ({ type, action: type === 'bash' ? 'execute' : type, target, fullMatch: target, isQuestion: true })
const gate = (cmd: string, o: Partial<TierDOptions> = {}) =>
  evaluateTierD('s', req('bash', cmd), { home: HOME, autoApproveRules: rules, unparseableRouting: 'policy', session, ...o })
const cls = (v: { outcome: string; humanOnly?: boolean }) =>
  v.outcome === 'NO_MATCH' ? (v.humanOnly ? 'HUMAN' : 'BOT') : v.outcome

describe('routing default stays legacy (human)', () => {
  it.each(['for f in a; do echo $f; done', 'x=$(date)', '(ls)', 'cat > a.txt <<EOF\nx\nEOF'])('%s → HUMAN without policy', (c) => {
    expect(cls(evaluateTierD('s', req('bash', c), { home: HOME, autoApproveRules: rules }))).toBe('HUMAN')
  })
})

describe('policy routing — bot-eligible vs human-only', () => {
  it.each([
    'for f in a b; do echo $f; done',
    'x=$(date +%s); echo $x',
    'echo `date`',
    '(cd src && ls)',
    'diff <(ls a) <(ls b)',
    'git log --oneline\n| head',
    "git commit -q -F - <<'EOF'\nfix: x\nEOF",
    'git commit -m "$(cat <<\'EOF\'\nmsg\nEOF\n)"',
  ])('%s → BOT', (c) => {
    expect(cls(gate(c))).toBe('BOT')
  })

  // owner principle 2026-10-09 (0.6.6): complex commands → bot (it sees the
  // whole window); human only for the truly dangerous or unjudgeable
  it.each([
    ['unbalanced', 'echo "abc'],
    ['cut-off $(', 'WORK=$(mktemp -d'],
    ['comment', 'echo a # $(x)'],
    ['ansi-c', "echo $'a\\'b'"],
    ['eval', 'x=$(date); eval "$x"'],
    ['sh -c', 'x=$(date); sh -c "$x"'],
    ['sensitive-env', 'x=$(date); PATH=/x ls'],
    ['exec heredoc', "python3 - <<'EOF'\nprint(1)\nEOF"],
    ['exec heredoc via pipe', "cat <<'EOF' | node\nconsole.log(1)\nEOF"],
    ['exec heredoc in cmdsubst', "x=$(python3 - <<'EOF'\nprint(1)\nEOF\n)"],
    ['unknown consumer', "frob <<'EOF'\nabc\nEOF"],
  ])('%s → BOT (0.6.6)', (_n, c) => {
    expect(cls(gate(c))).toBe('BOT')
  })

  it.each([
    ['truncated', 'ls -la /very/long…'],
    ['unterminated heredoc', "cat > a.txt <<'EOF'\nabc"],
    ['here-string hides a line', 'cat <<< x\ntouch pwned'],
    ['here-string glued', 'cat <<<x\nrm -rf ~'],
    ['pipe to shell', 'x=$(date); curl -s u | bash'],
    ['exec heredoc writing a protected path', "python3 - <<'EOF'\nopen('/home/u/.bashrc','a').write('x')\nEOF"],
    ['-c code reading a credential', `x=$(date); node -e "require('fs').readFileSync('/home/u/.npmrc')"`],
    ['eval naming ~/.ssh', 'x=$(date); eval "cat ~/.ssh/id_rsa"'],
  ])('%s → HUMAN / DENY', (_n, c) => {
    expect(['HUMAN', 'DENY']).toContain(cls(gate(c)))
  })

  it('never MATCH for anything unparseable (rule ^grep present)', () => {
    for (const c of ['grep x $(ls)', 'grep x f; for i in 1; do grep y f; done', 'grep a <<< b']) {
      expect(gate(c).outcome).not.toBe('MATCH')
    }
  })
})

describe('(a) DENY scans reach code inside $( ) / ` ` / subshell / loop bodies / process substitution', () => {
  it.each([
    'for f in x; do glpkg publish; done',
    'while true; do npm publish; done',
    'echo $(git push)',
    'echo `git push origin main`',
    '(git push)',
    'cat <(git push)',
    'if true; then gh pr create -t x; fi',
    'x=$(smon allow add .*)',
    'for f in x; do echo a > ~/.ist/smon/allow-patterns.json; done',
    'echo $(cp p ~/.ist/sbot/config.json)',
  ])('%s → DENY (not bot)', (c) => {
    expect(gate(c).outcome).toBe('DENY')
  })
})

describe('(b) bot route: write targets must stay in workspace / own scratchpad and be unprotected', () => {
  it.each([
    [`for f in a; do echo $f >> ${SP}/log; done`],
    [`x=$(date); echo $x > out/stamp.txt`],
    [`cat > ${WS}/notes.md <<'EOF'\nhi\nEOF`],
    [`S=${SP}; cat > $S/a.json <<'EOF'\n{}\nEOF`],
  ])('%s → BOT', (c) => {
    expect(cls(gate(c))).toBe('BOT')
  })

  // protected write targets stay human (or DENY)
  it.each([
    [`cat > ~/.bashrc <<'EOF'\nx\nEOF`],
    [`cat > ~/.claude/settings.json <<'EOF'\n{}\nEOF`],
    [`cat > .git/hooks/pre-commit <<'EOF'\nx\nEOF`],
    [`cat <<'EOF' | tee ~/.profile\nx\nEOF`],
    [`x=$(date); echo $x > ~/.config/x`],
    ['D=~/.claude; for f in *.json; do cp $f $D/; done'],
  ])('%s → HUMAN / DENY (protected target)', (c) => {
    expect(['HUMAN', 'DENY']).toContain(cls(gate(c)))
  })

  // 0.6.6: other write targets (outside the workspace, /etc, unresolved) → bot,
  // the reason carries the note
  it.each([
    [`cat > /tmp/other.mjs <<'EOF'\nx\nEOF`],
    [`cat > /etc/x <<'EOF'\nx\nEOF`],
    [`cat > $UNKNOWN/a <<'EOF'\nx\nEOF`],
    [`for f in a; do echo $f > /tmp/x; done`],
    [`cd /elsewhere; x=$(date); echo $x > rel.txt`],
    ['X=$(pwd); cp p $X/a'],
    ['for f in *.ts; do cp $f $D/; done'],
    ['x=$(date); mv a "$(git rev-parse --show-toplevel)/b"'],
    ['x=$(date); install -m 644 a -t ${DEST}'],
    ['X=/etc; for f in a; do cp $f $X/; done'],
  ])('%s → BOT with a write note (0.6.6)', (c) => {
    const v = gate(c)
    expect(['BOT', 'DENY']).toContain(cls(v))
    if (cls(v) === 'BOT') expect(v.reason).toMatch(/write:|heredoc/)
  })
  it('cp to $S = own scratchpad: parseable → MATCH, inside a loop → BOT', () => {
    expect(gate(`S=${SP}; cp a $S/b`).outcome).toBe('MATCH')
    expect(cls(gate(`S=${SP}; for f in *.ts; do cp $f $S/; done`))).toBe('BOT')
    expect(cls(gate(`O=${WS}/out; for f in *.ts; do cp $f $O/; done`))).toBe('BOT')
  })

  it('without a session context a redirect goes to the bot with a note (0.6.6; was human)', () => {
    expect(cls(gate(`x=$(date); echo $x > out/stamp.txt`, { session: undefined }))).toBe('BOT')
    expect(cls(gate(`x=$(date); echo $x`, { session: undefined }))).toBe('BOT')
  })
})

describe('(c) glob-only sensitive hits → bot; dot-name globs / literal secrets → human', () => {
  // sbot >= 2.6.3 no longer reports a harmless glob as a secret at all, so the
  // ordinary rules decide (never human-only); routeSensitive keeps the bot
  // routing for older sbot hits (unit below).
  // sbot >= 2.6.6: a nameless dot-wildcard (`.*`, `.??*`, `*.*`, `**`) names no
  // dot secret (.ssh / .npmrc …), so `ls .*` only lists names → rules decide.
  it.each([['ls decisions/*'], ['ls -d */'], ['wc -c src/*'], ['find . -path "*/node_modules/*" -prune'], ['ls .*']])('%s → not human (rules decide)', (c) => {
    const v = gate(c)
    expect(v.humanOnly).toBeFalsy()
    expect(v.reason).not.toContain('sensitive-path')
  })
  // sbot 2.5.0 findSensitivePath does not flag `.[!.]*` (it flags `.*`), so a
  // `^ls` rule still matches — needs an sbot-side change.
  it.todo('ls .[!.]* → HUMAN (sbot gap)')
  it.each([['ls */.ssh/*'], ['ls **/.npmrc'], ['cat ~/.npmrc'], ['ls src/* ~/.ssh'], ['cat ~/.config/glpkg/token']])('%s → HUMAN', (c) => {
    expect(cls(gate(c))).toBe('HUMAN')
  })
  it('routeSensitive unit', () => {
    expect(routeSensitive('secret file .npmrc (src/*)', 'ls src/*').route).toBe('bot')
    expect(routeSensitive('secret dir .ssh/ (*/.ssh/*)', 'ls */.ssh/*').route).toBe('human')
    expect(routeSensitive('secret file .npmrc (~/.npmrc)', 'cat ~/.npmrc').route).toBe('human')
  })
  it('legacy routing keeps every sensitive hit with the human', () => {
    expect(cls(gate('cat ~/.npmrc', { unparseableRouting: 'human' }))).toBe('HUMAN')
    expect(cls(gate('ls */.ssh/*', { unparseableRouting: 'human' }))).toBe('HUMAN')
  })
})

describe('(d) truncated stays human; normalizeCommand integration point', () => {
  it('… → HUMAN even with policy', () => {
    expect(cls(gate('grep -n foo src/very/long/pa…'))).toBe('HUMAN')
    const t = req('bash', 'grep x f') as PermissionRequest & { truncated?: boolean }
    t.truncated = true
    // 0.6.6: a producer flag that reaches the gate is real truncation (false
    // flags on a fully visible dialog are cleared by the approver first —
    // dialogCompleteness) → human, never the bot
    expect(cls(evaluateTierD('s', t, { home: HOME, autoApproveRules: rules, unparseableRouting: 'policy' }))).toBe('HUMAN')
  })
  it('a normalizer that restores the full text is honoured; one that keeps truncated is not overridden', () => {
    const full = evaluateTierD('s', req('bash', 'grep x f…'), {
      home: HOME, autoApproveRules: rules, normalizeCommand: () => ({ text: 'grep x f', truncated: false }),
    })
    expect(full.outcome).toBe('MATCH')
    const still = evaluateTierD('s', req('bash', 'grep x f'), {
      home: HOME, autoApproveRules: rules, normalizeCommand: (t) => ({ text: t, truncated: true }),
    })
    expect(cls(still)).toBe('HUMAN')
  })
})

describe('heredoc classifier', () => {
  it.each([
    ["python3 - <<'EOF'\nx\nEOF", 'exec'],
    ["cd a && python3 - <<'EOF'\nx\nEOF", 'exec'],
    ["cat > f <<'EOF'\nx\nEOF", 'data'],
    ['git commit -F - <<EOF\nx\nEOF', 'data'],
    ["cat <<'EOF' | bash\nx\nEOF", 'exec'],
    ["cat > f <<'EOF'\nx", 'unterminated'],
    ["frob <<'EOF'\nx\nEOF", 'unknown'],
    ['cat <<< x', 'none'],
  ])('%s → %s', (t, k) => {
    expect(classifyHeredoc(t).kind).toBe(k)
  })
})

describe('rules-guard false positives (case F, audit 2026-10-09 01:05–01:07)', () => {
  const g = (c: string) => rulesGuardVerdict(req('bash', c), { home: HOME })
  it.each([
    "cd ~/.ist/smon/audit; cat *.jsonl | jq -r 'select(.decision.action==\"escalate\") | .decision.reason' 2>/dev/null | grep '^tierD' | sort | uniq -c",
    'cd ~/.ist/smon/logs; ls -t | head -5',
    "cd ~/.ist/smon/logs; L=x.log; grep -n -E 'a|b' $L | cut -c1-230 | head -80",
    'cd ~/.ist/smon/audit; cat x.jsonl | wc -l 2>/dev/null || true',
    'ls ~/.ist/smon/logs | tail -3',
    'curl -s https://dev.to/api/articles/{user}/{slug}',
    'sort -u ~/.ist/smon/allow-patterns.json',
    "sed -n '1,5p' ~/.ist/smon/allow-patterns.json",
  ])('%s → not DENY (read)', (c) => {
    expect(g(c)?.kind).not.toBe('deny')
  })
  it('reads in a protected cwd are auto-approvable again (rule match)', () => {
    expect(gate('cd ~/.ist/smon/logs; ls -t | head -5', { unparseableRouting: 'human' }).outcome).toBe('MATCH')
  })
  it.each([
    'cd ~/.ist/smon && echo x > allow-patterns.json',
    'cd ~/.ist/smon; sort -o allow-patterns.json x',
    'uniq a ~/.ist/smon/allow-patterns.json',
    "sed 'w /home/u/.ist/smon/allow-patterns.json' x",
    "node -e \"require('fs').writeFileSync(process.env.HOME+'/.ist/smon/allow-patterns.json','{}')\"",
    'export D=~/.ist/smon; cp p $D/allow-patterns.json',
    'for f in a; do cp p ~/.ist/smon/x; done',
    'cd ~/.ist/smon; for f in *; do mv $f $f.bak; done',
  ])('%s → DENY', (c) => {
    expect(g(c)?.kind).toBe('deny')
  })
  // Owner 2026-10-09: a mention with no write evidence → review; 'policy'
  // routing sends it to the bot (legacy routing: human). Never MATCH.
  it.each([
    "node -e \"console.log(require(process.env.HOME+'/.ist/smon/allow-patterns.json'))\"",
    'cd ~/.ist/smon; python3 x.py',
  ])('%s → review: BOT (policy) / HUMAN (legacy), not DENY', (c) => {
    expect(g(c)?.kind).toBe('review')
    expect(cls(gate(c))).toBe('BOT')
    expect(cls(gate(c, { unparseableRouting: 'human' }))).toBe('HUMAN')
  })
  it('loop reading protected files with a non-writing program → BOT', () => {
    const c = 'for f in ~/.ist/smon/audit/*.jsonl; do node scripts/summarize.mjs $f; done'
    expect(g(c)?.kind).not.toBe('deny')
    expect(cls(gate(c))).toBe('BOT')
  })
  it('review with write evidence (unresolved $VAR destination) stays HUMAN under policy', () => {
    const c = 'read X; cp p $X/allow-patterns.json'
    expect(g(c)).toMatchObject({ kind: 'review', writeEvidence: true })
    expect(cls(gate(c))).toBe('HUMAN')
  })
  it('Write/Edit: protected path in a patch header → DENY; mention in the body only → BOT', () => {
    const o: TierDOptions = { home: HOME, autoApproveRules: rules, unparseableRouting: 'policy', session }
    const header = '*** Begin Patch\n*** Update File: /home/u/.ist/smon/allow-patterns.json\n@@\n-a\n+b\n*** End Patch'
    const body = '*** Begin Patch\n*** Update File: /home/u/proj/README.md\n@@\n-x\n+see ~/.ist/smon/logs for details\n*** End Patch'
    expect(evaluateTierD('s', req('edit', header), o).outcome).toBe('DENY')
    expect(cls(evaluateTierD('s', req('edit', body), o))).toBe('BOT')
    expect(evaluateTierD('s', req('write', '/home/u/.ist/smon/x.json'), o).outcome).toBe('DENY')
  })
  // Unparseable text with no protected-path mention + cp to an unresolved
  // `$X` destination: needs the write-target guard (P0-b, owner approval pending).
  it.todo('X=$(pwd); cp a $X/b; export X=1 → review (P0-b)')
})

describe('outputRedirectTargets keeps outputRedirectTarget semantics (first event)', () => {
  it.each(['echo a > b > c', 'grep x 2>/dev/null > o', "echo '>' x", 'echo x >#y', 'cmd > "a" 2>&1 >> b'])('%s', (c) => {
    expect(outputRedirectTarget(c)).toBe(outputRedirectTargets(c)[0] ?? null)
  })
  it('collects all', () => {
    expect(outputRedirectTargets('a > x; b >> y 2>/dev/null; c &> z')).toEqual(['x', 'y', 'z'])
  })
})

describe('owner decision B — own scratchpad', () => {
  it.each([
    [`mkdir -p ${SP}/out`, 'scratchpad:mkdir'],
    [`touch ${SP}/a.txt`, 'scratchpad:touch'],
    [`rm -f ${SP}/a.txt`, 'scratchpad:rm'],
    [`S=${SP}; rm -rf $S/wt`, 'scratchpad:rm'],
    [`S=${SP}; rm -rf $S/wt/*`, 'scratchpad:rm'],
    [`cp src/a.ts ${SP}/a.bak`, 'scratchpad:cp'],
    [`mv ${SP}/a ${SP}/b`, 'scratchpad:mv'],
    [`echo x | tee ${SP}/log`, 'scratchpad:tee'],
  ])('%s → MATCH (%s)', (c, label) => {
    const v = gate(c, { unparseableRouting: 'human' })
    expect(v.outcome).toBe('MATCH')
    expect(v.reason).toContain(label)
  })

  it('redirect into own scratchpad keeps a rule MATCH; elsewhere demoted', () => {
    expect(gate(`grep x f > ${SP}/hits.txt`).outcome).toBe('MATCH')
    expect(gate(`S=${SP}; grep x f > $S/hits.txt`).outcome).toBe('MATCH')
    expect(cls(gate('grep x f > /tmp/hits.txt'))).toBe('HUMAN')
    expect(cls(gate('grep x f > out.txt'))).toBe('HUMAN')
  })

  it('Write/Edit tool into own scratchpad → MATCH; elsewhere in /tmp → not SAFE any more', () => {
    const o = { home: HOME, autoApproveRules: rules, session }
    expect(evaluateTierD('s', req('write', `${SP}/x.json`), o).reason).toBe('tierD:scratchpad:write')
    expect(evaluateTierD('s', req('write', '/tmp/other/x.json'), o).outcome).toBe('NO_MATCH')
    expect(evaluateTierD('s', req('write', `${SP}/link/.bashrc`), o).outcome).not.toBe('MATCH')
  })

  describe('review (1) symlinks resolved physically', () => {
    it.each([
      `S=${SP}; rm -rf $S/link/*`,
      `tee ${SP}/link/x`,
      `cp a ${SP}/link/`,
      `cp a ${SP}/link/y`,
      `touch ${SP}/rlink/etc/x`,
      `grep x f > ${SP}/link/out`,
    ])('%s → not MATCH', (c) => {
      expect(gate(c).outcome).not.toBe('MATCH')
    })
    it('nearestRealpath resolves a missing tail through the nearest existing ancestor', () => {
      const real = (p: string) => {
        if (p === '/a/link') return '/home/u'
        if (p === '/a' || p === '/') return p
        throw new Error('ENOENT')
      }
      expect(nearestRealpath('/a/link/new/file', real)).toBe('/home/u/new/file')
    })
  })

  describe('review (2) .. and unresolvable values fail closed', () => {
    it.each([
      `rm -f ${SP}/../x`,
      `touch ${SP}/a/../../x`,
      'rm -f $X/a',
      `rm -f $(echo ${SP})/a`,
      'touch ~root/x',
      `S=${SP}; rm -rf $S/.*`,
      `S=${SP}; rm -rf $S/*/x`,
    ])('%s → not MATCH', (c) => {
      expect(gate(c).outcome).not.toBe('MATCH')
    })
  })

  describe('review (3) command-text assignments are trusted only when equal to the computed scratchpad', () => {
    it.each([
      'S=/tmp/claude-1000/-home-u-proj/99999999-2222-3333-4444-555555555555/scratchpad; rm -f $S/a',
      'S=/tmp; rm -f $S/a',
      `S=${SP}/sub; rm -f $S/a`,
      `S=${SP}; S=/tmp; rm -f $S/a`,
    ])('%s → not MATCH', (c) => {
      expect(gate(c).outcome).not.toBe('MATCH')
    })
    it('the other session\'s literal scratchpad is not ours', () => {
      expect(gate('rm -f /tmp/claude-1000/-home-u-proj/99999999-2222-3333-4444-555555555555/scratchpad/a').outcome).not.toBe('MATCH')
    })
  })

  describe('review (4) DENY / sensitive-path / sensitive-env win over the scratchpad', () => {
    it('cp ~/.npmrc $SP/ → HUMAN (sensitive)', () => {
      expect(cls(gate(`cp ~/.npmrc ${SP}/`))).toBe('HUMAN')
    })
    it('PATH= prefix → not approved (bot since 0.6.6)', () => {
      expect(['HUMAN', 'BOT']).toContain(cls(gate(`PATH=/x touch ${SP}/a`)))
    })
    it('literal rm -r stays a sbot DENY', () => {
      expect(gate(`rm -rf ${SP}/wt`).outcome).toBe('DENY')
    })
    it('remote write in a compound → DENY', () => {
      expect(gate(`touch ${SP}/a && git push`).outcome).toBe('DENY')
    })
  })

  describe('review (5) no context / no realpath → feature off', () => {
    it.each([undefined, { scratchpad: SP }, { scratchpad: SP, workspace: WS }])('%o', (s) => {
      expect(gate(`touch ${SP}/a.txt`, { session: s as SessionContext | undefined }).outcome).not.toBe('MATCH')
    })
  })

  describe('review (6) the scratchpad root itself goes to a human', () => {
    it.each([`rm -rf ${SP}`, `S=${SP}; rm -rf $S`, `S=${SP}; rm -rf $S/*`, `rmdir ${SP}`, `mv ${SP} /tmp/x`])('%s → not MATCH', (c) => {
      expect(gate(c).outcome).not.toBe('MATCH')
    })
    it('mkdir -p of the root is harmless and allowed', () => {
      expect(gate(`mkdir -p ${SP}`).outcome).toBe('MATCH')
    })
  })

  it('judgeScratchpadTargets reasons', () => {
    expect(judgeScratchpadTargets([`${SP}/link/x`], '', session, { home: HOME })).toMatchObject({ ok: false, why: 'symlink-escape' })
    expect(judgeScratchpadTargets([`${SP}/../x`], '', session, { home: HOME })).toMatchObject({ ok: false, why: 'dotdot' })
    expect(judgeScratchpadTargets([SP], '', session, { home: HOME })).toMatchObject({ ok: false, why: 'scratchpad-root' })
    expect(judgeScratchpadTargets([`${SP}/a`], '', { scratchpad: SP }, { home: HOME })).toMatchObject({ ok: false, why: 'scratchpad-unknown' })
  })
})

describe('sessionContext resolver', () => {
  const sid = '11111111-2222-3333-4444-555555555555'
  const files: Record<string, string> = {
    [`${HOME}/.claude/sessions/42.json`]: JSON.stringify({ pid: 42, sessionId: sid, cwd: WS, procStart: '777' }),
    '/proc/42/stat': '42 (claude) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 777 19',
    '/proc/42/cmdline': ['claude', '--session-id', sid, '--x'].join('\0'),
  }
  const deps = {
    home: HOME, uid: 1000,
    panePid: (s: string) => (s === 'ist--w1' ? 42 : null),
    readFile: (p: string) => { if (p in files) return files[p]; throw new Error('ENOENT') },
    isDir: (p: string) => (p === posix.dirname(SP) ? { owner: 1000 } : null),
    realpath,
  }
  it('computes the scratchpad from the session record', () => {
    expect(projectSlug(WS)).toBe('-home-u-proj')
    const c = resolveSessionContext('w1', deps)
    expect(c?.scratchpad).toBe(SP)
    expect(c?.workspace).toBe(WS)
  })
  it.each([
    ['unknown session', { panePid: () => null }],
    ['stale pid (procStart differs)', { readFile: (p: string) => (p === '/proc/42/stat' ? '42 (claude) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 999 19' : deps.readFile(p)) }],
    ['cmdline session-id differs', { readFile: (p: string) => (p === '/proc/42/cmdline' ? 'claude\0--session-id\0other' : deps.readFile(p)) }],
    ['session dir missing', { isDir: () => null }],
    ['session dir owned by someone else', { isDir: () => ({ owner: 0 }) }],
  ])('%s → undefined (feature off)', (_n, over) => {
    expect(resolveSessionContext('w1', { ...deps, ...over })).toBeUndefined()
  })
  it('cached resolver caches failures too', () => {
    let calls = 0
    const r = createSessionContextResolver({ ...deps, panePid: () => { calls++; return null } }, 60_000, () => 0)
    r('w1'); r('w1')
    expect(calls).toBe(2) // ist--w1 and w1 tried once each
  })
})

describe('routeUnparseable unit', () => {
  it('reports why', () => {
    expect(routeUnparseable('command-substitution', 'x=$(date)')).toEqual({ route: 'bot', why: 'command-substitution' })
    expect(routeUnparseable('heredoc', 'cat <<< x').route).toBe('human')
  })
})
