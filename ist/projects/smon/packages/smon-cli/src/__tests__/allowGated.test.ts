/**
 * `smon allow` while scoped writes are gated off (pre-2b-gate shipping mode):
 * exact v1 behaviour, scoped features refused without storing anything.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Command } from 'commander'
import { SCOPED_RULE_WRITES_ENABLED } from '../rules/featureFlags.js'
import { allowAdd, allowDeny, allowRemove, allowList, registerAllowCommand, loadAllowPatterns } from '../cli/allow.js'
import { saveRules } from '../rules/store.js'

let home: string
const file = () => join(home, '.ist', 'smon', 'allow-patterns.json')
const raw = () => readFileSync(file(), 'utf-8')
const write = (body: unknown) => {
  mkdirSync(join(home, '.ist', 'smon'), { recursive: true })
  writeFileSync(file(), typeof body === 'string' ? body : JSON.stringify(body))
}
const manager = { caller: { sessionName: 'smon-mgr', source: 'env' as const, registered: true, profile: 'tda-manager' } }
const owner = { caller: { inTmux: false } }
const worker = { caller: { sessionName: 'w1', source: 'env' as const, registered: true, profile: 'tda-worker' } }

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'smon-allow-gated-')) })
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('feature flag', () => {
  it('ships OFF until the 2b-gate integration', () => {
    expect(SCOPED_RULE_WRITES_ENABLED).toBe(false)
  })
})

describe('v1 behaviour (flag off)', () => {
  it('manager add = immediate global allow, v1 file format', () => {
    const r = allowAdd('^npx vitest run\\b', {}, { home, ...manager })
    expect(r).toEqual({ code: 0, out: ['Added pattern: ^npx vitest run\\b', 'Total patterns: 1'], err: [] })
    expect(JSON.parse(raw())).toEqual({ patterns: ['^npx vitest run\\b'] })
    expect(loadAllowPatterns(home)).toEqual(['^npx vitest run\\b'])
  })
  it('owner add needs no --for', () => {
    expect(allowAdd('^ls\\b', {}, { home, ...owner }).code).toBe(0)
    expect(JSON.parse(raw())).toEqual({ patterns: ['^ls\\b'] })
  })
  it('existing v1 file stays v1 and keeps entries exactly (incl. invalid / duplicate ones)', () => {
    write({ patterns: ['^a', '(', '^a'] })
    allowAdd('^b', {}, { home, ...owner })
    expect(JSON.parse(raw())).toEqual({ patterns: ['^a', '(', '^a', '^b'] })
  })
  it('duplicate add is a no-op; invalid regex exits 1; worker caller exits 1', () => {
    allowAdd('^a', {}, { home, ...owner })
    expect(allowAdd('^a', {}, { home, ...owner }).out).toEqual(['Pattern already exists: ^a'])
    expect(allowAdd('(', {}, { home, ...owner }).code).toBe(1)
    const w = allowAdd('^z', {}, { home, ...worker })
    expect(w.code).toBe(1)
    expect(w.err[0]).toMatch(/denied — worker profile/)
    expect(JSON.parse(raw())).toEqual({ patterns: ['^a'] })
  })
  it('remove by exact regex; unknown → exit 1 "Pattern not found"', () => {
    write({ patterns: ['^a', '^b'] })
    expect(allowRemove('^a', { home, ...owner }).out).toEqual(['Removed pattern: ^a', 'Remaining patterns: 1'])
    expect(JSON.parse(raw())).toEqual({ patterns: ['^b'] })
    expect(allowRemove('^nope', { home, ...owner })).toMatchObject({ code: 1, err: ['Pattern not found: ^nope'] })
  })
  it('list prints the v1 view', () => {
    expect(allowList({ home }).out).toEqual(['No allow patterns configured.', 'Use "smon allow add <pattern>" to add one.'])
    write({ patterns: ['^a'] })
    expect(allowList({ home }).out).toEqual(['Allow patterns (1):', '  ^a'])
  })
  it('a v2 file (from a scoped build) is kept v2: add/remove work on the all-allow view', () => {
    saveRules([{ id: 'r_00000001', selector: { kind: 'workers-of', manager: 'm' }, effect: 'deny', match: { regex: '^cat' }, source: { type: 'smon' } }], home)
    expect(allowAdd('^x', {}, { home, ...owner }).code).toBe(0)
    const body = JSON.parse(raw())
    expect(body.schemaVersion).toBe(2)
    expect(body.patterns).toEqual(['^x'])
    expect(body.rules).toHaveLength(2)
    expect(allowList({ home }).out).toEqual(['Allow patterns (1):', '  ^x', '(1 stored scoped rule(s) not applied — see "smon rules list")'])
    expect(allowRemove('^x', { home, ...owner }).code).toBe(0)
    expect(JSON.parse(raw()).rules).toHaveLength(1)
  })
  it('a corrupt file is refused (not overwritten)', () => {
    write('{ nope')
    expect(allowAdd('^a', {}, { home, ...owner }).code).toBe(1)
    expect(raw()).toBe('{ nope')
  })
})

describe('scoped features refused (flag off), nothing stored', () => {
  it.each([
    [{ for: 'all' }, '--for'],
    [{ matcher: 'own-worker-approve' }, '--matcher'],
    [{ note: 'x' }, '--note'],
    [{ yes: true }, '--yes'],
  ])('add %j', (o, flag) => {
    const r = allowAdd('^a', o, { home, ...owner })
    expect(r.code).toBe(1)
    expect(r.err[0]).toContain(flag)
    expect(r.err[0]).toContain('not available until the scoped-rules gate integration (2b-gate) — nothing was stored')
    expect(existsSync(file())).toBe(false)
  })
  it('deny', () => {
    const r = allowDeny('^cat', {}, { home, ...owner })
    expect(r.code).toBe(1)
    expect(r.err[0]).toMatch(/'smon allow deny' is not available/)
    expect(existsSync(file())).toBe(false)
  })
  it('remove by rule id', () => {
    write({ patterns: ['^a'] })
    const r = allowRemove('r_1a2b3c4d', { home, ...owner })
    expect(r.code).toBe(1)
    expect(r.err[0]).toMatch(/Removing a rule by id is not available/)
    expect(JSON.parse(raw())).toEqual({ patterns: ['^a'] })
  })
  it('flag on routes to the scoped implementation', () => {
    const r = allowAdd('^a', {}, { home, ...manager, scoped: true })
    expect(r.out[0]).toMatch(/^Added rule r_[0-9a-f]{8}: workers-of=smon-mgr allow/)
  })
})

describe('commander wiring (flag off)', () => {
  it('scoped options are hidden from help but still give the clear error', async () => {
    const program = new Command()
    program.exitOverride()
    registerAllowCommand(program, false)
    const allow = program.commands.find((c) => c.name() === 'allow')!
    const add = allow.commands.find((c) => c.name() === 'add')!
    expect(add.helpInformation()).not.toContain('--for')
    expect(allow.helpInformation()).not.toMatch(/\bdeny\b/)

    const errs: string[] = []
    vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { errs.push(String(m)) })
    const exit = vi.spyOn(process, 'exit').mockImplementation(((c: number) => { throw new Error(`exit ${c}`) }) as never)
    await expect(program.parseAsync(['node', 'smon', 'allow', 'add', '--for', 'all', '^a'])).rejects.toThrow('exit 1')
    expect(errs[0]).toMatch(/'smon allow add --for' is not available/)
    exit.mockRestore()
    vi.restoreAllMocks()
  })
})
