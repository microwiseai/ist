/**
 * smon-cli 0.8.6 + smon-approval 0.6.10: passbook url / domain matches (fetch
 * requests only) — storage, CLI (--url / --domain), scope protections, list,
 * explain — and describeTarget forwarding through smon-cli's handler wrappers.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { runPassWrite, runPassRemove, runPassList, runPassExplain, explainVerdict, resolveMatchText, isFetchText, type PassDeps, type ExplainDeps } from '../cli/pass.js'
import { parseMatch, formatMatch, validateMatchObject, type SessionIdentity } from '../passbook/model.js'
import { entryToGateRegex } from '../passbook/bridge.js'
import { loadPassbook } from '../passbook/store.js'
import { createAuditedHandler } from '../cli/auditedHandler.js'
import { createApproveOnlyHandler } from '../cli/approveOnlyHandler.js'
import { createManagerGuardHandler } from '../cli/managerGuard.js'
import { forwardDescribeTarget } from '../cli/describeTarget.js'

let home: string
const file = () => join(home, '.ist', 'smon', 'passbook.json')
const read = () => JSON.parse(readFileSync(file(), 'utf-8'))
const IDS: Record<string, SessionIdentity> = {
  'smon-mgr': { name: 'smon-mgr', profile: 'tda-manager' },
  'smon-mgr-w': { name: 'smon-mgr-w', profile: 'tda-worker', manager: 'smon-mgr' },
  'other-mgr-w': { name: 'other-mgr-w', profile: 'tda-worker', manager: 'other-mgr' },
}
const identityOf = (n: string) => IDS[n] ?? { name: n }
const as = (caller: PassDeps['caller']): PassDeps => ({ home, caller, identityOf })
const owner = () => as({ inTmux: false })
const manager = () => as({ sessionName: 'smon-mgr', source: 'env', registered: true, profile: 'tda-manager' })
const worker = () => as({ sessionName: 'smon-mgr-w', source: 'env', registered: true, profile: 'tda-worker', manager: 'smon-mgr' })
const xdeps = (): ExplainDeps => ({ home, identityOf, sessionPaths: () => undefined })

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'smon-fetch-')); mkdirSync(join(home, '.ist', 'smon'), { recursive: true }) })
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('model: url / domain matches', () => {
  it('url: http(s) only, no credentials, stored as URL.href', () => {
    expect(parseMatch('url:https://a.com/docs')).toEqual({ ok: true, value: { url: 'https://a.com/docs' } })
    expect(parseMatch('url:https://A.com')).toEqual({ ok: true, value: { url: 'https://a.com/' } })
    for (const bad of ['url:', 'url:ftp://a.com/x', 'url:https://u:p@a.com/', 'url:not a url', 'url:file:///etc/passwd']) {
      expect(parseMatch(bad).ok).toBe(false)
    }
  })
  it('domain: host or *.host, lowercased', () => {
    expect(parseMatch('domain:OpenAI.com')).toEqual({ ok: true, value: { domain: 'openai.com' } })
    expect(parseMatch('domain:*.openai.com')).toEqual({ ok: true, value: { domain: '*.openai.com' } })
    for (const bad of ['domain:', 'domain:localhost', 'domain:*.com.', 'domain:a.com/x', 'domain:https://a.com', 'domain:**', 'domain:*.*', 'domain:a*.b.com']) {
      expect(parseMatch(bad).ok).toBe(false)
    }
  })
  it('format / disk validation round-trip', () => {
    expect(formatMatch({ url: 'https://a.com/x' })).toBe('url:https://a.com/x')
    expect(formatMatch({ domain: '*.a.com' })).toBe('domain:*.a.com')
    expect(validateMatchObject({ url: 'https://a.com/x' })).toEqual({ ok: true, value: { url: 'https://a.com/x' } })
    expect(validateMatchObject({ domain: 'a.com' })).toEqual({ ok: true, value: { domain: 'a.com' } })
    expect(validateMatchObject({ url: 'ftp://a.com' }).ok).toBe(false)
  })
  it('the interim regex bridge never turns a url/domain entry into a command regex', () => {
    const base = { id: 'p_1', scope: { kind: 'fleet' as const }, effect: 'pass' as const, by: 'owner', at: 'x' }
    expect(entryToGateRegex({ ...base, match: { url: 'https://a.com/' } })).toBeNull()
    expect(entryToGateRegex({ ...base, match: { domain: 'a.com' } })).toBeNull()
  })
})

describe('CLI: smon pass add --url / --domain', () => {
  it('resolveMatchText: exactly one of match / --url / --domain', () => {
    expect(resolveMatchText(undefined, { url: 'https://a.com' })).toEqual({ text: 'url:https://a.com' })
    expect(resolveMatchText(undefined, { domain: '*.a.com' })).toEqual({ text: 'domain:*.a.com' })
    expect(resolveMatchText('cmd:ls', {})).toEqual({ text: 'cmd:ls' })
    expect('error' in resolveMatchText('cmd:ls', { url: 'https://a.com' })).toBe(true)
    expect('error' in resolveMatchText(undefined, { url: 'https://a.com', domain: 'a.com' })).toBe(true)
    expect('error' in resolveMatchText(undefined, {})).toBe(true)
  })

  it('owner: --url / --domain / url: text stored; list shows them', () => {
    expect(runPassWrite('pass', undefined, { scope: 'fleet', url: 'https://docs.a.com/guide' }, owner()).code).toBe(0)
    expect(runPassWrite('block', undefined, { scope: 'fleet', domain: '*.evil.com' }, owner()).code).toBe(0)
    expect(runPassWrite('hold', 'domain:b.com', { scope: 'fleet' }, owner()).code).toBe(0)
    expect(read().entries.map((e: any) => [e.effect, e.match])).toEqual([
      ['pass', { url: 'https://docs.a.com/guide' }],
      ['block', { domain: '*.evil.com' }],
      ['hold', { domain: 'b.com' }],
    ])
    expect(loadPassbook(home).entries).toHaveLength(3)
    const text = runPassList({}, owner()).out.join('\n')
    expect(text).toMatch(/fleet\s+pass\s+url:https:\/\/docs\.a\.com\/guide/)
    expect(text).toMatch(/fleet\s+block\s+domain:\*\.evil\.com/)
    const json = JSON.parse(runPassList({ json: true }, owner()).out[0])
    expect(JSON.stringify(json)).toContain('"domain":"*.evil.com"')
  })

  it('same owner-terminal scope protections as other matches', () => {
    // owner must name a scope
    expect(runPassWrite('pass', undefined, { url: 'https://a.com' }, owner()).code).toBe(2)
    // manager: crew default; fleet/profile/other crews refused
    expect(runPassWrite('pass', undefined, { domain: 'a.com' }, manager()).code).toBe(0)
    expect(read().entries[0].scope).toBe('crew:smon-mgr')
    for (const scope of ['fleet', 'profile:tda-worker', 'crew:other-mgr', 'session:other-mgr-w']) {
      expect(runPassWrite('pass', undefined, { scope, url: 'https://a.com/x' }, manager()).code).toBe(3)
    }
    // worker: refused outright
    expect(runPassWrite('pass', undefined, { scope: 'session:smon-mgr-w', domain: 'a.com' }, worker()).code).toBe(1)
  })

  it('--reach is for command matches only; bad url/domain → exit 1', () => {
    expect(runPassWrite('pass', undefined, { scope: 'fleet', url: 'https://a.com', reach: 'whole' }, owner()).err[0]).toMatch(/--reach applies to command matches only/)
    expect(runPassWrite('pass', undefined, { scope: 'fleet', url: 'ftp://a.com' }, owner()).code).toBe(1)
    expect(runPassWrite('pass', undefined, { scope: 'fleet', domain: 'not a host' }, owner()).code).toBe(1)
  })

  it('remove by the match text as typed (normalized like add)', () => {
    runPassWrite('pass', undefined, { scope: 'fleet', url: 'https://A.com' }, owner())
    expect(runPassRemove('url:https://a.com', owner()).code).toBe(0)
    runPassWrite('pass', undefined, { scope: 'fleet', domain: 'B.com' }, owner())
    expect(runPassRemove('domain:B.com', owner()).code).toBe(0)
    expect(read().entries).toEqual([])
  })
})

describe('explain: fetch requests', () => {
  beforeEach(() => {
    runPassWrite('pass', undefined, { scope: 'fleet', url: 'https://docs.a.com/guide' }, owner())
    runPassWrite('pass', undefined, { scope: 'crew:smon-mgr', domain: '*.openai.com' }, owner())
    runPassWrite('block', undefined, { scope: 'fleet', domain: 'evil.com' }, owner())
    runPassWrite('pass', 'cmd:ls', { scope: 'fleet' }, owner())
  })

  it('bare URL or --fetch judges a fetch: url prefix on a path boundary, domain exact / *.host', () => {
    const v = (s: string, u: string) => explainVerdict(s, u, xdeps())
    expect(v('smon-mgr-w', 'https://docs.a.com/guide/x?q=1')).toMatchObject({ kind: 'fetch', verdict: { effect: 'pass' } })
    expect(v('smon-mgr-w', 'https://docs.a.com/guide-other').verdict.effect).not.toBe('pass')
    expect(v('smon-mgr-w', 'https://platform.openai.com/docs').verdict.effect).toBe('pass')
    expect(v('smon-mgr-w', 'https://openai.com/').verdict.effect).not.toBe('pass') // apex excluded by *.
    expect(v('other-mgr-w', 'https://platform.openai.com/docs').verdict.effect).not.toBe('pass') // crew scope
    expect(v('smon-mgr-w', 'https://evil.com/x').verdict.effect).toBe('block')
    // no rule → human only
    expect(v('smon-mgr-w', 'https://unknown.org/').verdict).toMatchObject({ effect: 'hold', humanOnly: true })
  })

  it('url/domain entries never pass a command, and command entries never pass a fetch', () => {
    expect(explainVerdict('smon-mgr-w', 'curl https://docs.a.com/guide', xdeps()).kind).toBe('bash')
    expect(explainVerdict('smon-mgr-w', 'curl https://docs.a.com/guide', xdeps()).verdict.effect).not.toBe('pass')
    expect(explainVerdict('smon-mgr-w', 'ls', { ...xdeps(), fetch: true }).verdict.effect).not.toBe('pass')
  })

  it('text and JSON show the fetch and only url/domain entries', () => {
    const t = runPassExplain('smon-mgr-w', 'https://platform.openai.com/docs', {}, xdeps()).out.join('\n')
    expect(t).toMatch(/^fetch: https:\/\/platform\.openai\.com\/docs$/m)
    expect(t).toMatch(/verdict: pass — p_\w+ \(crew:smon-mgr domain:\*\.openai\.com\)/)
    expect(t).toMatch(/domain:evil\.com/)
    expect(t).not.toMatch(/cmd:ls/)
    const j = JSON.parse(runPassExplain('smon-mgr-w', 'https://docs.a.com/guide', { json: true, fetch: true }, xdeps()).out[0])
    expect(j.request).toBe('fetch')
    expect(j.entries.every((e: any) => 'url' in e.match || 'domain' in e.match)).toBe(true)
    const c = JSON.parse(runPassExplain('smon-mgr-w', 'ls -la', { json: true }, xdeps()).out[0])
    expect(c.request).toBe('bash')
    expect(c.entries.map((e: any) => e.match)).toEqual([{ cmd: 'ls' }])
  })

  it('--fetch with a non-http URL → exit 1 (such a fetch always goes to a human)', () => {
    expect(runPassExplain('smon-mgr-w', 'ftp://a.com', { fetch: true }, xdeps()).code).toBe(1)
    expect(isFetchText('https://a.com')).toBe(true)
    expect(isFetchText('curl https://a.com')).toBe(false)
    expect(isFetchText('ls', true)).toBe(true)
  })
})

describe('describeTarget is forwarded through every wrapper', () => {
  const inner = {
    describeTarget: (s: string, screen: string) => `${s}:${screen}:https://x.com/full/target`,
    handlePermission: async () => ({ action: 'approved', reason: 'r', consecutiveApproves: 1 }),
  } as any
  const audit = { record: () => {} } as any
  const ctx = { manager: 'm', resolveCliType: () => undefined, resolveRequest: () => ({ type: 'bash' }) } as any

  it('audited / approve-only / manager guard / nested', () => {
    const want = 'w:S:https://x.com/full/target'
    expect(createAuditedHandler(inner, audit, ctx).describeTarget!('w', 'S')).toBe(want)
    expect(createApproveOnlyHandler(inner).describeTarget!('w', 'S')).toBe(want)
    expect(createManagerGuardHandler(inner, { resolveRequest: () => ({ type: 'bash' }) }).describeTarget!('w', 'S')).toBe(want)
    const nested = createAuditedHandler(createApproveOnlyHandler(createManagerGuardHandler(inner, { resolveRequest: () => ({ type: 'bash' }) })), audit, ctx)
    expect(nested.describeTarget!('w', 'S')).toBe(want)
  })

  it('inner without describeTarget (older smon-approval), throwing or blank → null (monitor falls back)', () => {
    expect(forwardDescribeTarget({ handlePermission: inner.handlePermission } as any)('w', 'S')).toBeNull()
    expect(forwardDescribeTarget({ ...inner, describeTarget: () => { throw new Error('x') } })('w', 'S')).toBeNull()
    expect(forwardDescribeTarget({ ...inner, describeTarget: () => '  ' })('w', 'S')).toBeNull()
  })

  it('the real Approver exposes describeTarget (smon-approval >= 0.6.10)', async () => {
    const { Approver } = await import('@ist/smon-approval')
    expect(typeof (Approver.prototype as any).describeTarget).toBe('function')
  })
})

