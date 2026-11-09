/**
 * passbook → approval gate wiring (owner request 2026-10-09: trivial approvals
 * that reach the owner are auto-approved by passbook entries). The REAL
 * smon-approval gate (evaluateTierD) with the per-session view the watch and the
 * gatekeeper inject (PassbookProvider) — via `smon pass explain`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { createHash } from 'crypto'
import { join } from 'path'
import { tmpdir } from 'os'
import { evaluateTierD } from '@ist/smon-approval'
import { PassbookProvider } from '../passbook/provider.js'
import { isProtectedEntry } from '../passbook/protect.js'
import { explainVerdict, runPassWrite, verdictEffect, type ExplainDeps } from '../cli/pass.js'
import type { SessionIdentity } from '../passbook/model.js'

let home: string
const IDS: Record<string, SessionIdentity> = {
  'smon-mgr': { name: 'smon-mgr', profile: 'tda-manager' },
  'smon-mgr-a-cli': { name: 'smon-mgr-a-cli', profile: 'tda-worker', manager: 'smon-mgr' },
  'other-w': { name: 'other-w', profile: 'tda-worker', manager: 'other-mgr' },
}
const identityOf = (n: string) => IDS[n] ?? { name: n }
const owner = () => ({ home, caller: { inTmux: false }, identityOf })
const deps = (): ExplainDeps => ({ home, identityOf, sessionPaths: () => undefined })
const verdict = (session: string, cmd: string) => explainVerdict(session, cmd, deps()).verdict
/** Engine verdict with NO passbook at all (the pre-wiring behaviour). */
const bare = (session: string, cmd: string) =>
  verdictEffect(evaluateTierD(session, { type: 'bash', action: 'Bash', target: cmd, fullMatch: cmd, isQuestion: false } as any, { home }))

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'smon-pbw-')); mkdirSync(join(home, '.ist', 'smon'), { recursive: true }) })
afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('regression: session-scoped pass', () => {
  it("session:smon-mgr pass cmd:'npm view' → only smon-mgr passes; other sessions unchanged", () => {
    const before = { mgr: bare('smon-mgr', 'npm view @ist/smon-cli versions'), w: bare('smon-mgr-a-cli', 'npm view @ist/smon-cli versions') }
    expect(before.mgr).not.toBe('pass')
    expect(runPassWrite('pass', 'cmd:npm view', { scope: 'session:smon-mgr' }, owner()).code).toBe(0)
    const m = verdict('smon-mgr', 'npm view @ist/smon-cli versions')
    expect(m).toMatchObject({ effect: 'pass', scope: 'session:smon-mgr', match: 'cmd:npm view', outcome: 'MATCH' })
    expect(m.entry).toMatch(/^p_[0-9a-f]{8}$/)
    expect(verdict('smon-mgr-a-cli', 'npm view @ist/smon-cli versions').effect).toBe(before.w)
    expect(verdict('other-w', 'npm view @ist/smon-cli versions').effect).toBe(bare('other-w', 'npm view @ist/smon-cli versions'))
    // the program words must match: `npm publish` is not `npm view`
    expect(verdict('smon-mgr', 'npm publish').effect).not.toBe('pass')
  })

  it('crew:smon-mgr pass reaches the workers, not the manager itself', () => {
    runPassWrite('pass', 'cmd:npm view', { scope: 'crew:smon-mgr' }, owner())
    expect(verdict('smon-mgr-a-cli', 'npm view x').effect).toBe('pass')
    expect(verdict('smon-mgr', 'npm view x').effect).toBe(bare('smon-mgr', 'npm view x'))
  })
})

describe('regression: block beats pass', () => {
  it('a fleet block wins over a narrower session pass (and a hold too)', () => {
    runPassWrite('pass', 'cmd:npm view', { scope: 'session:smon-mgr' }, owner())
    runPassWrite('block', 'cmd:npm view', { scope: 'fleet' }, owner())
    expect(verdict('smon-mgr', 'npm view x')).toMatchObject({ effect: 'block', scope: 'fleet', outcome: 'DENY' })
    const h = mkdtempSync(join(tmpdir(), 'smon-pbw2-'))
    try {
      mkdirSync(join(h, '.ist', 'smon'), { recursive: true })
      runPassWrite('pass', 'cmd:npm view', { scope: 'session:smon-mgr' }, { home: h, caller: { inTmux: false }, identityOf })
      runPassWrite('hold', 'cmd:npm view', { scope: 'fleet' }, { home: h, caller: { inTmux: false }, identityOf })
      expect(explainVerdict('smon-mgr', 'npm view x', { home: h, identityOf, sessionPaths: () => undefined }).verdict.effect).toBe('hold')
    } finally {
      rmSync(h, { recursive: true, force: true })
    }
  })
})

describe('regression: no passbook → behaviour unchanged', () => {
  it.each([
    ['smon-mgr', 'npm view x'], ['smon-mgr-a-cli', 'ls -la'], ['other-w', 'rm -rf /etc'], ['other-w', 'git status'], ['smon-mgr', 'make build'],
  ])('%s: %s', (s, cmd) => {
    expect(verdict(s, cmd).effect).toBe(bare(s, cmd))
    expect(verdict(s, cmd).entry).toBeNull()
  })
})

describe('script: entries pinned by sha256 (manager check scripts)', () => {
  let script: string
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')
  const BODY = '#!/bin/sh\nisesh list\n'
  beforeEach(() => {
    script = join(home, 'bin', 'check-crew.sh')
    mkdirSync(join(home, 'bin'), { recursive: true })
    writeFileSync(script, BODY)
    chmodSync(script, 0o755)
  })

  it('pinned hash → the script passes (direct and via sh/bash) for its scope only', () => {
    expect(bare('smon-mgr', `${script} smon-mgr`)).not.toBe('pass')
    runPassWrite('pass', `script:${script}#${sha(BODY)}`, { scope: 'session:smon-mgr' }, owner())
    expect(verdict('smon-mgr', `${script} smon-mgr`)).toMatchObject({ effect: 'pass', match: `script:${script}#${sha(BODY)}` })
    expect(verdict('smon-mgr', `bash ${script}`).effect).toBe('pass')
    expect(verdict('smon-mgr-a-cli', `${script}`).effect).not.toBe('pass')
  })

  it('the script changed → hash mismatch → no pass', () => {
    runPassWrite('pass', `script:${script}#${sha(BODY)}`, { scope: 'session:smon-mgr' }, owner())
    writeFileSync(script, BODY + 'rm -rf ~\n')
    expect(verdict('smon-mgr', `${script} smon-mgr`).effect).not.toBe('pass')
  })
})

describe('PassbookProvider', () => {
  it('hot-reloads on mtime change, checked at most every checkMs', () => {
    let t = 0
    const p = new PassbookProvider({ home, identityOf, now: () => t, checkMs: 2000 })
    const own = () => p.entries().filter((e) => !isProtectedEntry(e)) // built-in protection holds are always there
    expect(own()).toEqual([])
    runPassWrite('pass', 'cmd:jq', { scope: 'fleet' }, owner())
    t = 1000
    expect(own()).toEqual([]) // not re-checked yet
    t = 2500
    expect(own().map((e) => (e.match as any).cmd)).toEqual(['jq'])
    expect(p.forSession('other-w').passbook.judge({ text: 'jq .a f.json' })?.effect).toBe('pass')
    expect(p.reloads).toBe(2)
    t = 6000
    p.entries()
    expect(p.reloads).toBe(2) // unchanged files are not re-read
  })

  it('allow-patterns.json is merged as fleet pass (case-insensitive, like before)', () => {
    writeFileSync(join(home, '.ist', 'smon', 'allow-patterns.json'), JSON.stringify({ patterns: ['^jq '] }))
    expect(verdict('other-w', 'JQ .a f.json').effect).toBe('pass')
    expect(verdict('other-w', 'jq .a f.json').entry).not.toBeNull()
  })

  it('unreadable passbook → no entries from it (fail-closed), legacy patterns still apply, warning shown', () => {
    runPassWrite('pass', 'cmd:npm view', { scope: 'fleet' }, owner())
    writeFileSync(join(home, '.ist', 'smon', 'passbook.json'), '{ broken')
    utimesSync(join(home, '.ist', 'smon', 'passbook.json'), new Date(), new Date(Date.now() + 5000))
    writeFileSync(join(home, '.ist', 'smon', 'allow-patterns.json'), JSON.stringify({ patterns: ['^jq '] }))
    const r = explainVerdict('other-w', 'npm view x', deps())
    expect(r.verdict.effect).not.toBe('pass')
    expect(r.warning).toMatch(/passbook not applied \(fail-closed\)/)
    expect(verdict('other-w', 'jq x').effect).toBe('pass')
  })
})
