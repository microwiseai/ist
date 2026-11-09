import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { detectPermissionRequest, type PermissionRequest } from '@ist/sbot'
import { evaluateTierD } from '../deterministicGate.js'
import { validateEntry, type PassEntry } from '../passbook.js'
import { Approver } from '../approver.js'

vi.mock('../actions.js', () => ({
  approveSession: vi.fn(() => true),
  rejectSession: vi.fn(() => true),
}))
import { approveSession } from '../actions.js'

// sbot 2.6.5 parses the WebFetch dialog as { type: 'fetch', target: URL }.
// Owner 2026-10-10: passbook url/domain entries decide (pass/hold/block);
// no matching entry → human (never auto-approved, never the bot).

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fetch-1010', 'edu-mgr-r-mcp-20261010-085847-038.txt')
const fixtureScreen = (): string => {
  const lines = readFileSync(FIX, 'utf-8').split('\n')
  return lines.slice(lines.findIndex((l) => /^─+ screen: /.test(l)) + 1).join('\n')
}

const fetchReq = (url: string): PermissionRequest =>
  ({ type: 'fetch', action: 'fetch', target: url, fullMatch: 'dialog:Fetch', isQuestion: true }) as unknown as PermissionRequest

const entry = (id: string, effect: PassEntry['effect'], match: PassEntry['match'], scope: PassEntry['scope'] = { kind: 'fleet' }): PassEntry =>
  ({ id, effect, match, scope, by: 'owner', at: '2026-10-10T00:00:00Z' })

describe('fetch — sbot 2.6.5 parse of the real dialog', () => {
  it('is type fetch with the URL as target', () => {
    const r = detectPermissionRequest(fixtureScreen())
    expect(r).toMatchObject({ type: 'fetch', target: 'https://openai.com/index/chatgpt-plugins/' })
  })
})

describe('fetch — Tier D', () => {
  const URL = 'https://openai.com/index/chatgpt-plugins/'

  it('no passbook rule → human-only NO_MATCH (not the bot, not MATCH)', () => {
    const v = evaluateTierD('w', fetchReq(URL), { unparseableRouting: 'policy' })
    expect(v).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true, reason: 'tierD:no-match:fetch:no-passbook-rule' })
  })

  it('legacy regex allow-rules and bash passbook entries never pass a URL', () => {
    const v = evaluateTierD('w', fetchReq(URL), {
      autoApproveRules: { match: () => '.*' } as never,
      passbook: [entry('re-all', 'pass', { re: '.*' }), entry('re-all-whole', 'pass', { re: '.*' }), entry('cmd-https', 'pass', { cmd: 'https:' })],
    })
    expect(v).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true })
  })

  it('domain pass → MATCH; subdomain wildcard excludes the apex and look-alikes', () => {
    const pb = [entry('oa', 'pass', { domain: 'openai.com' }), entry('gh', 'pass', { domain: '*.github.io' })]
    expect(evaluateTierD('w', fetchReq(URL), { passbook: pb })).toMatchObject({ outcome: 'MATCH', reason: 'tierD:passbook:oa' })
    expect(evaluateTierD('w', fetchReq('https://OpenAI.com/x'), { passbook: pb }).outcome).toBe('MATCH')
    expect(evaluateTierD('w', fetchReq('https://platform.openai.com/x'), { passbook: pb }).outcome).toBe('NO_MATCH')
    expect(evaluateTierD('w', fetchReq('https://openai.com.evil.net/x'), { passbook: pb }).outcome).toBe('NO_MATCH')
    expect(evaluateTierD('w', fetchReq('https://me.github.io/p'), { passbook: pb }).outcome).toBe('MATCH')
    expect(evaluateTierD('w', fetchReq('https://github.io/p'), { passbook: pb }).outcome).toBe('NO_MATCH')
    expect(evaluateTierD('w', fetchReq('https://evilgithub.io/p'), { passbook: pb }).outcome).toBe('NO_MATCH')
  })

  it('url pass is a prefix on a path boundary', () => {
    const pb = [entry('docs', 'pass', { url: 'https://example.com/docs' })]
    const out = (u: string): string => evaluateTierD('w', fetchReq(u), { passbook: pb }).outcome
    expect(out('https://example.com/docs')).toBe('MATCH')
    expect(out('https://example.com/docs/a/b')).toBe('MATCH')
    expect(out('https://example.com/docs?q=1')).toBe('MATCH')
    expect(out('https://example.com/docs-private')).toBe('NO_MATCH')
    expect(out('https://example.com.evil/docs')).toBe('NO_MATCH')
    expect(out('http://example.com/docs')).toBe('NO_MATCH')
  })

  it('hold → human; block → DENY; block beats a narrower pass', () => {
    expect(evaluateTierD('w', fetchReq(URL), { passbook: [entry('h', 'hold', { domain: 'openai.com' })] }))
      .toMatchObject({ outcome: 'NO_MATCH', humanOnly: true, reason: 'tierD:no-match:passbook-hold:h' })
    expect(evaluateTierD('w', fetchReq(URL), {
      passbook: [entry('b', 'block', { domain: 'openai.com' }), entry('p', 'pass', { url: URL }, { kind: 'session', glob: 'w' })],
    })).toMatchObject({ outcome: 'DENY', reason: 'tierD:deny:passbook:b' })
  })

  it('non-http(s), credential-bearing or missing URL → human', () => {
    const pb = [entry('oa', 'pass', { domain: 'openai.com' })]
    for (const u of ['file:///etc/passwd', 'https://user:pw@openai.com/', '', 'not a url']) {
      expect(evaluateTierD('w', fetchReq(u), { passbook: pb }), u).toMatchObject({ outcome: 'NO_MATCH', humanOnly: true })
    }
  })

  it('a one-use pass cannot approve a fetch', () => {
    const v = evaluateTierD('w', fetchReq(URL), { oncePass: () => true } as never)
    expect(v.outcome).toBe('NO_MATCH')
  })

  it('url/domain entries never match a bash command', () => {
    const v = evaluateTierD('w', { type: 'bash', action: 'execute', target: 'curl https://openai.com/', fullMatch: '', isQuestion: true },
      { passbook: [entry('oa', 'pass', { domain: 'openai.com' }), entry('u', 'pass', { url: 'https://openai.com/' })] })
    expect(v.outcome).not.toBe('MATCH')
  })
})

describe('passbook url/domain validation', () => {
  const base = { id: 'x', effect: 'pass', scope: { kind: 'fleet' }, by: 'owner', at: 't' }
  it('accepts http(s) urls and host names / *.host', () => {
    expect(validateEntry({ ...base, match: { url: 'https://a.com/docs' } })).toBeNull()
    expect(validateEntry({ ...base, match: { domain: 'a.com' } })).toBeNull()
    expect(validateEntry({ ...base, match: { domain: '*.a.com' } })).toBeNull()
  })
  it('rejects bad ones', () => {
    expect(validateEntry({ ...base, match: { url: 'ftp://a.com' } })).toMatch(/http/)
    expect(validateEntry({ ...base, match: { domain: 'a' } })).toMatch(/host/)
    expect(validateEntry({ ...base, match: { domain: '*' } })).toMatch(/host/)
    expect(validateEntry({ ...base, match: { domain: 'a.com/x' } })).toMatch(/host/)
  })
})

describe('fetch — Approver end to end (real fixture)', () => {
  it('no rule → escalated to a human, bot not consulted, no key sent', async () => {
    const decide = vi.fn(async () => ({ decision: 'approve' as const, reason: 'ok' }))
    const a = new Approver({ botStrategy: { name: 'bot', decide }, notifier: { notify: vi.fn(), log: vi.fn() } })
    const r = await a.handlePermission('w', fixtureScreen(), { consecutiveApproves: 0 })
    expect(r.action).toBe('escalated')
    expect(decide).not.toHaveBeenCalled()
    expect(approveSession).not.toHaveBeenCalled()
  })
})
