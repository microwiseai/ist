import { describe, it, expect } from 'vitest'
import { evaluateTierD, type TierDOptions } from '../deterministicGate.js'
import { permissionConfigMatch, permissionConfigChecker, type CliPermissionAdapter } from '../cliAdapter.js'
import { parseScope, type PassEntry } from '../passbook.js'
import type { CommandAnalyzer } from '../analyzerContract.js'
import { analyze, programWords } from '../../../command-analyzer/src/index.js'

// Owner decision 2026-10-09 (decision-cli-adapter-paths-1009): CLI permission
// config paths come from the CLI adapter, not shared code. The session writing
// its own CLI permission config → block (rules-guard level, no passbook pass);
// reading → allowed; a CLI without an adapter → ordinary judgment; the reason
// shows the real path.

const HOME = '/home/u'
const WS = '/home/u/proj'
const SP = '/tmp/claude-1000/-home-u-proj/sid/scratchpad'

/** Test fixture standing in for the Claude Code adapter (adapters/packages/claude). */
const claudeAdapter: CliPermissionAdapter = {
  cli: 'claude',
  permissionConfigPaths: ({ home }) => [
    `${home}/.claude/settings.json`,
    `${home}/.claude/settings.local.json`,
    '**/.claude/settings.json',
    '**/.claude/settings.local.json',
    '/etc/claude-code/managed-settings.json',
  ],
}
const analyzer = { analyze, programWords } as unknown as CommandAnalyzer
const session = { workspace: WS, scratchpad: SP, realpath: (p: string) => p }
const passAll: PassEntry[] = ['cp', 'cat', 'echo', 'tee', 'python3', 'jq', 'sed'].map((c, i) => {
  const s = parseScope('fleet')
  return { id: `p_${c}`, scope: s.ok ? s.value : { kind: 'fleet' }, effect: 'pass', match: { cmd: c }, by: 'owner', at: `2026-10-0${i % 9}` } as PassEntry
})
const req = (type: string, t: string) => ({ type, action: type === 'bash' ? 'execute' : type, target: t, fullMatch: t } as never)
const gate = (type: string, t: string, extra: Partial<TierDOptions> = {}) =>
  evaluateTierD('w', req(type, t), {
    cliAdapter: claudeAdapter, passbook: passAll, session, home: HOME, analyzer, unparseableRouting: 'policy', ...extra,
  })

describe('matcher', () => {
  it.each<[string, boolean]>([
    [`${HOME}/.claude/settings.json`, true],
    [`${WS}/.claude/settings.local.json`, true],
    [`${WS}/packages/x/.claude/settings.json`, true],
    ['.claude/settings.local.json', true], // relative, cwd unknown → ** pattern
    [`${HOME}/.claude/projects/x.jsonl`, false],
    [`${WS}/.claude/commands/x.md`, false],
    [`${WS}/claude/settings.json`, false],
  ])('%s → %s', (p, want) => {
    expect(permissionConfigMatch(p, claudeAdapter.permissionConfigPaths({ home: HOME })) !== null).toBe(want)
  })
})

describe('(1) claude adapter: writing settings*.json → block, no passbook pass', () => {
  it.each([
    ['bash', `cp a.json ${WS}/.claude/settings.local.json`],
    ['bash', `cd ${WS} && echo '{}' > .claude/settings.local.json`],
    ['bash', 'cp a.json ~/.claude/settings.json'],
    ['bash', `jq '.permissions.allow += ["Bash(x)"]' a.json | tee ${WS}/.claude/settings.local.json`],
    ['bash', `sed -i 's/a/b/' ${WS}/.claude/settings.local.json`],
    ['bash', `python3 -c "open('${HOME}/.claude/settings.json','w').write('{}')"`],
    ['bash', `cat > ${WS}/.claude/settings.local.json <<'EOF'\n{}\nEOF`], // unparseable → still blocked
    ['write', `${WS}/.claude/settings.local.json`],
    ['edit', `${HOME}/.claude/settings.json`],
  ])('%s %s → DENY', (type, t) => {
    const v = gate(type, t)
    expect(v.outcome).toBe('DENY')
    expect(v.reason).toContain('cli-permission-config(claude)')
  })
})

describe('(2) reading the CLI permission config is allowed', () => {
  it.each([
    `cat ${HOME}/.claude/settings.json`,
    `jq .permissions ${WS}/.claude/settings.local.json`,
    `python3 -c "import json; print(json.load(open('${HOME}/.claude/settings.json')))"`,
  ])('%s → not DENY (passbook pass applies)', (t) => {
    const v = gate('bash', t)
    expect(v.outcome).not.toBe('DENY')
    expect(v.outcome).toBe('MATCH')
  })
})

describe('(3) a CLI without an adapter: .claude writes get the ordinary judgment', () => {
  it.each([
    ['write', `${WS}/.claude/settings.local.json`],
    ['bash', `cp a.json ${WS}/.claude/settings.local.json`],
    ['bash', `cat > ${WS}/.claude/settings.local.json <<'EOF'\n{}\nEOF`],
  ])('%s %s → no CLI-config block', (type, t) => {
    const v = gate(type, t, { cliAdapter: null }) // explicit: this CLI has no adapter
    expect(v.outcome).not.toBe('DENY')
    expect(v.reason).not.toContain('cli-permission-config')
  })

  it('shared code names no CLI dir: ~/.claude write without adapter is just "outside the workspace"', () => {
    const v = gate('bash', `cat > ${HOME}/.claude/x.json <<'EOF'\n{}\nEOF`, { cliAdapter: null })
    expect(v.reason).not.toContain('~/.claude')
    expect(v.reason).toContain('outside-workspace-and-scratchpad')
  })
})

describe('fallback: no adapter injected (smon-cli today) → DEFAULT_CLI_ADAPTER keeps the write block', () => {
  // gate WITHOUT the cliAdapter key at all (exactly what the 0.6.x watch passes)
  const bare = (type: string, t: string) =>
    evaluateTierD('w', req(type, t), { passbook: passAll, session, home: HOME, unparseableRouting: 'policy' })

  it.each([
    ['bash', `cp a.json ${WS}/.claude/settings.local.json`],
    ['bash', `cd ${WS} && echo '{}' > .claude/settings.local.json`],
    ['bash', `cat > ${WS}/.claude/settings.json <<'EOF'\n{}\nEOF`],
    ['write', `${WS}/.claude/settings.local.json`],
    ['edit', `${HOME}/.claude/settings.json`],
  ])('%s %s → DENY (real path in the reason)', (type, t) => {
    const v = bare(type, t)
    expect(v.outcome).toBe('DENY')
    expect(v.reason).toMatch(/cli-permission-config\(claude\): \/home\/u\/(proj\/)?\.claude\/settings/)
  })

  it.each([
    `cat ${WS}/.claude/settings.local.json`,
    `jq .permissions ${HOME}/.claude/settings.json`,
  ])('%s → read passes', (t) => {
    expect(bare('bash', t).outcome).toBe('MATCH')
  })

  it("single-quoted test strings in a for list are data (FP smon-mgr 02:50:41), interpreter code is still scanned", () => {
    const loop = "for c in 'mv evil ~/.bashrc' 'cp x ~/.claude/settings.json' 'node /tmp/evil.js'; do echo \"$c\"; done"
    expect(bare('bash', loop).reason).not.toContain('cli-permission-config')
    const py = `x=1; python3 -c 'open("${HOME}/.claude/settings.json","w").write("{}")' ; echo $x`
    expect(bare('bash', py).outcome).toBe('DENY')
  })

  it('other files under .claude are not special', () => {
    expect(bare('bash', `cp a.md ${WS}/.claude/commands/x.md`).outcome).not.toBe('DENY')
  })
})

describe('(4) the reason shows the real path', () => {
  it('relative target resolved against cd → absolute real path in the label', () => {
    const v = gate('bash', `cd ${WS} && echo '{}' > .claude/settings.local.json`)
    expect(v.reason).toContain(`${WS}/.claude/settings.local.json`)
    expect(v.reason).not.toMatch(/\.ssh|secret/)
  })
  it('~ expanded to the home path', () => {
    expect(gate('bash', 'cp a.json ~/.claude/settings.json').reason).toContain(`${HOME}/.claude/settings.json`)
  })
  it('checker label format', () => {
    const c = permissionConfigChecker(claudeAdapter, { home: HOME, cwd: WS })!
    expect(c('.claude/settings.local.json')).toBe(`cli-permission-config(claude): ${WS}/.claude/settings.local.json`)
    expect(c('README.md')).toBeNull()
  })
})
