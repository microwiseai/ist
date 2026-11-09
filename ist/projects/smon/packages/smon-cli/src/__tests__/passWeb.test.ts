/**
 * design-web-approval-1022: passbook `tool:websearch` (web search, any query)
 * and `domain:*` (fetch, any public host) — parse / format / disk round-trip,
 * --websearch shortcut, the wildcard scope guard (fleet / profile refused
 * unless --force-global), the interim regex bridge and explain filtering.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { runPassWrite, runPassExplain, resolveMatchText, explainKind, type PassDeps, type ExplainDeps } from '../cli/pass.js'
import {
  parseMatch,
  formatMatch,
  validateMatchObject,
  isWildcardMatch,
  isGlobalReachScope,
  matchAppliesTo,
  type PassEntry,
  type SessionIdentity,
} from '../passbook/model.js'
import { entryToGateRegex } from '../passbook/bridge.js'
import { loadPassbook } from '../passbook/store.js'

let home: string
const file = () => join(home, '.ist', 'smon', 'passbook.json')
const read = () => JSON.parse(readFileSync(file(), 'utf-8'))
const IDS: Record<string, SessionIdentity> = {
  'smon-mgr': { name: 'smon-mgr', profile: 'tda-manager' },
  'smon-mgr-w': { name: 'smon-mgr-w', profile: 'tda-worker', manager: 'smon-mgr' },
}
const identityOf = (n: string) => IDS[n] ?? { name: n }
const as = (caller: PassDeps['caller']): PassDeps => ({ home, caller, identityOf })
const owner = () => as({ inTmux: false })
const manager = () => as({ sessionName: 'smon-mgr', source: 'env', registered: true, profile: 'tda-manager' })
const xdeps = (): ExplainDeps => ({ home, identityOf, sessionPaths: () => undefined })

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'smon-web-')); mkdirSync(join(home, '.ist', 'smon'), { recursive: true }) })
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('model: tool:websearch / domain:*', () => {
  it('tool:websearch parses (case-insensitive) and formats back', () => {
    expect(parseMatch('tool:websearch')).toEqual({ ok: true, value: { tool: 'websearch' } })
    expect(parseMatch('tool:WebSearch')).toEqual({ ok: true, value: { tool: 'websearch' } })
    expect(formatMatch({ tool: 'websearch' })).toBe('tool:websearch')
    for (const bad of ['tool:', 'tool:webfetch', 'tool:bash', 'tool:websearch x']) expect(parseMatch(bad).ok).toBe(false)
  })
  it('domain:* parses and formats back', () => {
    expect(parseMatch('domain:*')).toEqual({ ok: true, value: { domain: '*' } })
    expect(parseMatch('domain: * ')).toEqual({ ok: true, value: { domain: '*' } })
    expect(formatMatch({ domain: '*' })).toBe('domain:*')
  })
  it('disk validation round-trip', () => {
    expect(validateMatchObject({ tool: 'websearch' })).toEqual({ ok: true, value: { tool: 'websearch' } })
    expect(validateMatchObject({ domain: '*' })).toEqual({ ok: true, value: { domain: '*' } })
    expect(validateMatchObject({ tool: 'bash' }).ok).toBe(false)
  })
  it('WebSearch(...) tool-call syntax is refused with a hint', () => {
    const r = parseMatch('WebSearch(foo)')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/tool:websearch/)
  })
  it('wildcards and global-reach scopes', () => {
    expect(isWildcardMatch({ domain: '*' })).toBe(true)
    expect(isWildcardMatch({ tool: 'websearch' })).toBe(true)
    expect(isWildcardMatch({ domain: '*.a.com' })).toBe(false)
    expect(isWildcardMatch({ re: '.*' })).toBe(false)
    expect(isGlobalReachScope({ kind: 'fleet' })).toBe(true)
    expect(isGlobalReachScope({ kind: 'profile', name: 'tda-worker' })).toBe(true)
    expect(isGlobalReachScope({ kind: 'crew', manager: 'm' })).toBe(false)
    expect(isGlobalReachScope({ kind: 'session', glob: 'a-*' })).toBe(false)
  })
  it('which request kinds a match applies to', () => {
    expect(matchAppliesTo({ tool: 'websearch' }, 'websearch')).toBe(true)
    expect(matchAppliesTo({ tool: 'websearch' }, 'bash')).toBe(false)
    expect(matchAppliesTo({ tool: 'websearch' }, 'fetch')).toBe(false)
    // contract r2: re: never tests a web search query (no leak of re:.* rules)
    expect(matchAppliesTo({ re: '.*' }, 'websearch')).toBe(false)
    expect(matchAppliesTo({ re: 'x' }, 'bash')).toBe(true)
    expect(matchAppliesTo({ re: 'x' }, 'fetch')).toBe(false)
    expect(matchAppliesTo({ cmd: 'git' }, 'websearch')).toBe(false)
    expect(matchAppliesTo({ domain: '*' }, 'fetch')).toBe(true)
    expect(matchAppliesTo({ domain: '*' }, 'websearch')).toBe(false)
  })
})

describe('bridge: new forms never become command regexes', () => {
  const base = { id: 'p_1', scope: { kind: 'fleet' as const }, effect: 'pass' as const, by: 'owner', at: 'x' }
  it('tool:websearch and domain:* are skipped', () => {
    expect(entryToGateRegex({ ...base, match: { tool: 'websearch' } } as PassEntry)).toBeNull()
    expect(entryToGateRegex({ ...base, match: { domain: '*' } } as PassEntry)).toBeNull()
  })
})

describe('smon pass add: --websearch and the wildcard scope guard', () => {
  it('--websearch is tool:websearch; exclusive with other match sources', () => {
    expect(resolveMatchText(undefined, { websearch: true })).toEqual({ text: 'tool:websearch' })
    expect('error' in resolveMatchText('re:x', { websearch: true })).toBe(true)
    expect('error' in resolveMatchText(undefined, { websearch: true, domain: '*' })).toBe(true)
  })
  it('manager default scope (crew) is allowed for both wildcards', () => {
    const a = runPassWrite('pass', undefined, { websearch: true }, manager())
    expect(a.code).toBe(0)
    expect(a.entry?.scope).toEqual({ kind: 'crew', manager: 'smon-mgr' })
    const b = runPassWrite('pass', 'domain:*', {}, manager())
    expect(b.code).toBe(0)
    const disk = read().entries.map((e: any) => e.match)
    expect(disk).toEqual([{ tool: 'websearch' }, { domain: '*' }])
    // reloads cleanly
    expect(loadPassbook(home).entries.map((e) => formatMatch(e.match))).toEqual(['tool:websearch', 'domain:*'])
  })
  it('session scope is allowed from the owner terminal', () => {
    expect(runPassWrite('pass', 'tool:websearch', { scope: 'session:post-mgr-research' }, owner()).code).toBe(0)
    expect(runPassWrite('pass', undefined, { domain: '*', scope: 'session:post-mgr-*' }, owner()).code).toBe(0)
  })
  it('fleet / profile scope refused without --force-global (exit 3, nothing written)', () => {
    for (const [m, scope] of [['domain:*', 'fleet'], ['tool:websearch', 'fleet'], ['domain:*', 'profile:tda-worker'], ['tool:websearch', 'session:*']]) {
      const r = runPassWrite('pass', m, { scope }, owner())
      expect(r.code).toBe(3)
      expect(r.err.join('\n')).toMatch(/--force-global/)
    }
    expect(loadPassbook(home).entries).toEqual([])
  })
  it('--force-global allows it', () => {
    const r = runPassWrite('pass', 'domain:*', { scope: 'fleet', forceGlobal: true }, owner())
    expect(r.code).toBe(0)
    expect(r.entry?.scope).toEqual({ kind: 'fleet' })
  })
  it('the guard is about wildcards only: explicit hosts stay fleet-writable; hold/block of wildcards guarded too', () => {
    expect(runPassWrite('pass', 'domain:docs.python.org', { scope: 'fleet' }, owner()).code).toBe(0)
    expect(runPassWrite('block', 'domain:*', { scope: 'fleet' }, owner()).code).toBe(3)
  })
  it('--reach is refused for tool:websearch', () => {
    const r = runPassWrite('pass', 'tool:websearch', { scope: 'session:x', reach: 'whole' }, owner())
    expect(r.code).toBe(1)
  })
})

describe('smon pass explain --websearch', () => {
  it('kind detection', () => {
    expect(explainKind('rust async', { websearch: true })).toBe('websearch')
    expect(explainKind('https://a.com/')).toBe('fetch')
    expect(explainKind('ls -la')).toBe('bash')
  })
  it('--fetch with --websearch is an error', () => {
    expect(runPassExplain('smon-mgr-w', 'x', { fetch: true, websearch: true }, xdeps()).code).toBe(1)
  })
  it('lists tool:websearch entries only, never re/url/domain/cmd', () => {
    runPassWrite('pass', 'tool:websearch', {}, manager())
    runPassWrite('pass', 'domain:*', {}, manager())
    runPassWrite('pass', 'cmd:git', {}, manager())
    runPassWrite('hold', 're:secret', {}, manager())
    const r = runPassExplain('smon-mgr-w', 'vitest config', { websearch: true, json: true }, xdeps())
    expect(r.code).toBe(0)
    const body = JSON.parse(r.out[0])
    expect(body.request).toBe('websearch')
    expect(body.entries.map((e: any) => Object.keys(e.match)[0])).toEqual(['tool'])
  })
  it('bash explain no longer lists tool:websearch entries', () => {
    runPassWrite('pass', 'tool:websearch', {}, manager())
    const r = runPassExplain('smon-mgr-w', 'ls', { json: true }, xdeps())
    expect(JSON.parse(r.out[0]).entries).toEqual([])
  })
})
