import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { loadRuleFile, saveRules, legacyRuleId, allAllowRegexes, addRule } from '../rules/store.js'
import { runAllowWrite, runAllowRemove, runAllowList, loadAllowPatterns, NOT_ENFORCED_NOTE } from '../cli/allow.js'

let home: string
const file = () => join(home, '.ist', 'smon', 'allow-patterns.json')
const write = (body: unknown) => {
  mkdirSync(join(home, '.ist', 'smon'), { recursive: true })
  writeFileSync(file(), typeof body === 'string' ? body : JSON.stringify(body))
}
const read = () => JSON.parse(readFileSync(file(), 'utf-8'))

const manager = { caller: { sessionName: 'smon-mgr', source: 'env' as const, registered: true, profile: 'tda-manager' } }
const owner = { caller: { inTmux: false } }
const worker = { caller: { sessionName: 'w1', source: 'env' as const, registered: true, profile: 'tda-worker' } }

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'smon-allow2-')) })
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('rule store v1/v2', () => {
  it('absent file → no rules', () => {
    expect(loadRuleFile(home)).toMatchObject({ schemaVersion: 0, rules: [] })
  })
  it('v1 patterns read as legacy all/allow rules with stable ids (file not rewritten)', () => {
    write({ patterns: ['^git status$', '^ls\\b', '^git status$', '('] })
    const f = loadRuleFile(home)
    expect(f.schemaVersion).toBe(1)
    expect(f.rules.map((r) => r.match)).toEqual([{ regex: '^git status$' }, { regex: '^ls\\b' }])
    expect(f.rules[0]).toMatchObject({ id: legacyRuleId('^git status$'), selector: { kind: 'all' }, effect: 'allow', source: { type: 'legacy' } })
    expect(loadRuleFile(home).rules[0].id).toBe(f.rules[0].id)
    expect(read()).toEqual({ patterns: ['^git status$', '^ls\\b', '^git status$', '('] })
  })
  it('v2 round trip with patterns mirror of all/allow regex only', () => {
    let rules = loadRuleFile(home).rules
    for (const r of [
      { selector: { kind: 'all' as const }, effect: 'allow' as const, match: { regex: '^a' } },
      { selector: { kind: 'all' as const }, effect: 'deny' as const, match: { regex: '^b' } },
      { selector: { kind: 'workers-of' as const, manager: 'm' }, effect: 'allow' as const, match: { regex: '^c' } },
    ]) {
      const o = addRule(rules, r)
      if (o.kind !== 'added') throw new Error(o.kind)
      rules = o.rules
    }
    saveRules(rules, home)
    expect(read().schemaVersion).toBe(2)
    expect(read().patterns).toEqual(['^a'])
    expect(loadRuleFile(home).rules).toEqual(rules)
    expect(allAllowRegexes(rules)).toEqual(['^a'])
  })
  it('invalid v2 rules are dropped and reported; others kept', () => {
    write({ schemaVersion: 2, rules: [
      { id: 'r_1', selector: { kind: 'all' }, effect: 'allow', match: { regex: '^ok' } },
      { id: 'r_2', selector: { kind: 'nope' }, effect: 'allow', match: { regex: '^x' } },
      { id: 'r_3', selector: { kind: 'all' }, effect: 'maybe', match: { regex: '^x' } },
      { id: 'r_4', selector: { kind: 'all' }, effect: 'allow', match: { regex: '(' } },
      { id: 'r_1', selector: { kind: 'all' }, effect: 'allow', match: { regex: '^dup' } },
    ] })
    const f = loadRuleFile(home)
    expect(f.rules.map((r) => r.id)).toEqual(['r_1'])
    expect(f.invalid.map((i) => i.index)).toEqual([1, 2, 3, 4])
  })
  it('corrupt file / future schema → error, no rules, writes refused', () => {
    write('{ nope')
    expect(loadRuleFile(home).error).toMatch(/unreadable/)
    expect(loadAllowPatterns(home)).toEqual([])
    const r = runAllowWrite({ effect: 'allow', pattern: '^x', for: 'all' }, { home, ...owner })
    expect(r.code).toBe(1)
    expect(readFileSync(file(), 'utf-8')).toBe('{ nope')
    write({ schemaVersion: 3, rules: [] })
    expect(loadRuleFile(home).error).toMatch(/unsupported schemaVersion 3/)
  })
})

describe('smon allow add / deny', () => {
  it('manager default selector = workers-of=<self>; not enforced yet note', () => {
    const r = runAllowWrite({ effect: 'allow', pattern: '^npx vitest run\\b' }, { home, ...manager })
    expect(r.code).toBe(0)
    expect(r.out[0]).toMatch(/^Added rule r_[0-9a-f]{8}: workers-of=smon-mgr allow \^npx vitest run/)
    expect(r.out).toContain(NOT_ENFORCED_NOTE)
    const rule = read().rules[0]
    expect(rule).toMatchObject({ selector: { kind: 'workers-of', manager: 'smon-mgr' }, effect: 'allow', createdBy: 'smon-mgr', source: { type: 'smon' } })
    expect(read().patterns).toEqual([])
  })
  it('owner without --for → exit 2', () => {
    expect(runAllowWrite({ effect: 'allow', pattern: '^x' }, { home, ...owner }).code).toBe(2)
    expect(existsSync(file())).toBe(false)
  })
  it('owner --for all → enforced now (mirrored to patterns), no note', () => {
    const r = runAllowWrite({ effect: 'allow', pattern: '^git log\\b', for: 'all' }, { home, ...owner })
    expect(r.code).toBe(0)
    expect(r.out).not.toContain(NOT_ENFORCED_NOTE)
    expect(read().patterns).toEqual(['^git log\\b'])
    expect(loadAllowPatterns(home)).toEqual(['^git log\\b'])
  })
  it('manager may not write all / profile / other manager → exit 3', () => {
    for (const f of ['all', 'profile=tda-manager', 'workers-of=other', 'session=other']) {
      expect(runAllowWrite({ effect: 'allow', pattern: '^x', for: f }, { home, ...manager }).code, f).toBe(3)
    }
    expect(existsSync(file())).toBe(false)
  })
  it('manager may write session=<self> with the own-worker-approve matcher', () => {
    const r = runAllowWrite({ effect: 'allow', for: 'session=smon-mgr', matcher: 'own-worker-approve' }, { home, ...manager })
    expect(r.code).toBe(0)
    expect(read().rules[0].match).toEqual({ matcher: 'own-worker-approve' })
  })
  it('worker caller → exit 1 (callerGuard)', () => {
    const r = runAllowWrite({ effect: 'allow', pattern: '^x' }, { home, ...worker })
    expect(r.code).toBe(1)
    expect(r.err[0]).toMatch(/denied — worker profile/)
  })
  it('invalid selector → exit 3; invalid regex → exit 1; matcher+regex → exit 1', () => {
    expect(runAllowWrite({ effect: 'allow', pattern: '^x', for: 'bogus' }, { home, ...owner }).code).toBe(3)
    expect(runAllowWrite({ effect: 'allow', pattern: '(', for: 'all' }, { home, ...owner }).code).toBe(1)
    expect(runAllowWrite({ effect: 'allow', pattern: '^x', matcher: 'own-worker-approve', for: 'all' }, { home, ...owner }).code).toBe(1)
    expect(runAllowWrite({ effect: 'deny', matcher: 'own-worker-approve', for: 'all' }, { home, ...owner }).code).toBe(1)
  })
  it('session glob matching workers needs --yes', () => {
    mkdirSync(join(home, '.ist', 'state', 'sessions'), { recursive: true })
    writeFileSync(join(home, '.ist', 'state', 'sessions', 'smon-mgr-a.json'), JSON.stringify({ manager: 'smon-mgr' }))
    const r = runAllowWrite({ effect: 'allow', pattern: '^x', for: 'session=smon-mgr*' }, { home, ...owner })
    expect(r.code).toBe(3)
    expect(r.err[0]).toMatch(/smon-mgr-a/)
    expect(runAllowWrite({ effect: 'allow', pattern: '^x', for: 'session=smon-mgr*', yes: true }, { home, ...owner }).code).toBe(0)
  })
  it('duplicate → no-op; opposite effect on same target → exit 3', () => {
    runAllowWrite({ effect: 'allow', pattern: '^cat\\s', for: 'workers-of=smon-mgr' }, { home, ...owner })
    expect(runAllowWrite({ effect: 'allow', pattern: '^cat\\s', for: 'workers-of=smon-mgr' }, { home, ...owner }).out[0]).toMatch(/already exists/)
    expect(runAllowWrite({ effect: 'deny', pattern: '^cat\\s', for: 'workers-of=smon-mgr' }, { home, ...owner }).code).toBe(3)
    // same regex, different selector is fine
    expect(runAllowWrite({ effect: 'deny', pattern: '^cat\\s', for: 'all' }, { home, ...owner }).code).toBe(0)
    expect(read().rules).toHaveLength(2)
  })
  it('first write migrates a v1 file to v2, keeping legacy patterns', () => {
    write({ patterns: ['^ls\\b'] })
    const r = runAllowWrite({ effect: 'deny', pattern: '^cat\\s', for: 'workers-of=m' }, { home, ...owner })
    expect(r.out.some((l) => /Migrated .* schemaVersion 2 \(1 legacy/.test(l))).toBe(true)
    const body = read()
    expect(body.schemaVersion).toBe(2)
    expect(body.patterns).toEqual(['^ls\\b'])
    expect(body.rules[0]).toMatchObject({ id: legacyRuleId('^ls\\b'), source: { type: 'legacy' } })
  })
})

describe('smon allow remove / list', () => {
  it('remove by id; manager may remove only rules it may write', () => {
    runAllowWrite({ effect: 'allow', pattern: '^a', for: 'all' }, { home, ...owner })
    runAllowWrite({ effect: 'allow', pattern: '^b' }, { home, ...manager })
    const [allRule, mine] = read().rules
    expect(runAllowRemove(allRule.id, { home, ...manager }).code).toBe(3)
    expect(runAllowRemove(mine.id, { home, ...manager }).code).toBe(0)
    expect(read().rules.map((r: any) => r.id)).toEqual([allRule.id])
  })
  it('remove by exact regex (v1 compat); ambiguous → exit 3 with ids', () => {
    write({ patterns: ['^ls\\b'] })
    expect(runAllowRemove('^ls\\b', { home, ...owner }).code).toBe(0)
    expect(read().rules).toEqual([])
    runAllowWrite({ effect: 'allow', pattern: '^x', for: 'all' }, { home, ...owner })
    runAllowWrite({ effect: 'allow', pattern: '^x', for: 'workers-of=m' }, { home, ...owner })
    const r = runAllowRemove('^x', { home, ...owner })
    expect(r.code).toBe(3)
    expect(r.err.length).toBe(3)
    expect(runAllowRemove('^nope', { home, ...owner }).code).toBe(1)
  })
  it('list sorts by specificity and marks unenforced rules', () => {
    runAllowWrite({ effect: 'allow', pattern: '^a', for: 'all' }, { home, ...owner })
    runAllowWrite({ effect: 'allow', pattern: '^b', for: 'session=smon-mgr' }, { home, ...owner })
    const out = runAllowList({ home }).out
    expect(out[0]).toBe('Rules (2):')
    expect(out[1]).toMatch(/session=smon-mgr .*\^b {2}\(not enforced yet\)$/)
    expect(out[2]).toMatch(/all .*\^a$/)
  })
})
