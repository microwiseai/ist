/**
 * `smon pass migrate` (passbook-design §8, P2) + the interim gate bridge.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { runPassMigrate } from '../cli/passMigrate.js'
import { runPassWrite, type PassDeps } from '../cli/pass.js'
import { loadAllowPatterns } from '../cli/allow.js'
import { classifyPattern, planMigration, reviewFlags, holdRecommended, allowFileSources, sbotConfigSources } from '../passbook/migrate.js'
import { entryToGateRegex } from '../passbook/bridge.js'
import { formatMatch, type PassEntry } from '../passbook/model.js'

let home: string
const smonDir = () => join(home, '.ist', 'smon')
const allowFile = () => join(smonDir(), 'allow-patterns.json')
const sbotFile = () => join(home, '.ist', 'sbot', 'config.json')
const put = (path: string, body: unknown) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, typeof body === 'string' ? body : JSON.stringify(body))
}
const NOW = new Date('2026-10-09T10:00:00Z')
const owner = (): PassDeps => ({ home, caller: { inTmux: false }, now: NOW, identityOf: (n) => ({ name: n }) })
const manager = (): PassDeps => ({ home, caller: { sessionName: 'smon-mgr', source: 'env', registered: true, profile: 'tda-manager' }, now: NOW, identityOf: (n) => ({ name: n }) })
const worker = (): PassDeps => ({ home, caller: { sessionName: 'w1', source: 'env', registered: true, profile: 'tda-worker', manager: 'smon-mgr' }, now: NOW })

// A cut of the live file (2026-10-09): conversions, duplicates, containment, wide and dead entries.
const DEAD = ['Bash(grep:*)', 'Bash(cat:*)', 'Bash(sed:*)', 'Bash(head:*)', 'Bash(tail:*)', 'Bash(for:*)', 'Bash(isesh:*)', 'Bash(imessenger:*)',
  'Bash(smon:*)', 'Bash(ilogsession:*)', 'Bash(skit:*)', 'Bash(ls:*)', 'Bash(find:*)', 'Bash(echo:*)', 'Bash(npm run test:*)', 'Bash(npm run typecheck:*)', 'Bash(npm test:*)']
const LIVE = [
  '^ls ', '^ls$', '^cat ', '^grep', '^skit prompt ', '^skit ', '^isesh ', '^isesh show',
  '^git -C \\S+ (status|log|diff|show|branch|remote|rev-parse|fetch|ls-files|tag)', '^git -C \\S+ (status|log|diff|show)',
  '^(ls|cat|grep)\\b', '^npx vitest', '^npx vitest run', '^python', '^python3 -c', '^node ', '^(pnpm|npm|npx|yarn) ',
  '^npm (test|run|ci|ls|exec)', '^cd ', '^/home/x/proj/', 'guest-exec\\.py', '^imessenger ',
  ...DEAD,
]

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'smon-migrate-')) })
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('classifyPattern', () => {
  it.each([
    ['^ls ', ['cmd:ls']],
    ['^skit prompt ', ['cmd:skit prompt']],
    ['^touch\\s+', ['cmd:touch']],
    ['^git\\b', ['cmd:git']],
    ['^(pnpm|npm) ', ['cmd:pnpm', 'cmd:npm']],
    ['^ls$', ['re:^ls$']],
    ['^grep', ['re:^grep']],
    ['^npx vitest run', ['re:^npx vitest run']],
    ['^(npx )?tsc\\b', ['re:^(npx )?tsc\\b']],
  ])('%s → %j', (p, want) => {
    const c = classifyPattern(p)
    expect(c.kind === 'entry' && c.matches.map(formatMatch)).toEqual(want)
  })

  it('dead / invalid', () => {
    for (const d of DEAD) expect(classifyPattern(d).kind).toBe('dead')
    expect(classifyPattern('(').kind).toBe('invalid')
    expect(classifyPattern(42).kind).toBe('invalid')
  })

  it('review flags', () => {
    expect(reviewFlags({ cmd: 'node' })).toContain('runs-arbitrary-code')
    expect(reviewFlags({ cmd: 'npm' })).toContain('runs-arbitrary-code')
    expect(reviewFlags({ cmd: 'npm test' })).toEqual([])
    expect(reviewFlags({ cmd: 'cd' })).toEqual(['context-only'])
    expect(reviewFlags({ re: '^python' })).toEqual(expect.arrayContaining(['runs-arbitrary-code', 'no-boundary']))
    expect(reviewFlags({ re: 'guest-exec\\.py' })).toEqual(['unanchored'])
    expect(reviewFlags({ re: '^/home/x/' })).toEqual(['path-prefix'])
    expect(reviewFlags({ re: 'node_modules/\\.bin/vitest' })).toEqual(['unanchored'])
    expect(reviewFlags({ re: '^git (status|log)' })).toEqual([])
  })

  it.each([
    // the owner's examples (2026-10-09) → hold recommended
    [{ re: '^python' }, 'runs-arbitrary-code'],
    [{ cmd: 'node' }, 'runs-arbitrary-code'],
    [{ cmd: 'npx' }, 'runs-arbitrary-code'],
    [{ cmd: 'pnpm' }, 'runs-arbitrary-code'],
    [{ cmd: 'mkdir' }, 'writes-files'],
    [{ cmd: 'cp' }, 'writes-files'],
    [{ re: '^git commit' }, 'repo-write'],
    [{ cmd: 'git commit' }, 'repo-write'],
    [{ re: '^git (add|commit|init|checkout)' }, 'repo-write'],
    [{ re: '^/home/crimson/x/smon/' }, 'path-prefix'],
    [{ re: 'guest-exec\\.py' }, 'unanchored'],
  ] as const)('hold recommended: %j (%s)', (m, flag) => {
    const f = reviewFlags(m as any)
    expect(f).toContain(flag)
    expect(holdRecommended(f)).toBe(true)
  })

  it.each([
    [{ re: '^git (status|log|diff|show)' }],
    [{ re: '^git (status|log|tag$|tag ?$)' }], // bare `git tag` lists only
    [{ cmd: 'git status' }],
    [{ re: '^npx (tsc|vitest)' }],
    [{ re: '^mv \\.npmrc' }],
    [{ cmd: 'cd' }],
    [{ re: '^grep' }],
  ] as const)('not a hold candidate: %j', (m) => {
    expect(holdRecommended(reviewFlags(m as any))).toBe(false)
  })
})

describe('planMigration on the live cut', () => {
  const plan = () => planMigration(allowFileSources({ patterns: LIVE }, []), [], NOW)

  it('17 dead entries excluded and reported', () => {
    expect(plan().dead.map((d) => d.pattern)).toEqual(DEAD)
  })

  it('duplicates and contained entries merge; wide entries stay pass and are flagged', () => {
    const p = plan()
    const got = Object.fromEntries(p.entries.map((e) => [formatMatch(e.match), e.flags]))
    // merged away
    // (`^git -C \S+ (…|tag)` is hold-recommended — git tag can create tags — so the
    // narrower read-only git entry is kept rather than merged into it.)
    expect(got['re:^git -C \\S+ (status|log|diff|show)']).toEqual([])
    for (const gone of ['re:^ls$', 'cmd:skit prompt', 're:^isesh show', 're:^npx vitest run']) {
      expect(got).not.toHaveProperty([gone])
    }
    // kept, unflagged
    for (const k of ['cmd:ls', 'cmd:cat', 'cmd:grep', 'cmd:skit', 'cmd:isesh', 'cmd:imessenger', 're:^npx vitest']) expect(got[k]).toEqual([])
    // wide → still pass, flagged
    expect(got['cmd:node']).toContain('runs-arbitrary-code')
    expect(got['cmd:npx']).toContain('runs-arbitrary-code')
    expect(got['re:^python']).toContain('runs-arbitrary-code')
    expect(got['cmd:cd']).toContain('context-only')
    expect(got['re:^/home/x/proj/']).toContain('path-prefix')
    expect(got['re:guest-exec\\.py']).toContain('unanchored')
    expect(p.entries.every((e) => e.effect === 'pass' && e.scope.kind === 'fleet' && e.from === 'migrated:allow-patterns')).toBe(true)
  })

  it('nothing merges into a flagged entry (narrow ones survive a later narrowing)', () => {
    const got = plan().entries.map((e) => formatMatch(e.match))
    expect(got).toContain('re:^python3 -c')               // not swallowed by ^python
    expect(got).toContain('re:^npm (test|run|ci|ls|exec)') // not swallowed by cmd:npm
  })

  it('v2 rules: selector → scope, allow → pass, deny → block; matchers unsupported', () => {
    const unsupported: { where: string; pattern: string; reason: string }[] = []
    const src = allowFileSources({
      schemaVersion: 2,
      rules: [
        { id: 'r_1', selector: { kind: 'all' }, effect: 'allow', match: { regex: '^jq ' } },
        { id: 'r_2', selector: { kind: 'workers-of', manager: 'smon-mgr' }, effect: 'allow', match: { regex: '^npm test$' }, createdBy: 'smon-mgr' },
        { id: 'r_3', selector: { kind: 'profile', name: 'qa-code' }, effect: 'deny', match: { regex: '^git push' } },
        { id: 'r_4', selector: { kind: 'session', name: 'w*' }, effect: 'allow', match: { matcher: 'own-worker-approve' } },
      ],
      patterns: ['^jq '],
    }, unsupported)
    const p = planMigration(src, [], NOW)
    expect(p.entries.map((e) => `${e.scope.kind}:${'manager' in e.scope ? e.scope.manager : 'name' in e.scope ? e.scope.name : ''} ${e.effect} ${formatMatch(e.match)} ${e.by}`)).toEqual([
      'fleet: pass cmd:jq owner',
      'crew:smon-mgr pass re:^npm test$ smon-mgr',
      'profile:qa-code block re:^git push owner',
    ])
    expect(unsupported[0]).toMatchObject({ where: 'rules[3]', reason: expect.stringMatching(/own-worker-approve/) })
  })

  it('sbot config: safePatterns → fleet pass, dangerousPatterns → fleet block', () => {
    const p = planMigration(sbotConfigSources({ safePatterns: ['^touch\\s+'], dangerousPatterns: ['^docker\\s+rm\\b'] }), [], NOW)
    expect(p.entries.map((e) => `${e.effect} ${formatMatch(e.match)} ${e.from}`)).toEqual(['pass cmd:touch migrated:sbot-config', 'block re:^docker\\s+rm\\b migrated:sbot-config'])
  })

  it('existing passbook: same → present, other effect → conflict', () => {
    const existing: PassEntry[] = [
      { id: 'p_00000001', scope: { kind: 'fleet' }, effect: 'pass', match: { cmd: 'ls' }, by: 'owner', at: 'x' },
      { id: 'p_00000002', scope: { kind: 'fleet' }, effect: 'block', match: { cmd: 'cat' }, by: 'owner', at: 'x' },
    ]
    const p = planMigration(allowFileSources({ patterns: ['^ls ', '^cat '] }, []), existing, NOW)
    expect(p.entries).toEqual([])
    expect(p.present).toEqual(['fleet pass cmd:ls'])
    expect(p.conflicts[0]).toMatch(/cmd:cat \(stored as block, p_00000002\)/)
  })
})

describe('runPassMigrate', () => {
  beforeEach(() => {
    put(allowFile(), { patterns: LIVE })
    put(sbotFile(), { safePatterns: ['^touch\\s+', '^echo\\s+'] })
  })

  it('--dry-run (any caller) prints the report and writes nothing', () => {
    const before = readdirSync(smonDir())
    for (const who of [owner, manager, worker]) {
      const r = runPassMigrate({ dryRun: true }, who())
      expect(r.code).toBe(0)
      expect(r.out[0]).toMatch(/^# passbook migration report \(dry run/)
      expect(r.out[0]).toMatch(/## Dead entries excluded \(17\)/)
      expect(r.out[0]).toMatch(/## Hold recommended \(\d+\) — imported as pass; owner decides/)
      expect(r.out[0]).toMatch(/- \*\*hold recommended\*\* `fleet pass cmd:node` — runs arbitrary code/)
    }
    expect(readdirSync(smonDir())).toEqual(before)
  })

  it('real run is owner-terminal only', () => {
    expect(runPassMigrate({}, manager()).err[0]).toMatch(/owner-terminal only/)
    expect(runPassMigrate({}, worker()).code).toBe(1)
    expect(existsSync(allowFile())).toBe(true)
  })

  it('owner run: passbook + report + backup + pointer; sbot config untouched; gate bridge keeps the patterns', () => {
    const gateBefore = loadAllowPatterns(home)
    const r = runPassMigrate({}, owner())
    expect(r.code).toBe(0)
    const pb = JSON.parse(readFileSync(join(smonDir(), 'passbook.json'), 'utf-8'))
    expect(pb.schemaVersion).toBe(1)
    expect(pb.entries.length).toBeGreaterThan(10)
    const node = pb.entries.find((e: any) => e.match.cmd === 'node')
    expect(node.effect).toBe('pass') // hold is only recommended; nothing changes until the owner decides
    expect(node.note).toMatch(/^hold recommended: runs-arbitrary-code/)
    expect(pb.entries.find((e: any) => e.match.cmd === 'cd').note).toBe('review: context-only')
    expect(existsSync(allowFile())).toBe(false)
    const pointer = JSON.parse(readFileSync(allowFile() + '.MIGRATED', 'utf-8'))
    expect(existsSync(pointer.backup)).toBe(true)
    expect(JSON.parse(readFileSync(pointer.backup, 'utf-8')).patterns).toEqual(LIVE)
    expect(readFileSync(pointer.report, 'utf-8')).toMatch(/^# passbook migration report\n/)
    expect(JSON.parse(readFileSync(sbotFile(), 'utf-8'))).toEqual({ safePatterns: ['^touch\\s+', '^echo\\s+'] })
    // the running gate still has something for every old live (non-dead) pattern family
    const gateAfter = loadAllowPatterns(home)
    expect(gateBefore.length).toBeGreaterThan(0)
    for (const cmd of ['ls -la', 'cat x', 'skit prompt list', 'isesh show w', 'npx vitest run', 'git -C /r status', 'touch f']) {
      expect(gateAfter.some((re) => new RegExp(re, 'i').test(cmd))).toBe(true)
    }
    // re-run: already migrated (sbot entries are present → nothing new)
    put(sbotFile(), {})
    expect(runPassMigrate({}, owner()).out[0]).toMatch(/Already migrated/)
  })

  it('unreadable source aborts without moving anything', () => {
    put(allowFile(), '{broken')
    const r = runPassMigrate({}, owner())
    expect(r.code).toBe(1)
    expect(r.err[0]).toMatch(/allow-patterns\.json: unreadable .* — nothing migrated$/)
    expect(readFileSync(allowFile(), 'utf-8')).toBe('{broken')
    expect(existsSync(join(smonDir(), 'passbook.json'))).toBe(false)
  })
})

describe('gate bridge', () => {
  const e = (over: Partial<PassEntry>): PassEntry => ({ id: 'p_00000000', scope: { kind: 'fleet' }, effect: 'pass', match: { cmd: 'ls' }, by: 'owner', at: 'x', ...over })
  it('fleet pass only; cmd/script become anchored regexes; hashed scripts skipped', () => {
    expect(entryToGateRegex(e({}))).toBe('^ls(\\s|$)')
    expect(entryToGateRegex(e({ match: { cmd: 'imessenger send' } }))).toBe('^imessenger send(\\s|$)')
    expect(entryToGateRegex(e({ match: { re: '^jq ' } }))).toBe('^jq ')
    expect(entryToGateRegex(e({ match: { script: '/a/esc.sh' } }))).toBe('^(?:(?:ba)?sh\\s+)?\\/a\\/esc\\.sh(\\s|$)')
    expect(entryToGateRegex(e({ match: { script: '/a/esc.sh', sha256: 'a'.repeat(64) } }))).toBeNull()
    expect(entryToGateRegex(e({ effect: 'block' }))).toBeNull()
    expect(entryToGateRegex(e({ scope: { kind: 'crew', manager: 'm' } }))).toBeNull()
    const re = new RegExp(entryToGateRegex(e({}))!)
    expect(re.test('ls -la')).toBe(true)
    expect(re.test('lsof')).toBe(false)
  })

  it('a new fleet pass entry reaches loadAllowPatterns', () => {
    runPassWrite('pass', 'cmd:jq', { scope: 'fleet' }, owner())
    runPassWrite('pass', 'cmd:yq', {}, manager()) // crew: not bridged
    expect(loadAllowPatterns(home)).toEqual(['^jq(\\s|$)'])
  })
})
