/**
 * `smon pass` (passbook-design §1, §2, §5 — phase P1): fixed cases per writer
 * class (owner / manager / worker), store fail-closed + backups, scope / match
 * parsing, explain (store-only, TODO), deprecated `smon allow|rules` aliases and
 * the user-facing vocabulary rule.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Command } from 'commander'
import { registerPassCommand, runPassExplain, runPassList, runPassRemove, runPassWrite, type PassDeps, type PassResult } from '../cli/pass.js'
import { aliasAllowRemove, aliasAllowWrite, registerAllowAlias, registerRulesAlias, selectorToScope } from '../cli/passAlias.js'
import { formatMatch, formatScope, parseMatch, parseScope, scopeApplies, type SessionIdentity } from '../passbook/model.js'
import { BACKUP_KEEP, loadPassbook } from '../passbook/store.js'

let home: string
const file = () => join(home, '.ist', 'smon', 'passbook.json')
const read = () => JSON.parse(readFileSync(file(), 'utf-8'))
const writeRaw = (body: string) => {
  mkdirSync(join(home, '.ist', 'smon'), { recursive: true })
  writeFileSync(file(), body)
}
const backups = () => { try { return readdirSync(join(home, '.ist', 'smon', 'backups')) } catch { return [] } }

const IDS: Record<string, SessionIdentity> = {
  'smon-mgr': { name: 'smon-mgr', profile: 'tda-manager' },
  'smon-mgr-a-cli': { name: 'smon-mgr-a-cli', profile: 'tda-worker', manager: 'smon-mgr' },
  'other-mgr': { name: 'other-mgr', profile: 'tda-manager' },
  'other-mgr-w1': { name: 'other-mgr-w1', profile: 'tda-worker', manager: 'other-mgr' },
}
const identityOf = (n: string): SessionIdentity => IDS[n] ?? { name: n }
const NOW = new Date('2026-10-09T09:00:00Z')

const as = (caller: PassDeps['caller']): PassDeps => ({ home, caller, identityOf, now: NOW })
const owner = () => as({ inTmux: false })
const manager = () => as({ sessionName: 'smon-mgr', source: 'env', registered: true, profile: 'tda-manager' })
const worker = () => as({ sessionName: 'smon-mgr-a-cli', source: 'env', registered: true, profile: 'tda-worker', manager: 'smon-mgr' })
const qa = () => as({ sessionName: 'qa-1', source: 'env', registered: true, profile: 'qa-code' })
const unknownIst = () => as({ sessionName: 'mystery', source: 'env', registered: true, profile: 'custom' })

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'smon-pass-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }); vi.restoreAllMocks() })

// ─── owner ──────────────────────────────────────────────────────────────────

describe('owner terminal', () => {
  it('must name a scope (exit 2, nothing stored)', () => {
    const r = runPassWrite('pass', 'cmd:git status', {}, owner())
    expect(r.code).toBe(2)
    expect(r.err[0]).toMatch(/--scope is required from the owner terminal/)
    expect(existsSync(file())).toBe(false)
  })

  it('writes every scope and effect; file is schemaVersion 1 with text scopes', () => {
    expect(runPassWrite('pass', 'cmd:git status', { scope: 'fleet' }, owner()).code).toBe(0)
    expect(runPassWrite('hold', 'cmd:imessenger approve', { scope: 'profile:tda-manager' }, owner()).code).toBe(0)
    expect(runPassWrite('block', 'cmd:tmux send-keys', { scope: 'fleet', note: 'key injection' }, owner()).code).toBe(0)
    expect(runPassWrite('pass', 're:^npm test$', { scope: 'session:smon-mgr-*', reach: 'whole' }, owner()).code).toBe(0)
    expect(runPassWrite('pass', 'script:/abs/esc.sh', { scope: 'crew:other-mgr' }, owner()).code).toBe(0)
    const body = read()
    expect(body.schemaVersion).toBe(1)
    expect(body.entries.map((e: any) => [e.scope, e.effect, e.match])).toEqual([
      ['fleet', 'pass', { cmd: 'git status' }],
      ['profile:tda-manager', 'hold', { cmd: 'imessenger approve' }],
      ['fleet', 'block', { cmd: 'tmux send-keys' }],
      ['session:smon-mgr-*', 'pass', { re: '^npm test$' }],
      ['crew:other-mgr', 'pass', { script: '/abs/esc.sh' }],
    ])
    expect(body.entries[0]).toMatchObject({ by: 'owner', at: NOW.toISOString(), from: null })
    expect(body.entries[0].id).toMatch(/^p_[0-9a-f]{8}$/)
    expect(body.entries[2].note).toBe('key injection')
    expect(body.entries[3].reach).toBe('whole')
  })

  it('same scope+match: same effect → exists (0), other effect → conflict (3)', () => {
    runPassWrite('pass', 'cmd:git status', { scope: 'fleet' }, owner())
    const again = runPassWrite('pass', 'cmd:git status', { scope: 'fleet' }, owner())
    expect(again.code).toBe(0)
    expect(again.out[0]).toMatch(/^Entry already exists/)
    const clash = runPassWrite('block', 'cmd:git status', { scope: 'fleet' }, owner())
    expect(clash.code).toBe(3)
    expect(read().entries).toHaveLength(1)
  })

  it('removes any entry, including manager-written ones; by id or exact match', () => {
    runPassWrite('pass', 'cmd:imessenger send', {}, manager())
    runPassWrite('pass', 'cmd:git status', { scope: 'fleet' }, owner())
    const id = read().entries[0].id
    expect(runPassRemove(id, owner()).code).toBe(0)
    expect(runPassRemove('cmd:git status', owner()).code).toBe(0)
    expect(read().entries).toEqual([])
  })

  it('ambiguous match text → exit 3, remove by id', () => {
    runPassWrite('pass', 'cmd:ls', { scope: 'fleet' }, owner())
    runPassWrite('pass', 'cmd:ls', { scope: 'profile:tda-worker' }, owner())
    const r = runPassRemove('cmd:ls', owner())
    expect(r.code).toBe(3)
    expect(r.err[0]).toMatch(/used by 2 entries/)
  })

  it('rejects bad scope (3) and bad match (1)', () => {
    expect(runPassWrite('pass', 'cmd:ls', { scope: 'everyone' }, owner()).code).toBe(3)
    expect(runPassWrite('pass', 'ls', { scope: 'fleet' }, owner()).code).toBe(1)
    expect(runPassWrite('pass', 'Read(*)', { scope: 'fleet' }, owner()).err[0]).toMatch(/another tool's call syntax/)
    expect(runPassWrite('pass', 're:(', { scope: 'fleet' }, owner()).code).toBe(1)
  })
})

// ─── manager ────────────────────────────────────────────────────────────────

describe('tda-manager session (smon-mgr)', () => {
  it('no scope → crew:smon-mgr (never fleet)', () => {
    const r = runPassWrite('pass', 'cmd:imessenger send', {}, manager())
    expect(r.code).toBe(0)
    expect(read().entries[0]).toMatchObject({ scope: 'crew:smon-mgr', by: 'smon-mgr' })
  })

  it('session:smon-mgr (itself) is permitted, hold/block too', () => {
    expect(runPassWrite('pass', 'cmd:isesh list', { scope: 'session:smon-mgr' }, manager()).code).toBe(0)
    expect(runPassWrite('block', 'cmd:rm', {}, manager()).code).toBe(0)
  })

  it.each([
    ['fleet', /owner-terminal only/],
    ['profile:tda-worker', /owner-terminal only/],
    ['crew:other-mgr', /outside smon-mgr/],
    ['session:other-mgr-w1', /outside smon-mgr/],
    ['session:smon-mgr*', /outside smon-mgr/],
    ['session:*', /owner-terminal only/],
    ['session:smon-mgr-a-cli', /use crew:smon-mgr/],
  ])('scope %s → exit 3', (scope, why) => {
    const r = runPassWrite('pass', 'cmd:ls', { scope }, manager())
    expect(r.code).toBe(3)
    expect(r.err[0]).toMatch(why)
    expect(existsSync(file())).toBe(false)
  })

  it('cannot remove owner entries; can remove its own', () => {
    runPassWrite('pass', 'cmd:git status', { scope: 'crew:smon-mgr' }, owner())
    runPassWrite('pass', 'cmd:imessenger send', {}, manager())
    const [byOwner, byMgr] = read().entries
    const r = runPassRemove(byOwner.id, manager())
    expect(r.code).toBe(3)
    expect(r.err[0]).toMatch(/written by the owner/)
    expect(runPassRemove(byMgr.id, manager()).code).toBe(0)
    expect(read().entries.map((e: any) => e.id)).toEqual([byOwner.id])
  })
})

// ─── worker / others ────────────────────────────────────────────────────────

describe('worker and unclassifiable callers', () => {
  it.each([
    ['tda-worker', worker, /worker profile 'tda-worker'/, /send the command and the reason to your manager/],
    ['qa-*', qa, /worker profile 'qa-code'/, /send the command and the reason to your manager/],
    ['unknown ist session', unknownIst, /fail-closed/, /owner terminal or a tda-manager session/],
  ])('%s: add/hold/block/remove refused (exit 1), nothing written', (_n, who, reason, hint) => {
    for (const eff of ['pass', 'hold', 'block'] as const) {
      const r = runPassWrite(eff, 'cmd:ls', { scope: 'session:smon-mgr-a-cli' }, who())
      expect(r.code).toBe(1)
      expect(r.err[0]).toMatch(reason)
      expect(r.err[1]).toMatch(hint)
    }
    expect(runPassRemove('p_00000000', who()).code).toBe(1)
    expect(existsSync(file())).toBe(false)
  })

  it('worker may read: list and explain', () => {
    runPassWrite('pass', 'cmd:imessenger send', {}, manager())
    expect(runPassList({}, worker()).code).toBe(0)
    expect(runPassExplain('smon-mgr-a-cli', 'imessenger send x y', {}, worker()).code).toBe(0)
  })
})

// ─── store ──────────────────────────────────────────────────────────────────

describe('store', () => {
  it.each([
    ['corrupt JSON', '{nope', /unreadable passbook/],
    ['array', '[]', /not a JSON object/],
    ['unknown schemaVersion', '{"schemaVersion":2,"entries":[]}', /unsupported schemaVersion 2/],
    ['entries not an array', '{"schemaVersion":1,"entries":{}}', /not an array/],
  ])('%s → read empty, writes refused, file untouched', (_n, body, why) => {
    writeRaw(body)
    expect(loadPassbook(home).error).toMatch(why)
    const r = runPassWrite('pass', 'cmd:ls', { scope: 'fleet' }, owner())
    expect(r.code).toBe(1)
    expect(r.err[0]).toMatch(/not modified/)
    expect(runPassRemove('cmd:ls', owner()).code).toBe(1)
    expect(runPassList({}, owner()).code).toBe(1)
    expect(readFileSync(file(), 'utf-8')).toBe(body)
  })

  it('invalid entries are skipped on read but kept verbatim on write', () => {
    const bad = { id: 'p_deadbeef', scope: 'everyone', effect: 'pass', match: { cmd: 'ls' }, by: 'owner', at: 'x' }
    writeRaw(JSON.stringify({ schemaVersion: 1, entries: [bad] }))
    expect(loadPassbook(home).invalid[0].error).toMatch(/invalid scope/)
    expect(runPassWrite('pass', 'cmd:git status', { scope: 'fleet' }, owner()).code).toBe(0)
    const entries = read().entries
    expect(entries).toHaveLength(2)
    expect(entries[1]).toEqual(bad)
    expect(runPassList({}, owner()).out.join('\n')).toMatch(/entries\[1\] skipped: invalid scope/)
  })

  it('every rewrite backs up the previous file; rotation keeps the newest BACKUP_KEEP', () => {
    runPassWrite('pass', 'cmd:a0', { scope: 'fleet' }, owner())
    expect(backups()).toEqual([])
    runPassWrite('pass', 'cmd:a1', { scope: 'fleet' }, owner())
    expect(backups()).toHaveLength(1)
    const first = JSON.parse(readFileSync(join(home, '.ist', 'smon', 'backups', backups()[0]), 'utf-8'))
    expect(first.entries.map((e: any) => e.match.cmd)).toEqual(['a0'])
    for (let i = 2; i < BACKUP_KEEP + 5; i++) runPassWrite('pass', `cmd:a${i}`, { scope: 'fleet' }, owner())
    expect(backups()).toHaveLength(BACKUP_KEEP)
    expect(readdirSync(join(home, '.ist', 'smon')).filter((f) => f.includes('.tmp.'))).toEqual([])
  })
})

// ─── model ──────────────────────────────────────────────────────────────────

describe('scope and match parsing', () => {
  it('scope forms round-trip; session:* is fleet; ist-- prefix normalised', () => {
    for (const s of ['fleet', 'profile:tda-worker', 'session:smon-mgr', 'session:smon-*', 'crew:smon-mgr']) {
      const p = parseScope(s)
      expect(p.ok && formatScope(p.value)).toBe(s)
    }
    const star = parseScope('session:*')
    expect(star.ok && star.value).toEqual({ kind: 'fleet' })
    const pre = parseScope('crew:ist--smon-mgr')
    expect(pre.ok && formatScope(pre.value)).toBe('crew:smon-mgr')
    for (const bad of ['all', 'workers-of=x', 'crew:', 'session:a b', 'team:x']) expect(parseScope(bad).ok).toBe(false)
  })

  it('crew:M applies to M\'s workers, not to M itself', () => {
    const crew = parseScope('crew:smon-mgr')
    if (!crew.ok) throw new Error()
    expect(scopeApplies(crew.value, IDS['smon-mgr-a-cli'])).toBe(true)
    expect(scopeApplies(crew.value, IDS['smon-mgr'])).toBe(false)
    expect(scopeApplies(crew.value, IDS['other-mgr-w1'])).toBe(false)
  })

  it('match forms', () => {
    const ok = (s: string) => { const m = parseMatch(s); return m.ok ? formatMatch(m.value) : `ERR ${m.error}` }
    expect(ok('cmd:imessenger   send')).toBe('cmd:imessenger send')
    expect(ok('re:^git status$')).toBe('re:^git status$')
    expect(ok(`script:/abs/esc.sh#${'A'.repeat(64)}`)).toBe(`script:/abs/esc.sh#${'a'.repeat(64)}`)
    expect(ok('cmd:a b c')).toMatch(/^ERR/)
    expect(ok('cmd:ls;rm')).toMatch(/^ERR/)
    expect(ok('script:rel/esc.sh')).toMatch(/^ERR/)
    expect(ok('script:/abs/esc.sh#123')).toMatch(/^ERR/)
    expect(ok('Grep(*)')).toMatch(/another tool's call syntax/)
  })
})

// ─── list / explain ─────────────────────────────────────────────────────────

describe('list and explain', () => {
  beforeEach(() => {
    runPassWrite('pass', 'cmd:git status', { scope: 'fleet' }, owner())
    runPassWrite('block', 'cmd:tmux send-keys', { scope: 'fleet' }, owner())
    runPassWrite('pass', 'cmd:imessenger send', {}, manager())
    runPassWrite('pass', 'cmd:isesh list', { scope: 'session:smon-mgr' }, manager())
    runPassWrite('hold', 'cmd:npm publish', { scope: 'crew:other-mgr' }, owner())
  })

  it('--session shows only applicable entries, strongest effect then narrowest scope', () => {
    const r = runPassList({ session: 'smon-mgr-a-cli', json: true }, owner())
    const body = JSON.parse(r.out[0])
    expect(body.session).toEqual(IDS['smon-mgr-a-cli'])
    expect(body.entries.map((e: any) => `${e.effect} ${e.scope}`)).toEqual(['block fleet', 'pass crew:smon-mgr', 'pass fleet'])
  })

  it('--scope filters exactly', () => {
    const body = JSON.parse(runPassList({ scope: 'session:smon-mgr', json: true }, owner()).out[0])
    expect(body.entries.map((e: any) => e.match.cmd)).toEqual(['isesh list'])
  })

  it('explain prints the real gate verdict (effect + entry + reason) and the applicable entries', () => {
    const deps = { ...owner(), sessionPaths: () => undefined }
    const r = runPassExplain('smon-mgr', 'tmux send-keys -t ist--w1 y', {}, deps)
    const text = r.out.join('\n')
    expect(text).toMatch(/session smon-mgr: profile=tda-manager crew-of=\(none\)/)
    expect(text).toMatch(/^verdict: block — p_[0-9a-f]{8} \(fleet cmd:tmux send-keys\) — /m)
    expect(text).toMatch(/cmd:isesh list/)
    expect(text).not.toMatch(/imessenger send/) // crew:smon-mgr does not reach smon-mgr itself
    const j = JSON.parse(runPassExplain('smon-mgr', 'tmux send-keys -t ist--w1 y', { json: true }, deps).out[0])
    expect(j.verdict).toMatchObject({ effect: 'block', scope: 'fleet', match: 'cmd:tmux send-keys', outcome: 'DENY' })
    expect(j).not.toHaveProperty('todo')
  })
})

// ─── deprecated aliases ─────────────────────────────────────────────────────

describe('deprecated smon allow / smon rules aliases', () => {
  it('maps old selectors to scopes', () => {
    expect(selectorToScope('all')).toBe('fleet')
    expect(selectorToScope('workers-of=smon-mgr')).toBe('crew:smon-mgr')
    expect(selectorToScope('profile=tda-worker')).toBe('profile:tda-worker')
    expect(selectorToScope('session=x*')).toBe('session:x*')
  })

  it('manager `allow add <regex>` → warning + pass re: entry in crew:M', () => {
    const r = aliasAllowWrite('add', '^npm test$', {}, manager())
    expect(r.code).toBe(0)
    expect(r.err[0]).toMatch(/^\[DEPRECATED\] 'smon allow add' is replaced by 'smon pass add'/)
    expect(read().entries[0]).toMatchObject({ scope: 'crew:smon-mgr', effect: 'pass', match: { re: '^npm test$' } })
  })

  it('owner `allow add` without --for → exit 2; --for all → fleet; deny → block', () => {
    expect(aliasAllowWrite('add', '^ls', {}, owner()).code).toBe(2)
    expect(aliasAllowWrite('add', '^ls', { for: 'all' }, owner()).code).toBe(0)
    expect(aliasAllowWrite('deny', '^rm', { for: 'all' }, owner()).code).toBe(0)
    expect(read().entries.map((e: any) => `${e.scope} ${e.effect}`)).toEqual(['fleet pass', 'fleet block'])
  })

  it('worker `allow add` → refused with warning first', () => {
    const r = aliasAllowWrite('add', '^ls', {}, worker())
    expect(r.code).toBe(1)
    expect(r.err[0]).toMatch(/DEPRECATED/)
    expect(r.err.slice(1).join('\n')).toMatch(/worker profile/)
    expect(existsSync(file())).toBe(false)
  })

  it('`allow remove <bare regex>` finds the re: entry; --matcher stores nothing', () => {
    aliasAllowWrite('add', '^ls', { for: 'all' }, owner())
    expect(aliasAllowRemove('^ls', owner()).code).toBe(0)
    expect(read().entries).toEqual([])
    expect(aliasAllowWrite('add', undefined, { for: 'all', matcher: 'own-worker-approve' }, owner()).code).toBe(1)
  })

  it('commander: `rules list --selector` and `rules explain` forward to pass', async () => {
    const program = new Command()
    program.exitOverride()
    registerRulesAlias(program)
    const outs: string[] = []
    const errs: string[] = []
    vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { outs.push(String(m)) })
    vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { errs.push(String(m)) })
    const prevHome = process.env.HOME
    process.env.HOME = home
    try {
      // HOME is read via os.homedir() at call time
      await program.parseAsync(['node', 'smon', 'rules', 'list', '--selector', 'all', '--json'])
      expect(errs[0]).toMatch(/'smon rules list' is replaced by 'smon pass list'/)
      expect(JSON.parse(outs[0]).entries).toEqual([])
      await program.parseAsync(['node', 'smon', 'rules', 'explain', '--session', 'x', '--', 'ls'])
      expect(errs[1]).toMatch(/'smon rules explain' is replaced by 'smon pass explain'/)
      expect(outs.join('\n')).toMatch(/^verdict: (pass|none|hold|block)/m)
    } finally {
      process.env.HOME = prevHome
    }
  })
})

// ─── vocabulary (design §1) ─────────────────────────────────────────────────

const FORBIDDEN = /\ballow|\bdeny\b|\bask\b|permissions|allowedTools|settings\.json|Bash\(/i

function helpTree(c: Command): string[] {
  return [c.helpInformation(), ...c.commands.flatMap(helpTree)]
}

describe('user-facing text avoids other CLIs\' rule vocabulary', () => {
  it('smon pass help', () => {
    const program = new Command()
    registerPassCommand(program)
    for (const h of helpTree(program.commands.find((c) => c.name() === 'pass')!)) expect(h).not.toMatch(FORBIDDEN)
  })

  it('smon pass outputs and errors (every writer class)', () => {
    const results: PassResult[] = []
    for (const who of [owner, manager, worker, qa, unknownIst]) {
      results.push(
        runPassWrite('pass', 'cmd:ls', {}, who()),
        runPassWrite('hold', 'cmd:ls', { scope: 'fleet' }, who()),
        runPassWrite('block', 'cmd:ls', { scope: 'session:smon-mgr-a-cli' }, who()),
        runPassWrite('pass', 'Read(*)', { scope: 'fleet' }, who()),
        runPassWrite('pass', undefined, { scope: 'bad' }, who()),
        runPassRemove('p_00000000', who()),
        runPassList({ session: 'smon-mgr-a-cli' }, who()),
        runPassExplain('smon-mgr-a-cli', 'ls', {}, who()),
      )
    }
    writeRaw('{bad')
    results.push(runPassWrite('pass', 'cmd:ls', { scope: 'fleet' }, owner()), runPassList({}, owner()), runPassExplain('x', 'ls', {}, owner()))
    for (const r of results) for (const line of [...r.out, ...r.err]) expect(line).not.toMatch(FORBIDDEN)
  })

  it('deprecated aliases are marked as such in help', () => {
    const program = new Command()
    registerAllowAlias(program)
    registerRulesAlias(program)
    for (const c of program.commands) expect(c.description()).toMatch(/^\[DEPRECATED\]/)
  })
})
