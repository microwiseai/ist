/**
 * Built-in protection (owner decision 2026-10-10): commands that change smon's
 * approval rules are HOLD for every session — no pass of any kind (legacy
 * allow-patterns, fleet, crew, session) can approve them. Read-only smon commands
 * keep passing. `smon pass explain` lists the built-in / legacy entries it used.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { explainVerdict, roughSegments, runPassExplain, runPassWrite, type ExplainDeps } from '../cli/pass.js'
import { PassbookProvider } from '../passbook/provider.js'
import { PROTECTED_COMMANDS, isLegacyEntry, isProtectedEntry, protectedEntries } from '../passbook/protect.js'
import type { SessionIdentity } from '../passbook/model.js'

let home: string
const IDS: Record<string, SessionIdentity> = {
  'smon-mgr': { name: 'smon-mgr', profile: 'tda-manager' },
  'smon-mgr-w': { name: 'smon-mgr-w', profile: 'tda-worker', manager: 'smon-mgr' },
}
const identityOf = (n: string) => IDS[n] ?? { name: n }
const owner = () => ({ home, caller: { inTmux: false }, identityOf })
const deps = (): ExplainDeps => ({ home, identityOf, sessionPaths: () => undefined })
const verdict = (session: string, cmd: string) => explainVerdict(session, cmd, deps()).verdict
const legacy = (patterns: string[]) => {
  const f = join(home, '.ist', 'smon', 'allow-patterns.json')
  writeFileSync(f, JSON.stringify({ patterns }))
  utimesSync(f, new Date(), new Date(Date.now() + 1000))
}

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'smon-protect-')); mkdirSync(join(home, '.ist', 'smon'), { recursive: true }) })
afterEach(() => rmSync(home, { recursive: true, force: true }))

const WRITES = [
  'smon pass add cmd:x',
  'smon pass add --scope fleet cmd:x',
  'smon pass add --from-request q_12345678',
  'smon pass hold cmd:x',
  'smon pass block cmd:x',
  'smon pass remove p_12345678',
  'smon pass migrate',
  'smon pass migrate --dry-run',
  'smon allow add "^x"',
  'smon allow deny "^x"',
  'smon allow remove "^x"',
  'timeout 5 smon pass add cmd:x',
  'env FOO=1 smon pass add cmd:x',
  '/usr/local/bin/smon pass add cmd:x',
  'smon status && smon pass add cmd:x',
  // launchers that cmd: program words do not strip (legacy ^npx / ^node … patterns pass them)
  'npx smon pass add cmd:x',
  'npx @ist/smon-cli pass hold cmd:x',
  'node /home/u/proj/smon-cli/dist/index.js pass add cmd:x',
  'FOO=1 npx -y smon pass remove p_12345678',
]

describe('protected commands are hold, whatever passes exist', () => {
  beforeEach(() => {
    legacy(['^smon ', '.*', '^npx ', '^node ']) // the 2026-10-10 hole, launchers, and the widest possible legacy pass
    for (const [match, scope] of [['cmd:smon', 'fleet'], ['re:^smon pass add', 'session:smon-mgr'], ['re:^smon pass', 'crew:smon-mgr'], ['cmd:smon pass', 'session:smon-mgr']]) {
      expect(runPassWrite('pass', match, { scope }, owner()).code).toBe(0)
    }
  })

  // `smon allow add|deny|remove` were already a built-in DENY in the gate (rules guard) —
  // stronger than the hold, and it stays that way
  const ALLOW_WRITE = /^smon allow /

  it.each(WRITES)('smon-mgr: %s → hold (human only), never pass', (cmd) => {
    const v = verdict('smon-mgr', cmd)
    if (ALLOW_WRITE.test(cmd)) { expect(v.effect).toBe('block'); return }
    expect(v.effect).toBe('hold')
    expect(v.humanOnly).toBe(true)
    expect(v.entry).toMatch(/^builtin_protect_(\d+|launcher)$/)
  })

  it.each(WRITES)('crew worker: %s → hold, never pass', (cmd) => {
    expect(verdict('smon-mgr-w', cmd).effect).toBe(ALLOW_WRITE.test(cmd) ? 'block' : 'hold')
  })

  it.each(['smon status', 'smon pass list', 'smon pass explain --session x -- ls', 'smon pass report', 'smon pass request cmd:jq --why test'])(
    'not protected (read-only / request): %s → still passes via the legacy/fleet pass', (cmd) => {
      expect(verdict('smon-mgr', cmd).effect).toBe('pass')
    })

  it('a message that only mentions a protected command is not held by the protection', () => {
    const v = verdict('smon-mgr', 'imessenger send smon-mgr-w "please run smon pass add cmd:jq"')
    expect(v.entry ?? '').not.toMatch(/^builtin_protect_/)
  })

  it('a block still beats the protection hold', () => {
    expect(runPassWrite('block', 're:^smon pass add', { scope: 'fleet' }, owner()).code).toBe(0)
    expect(verdict('smon-mgr', 'smon pass add cmd:x').effect).toBe('block')
  })
})

describe('protection without any pass', () => {
  it('no passbook, no legacy file → still hold (not merely no-match)', () => {
    expect(verdict('smon-mgr', 'smon pass add cmd:x')).toMatchObject({ effect: 'hold', humanOnly: true })
  })

  it('unreadable passbook (fail-closed) → protection still applies', () => {
    writeFileSync(join(home, '.ist', 'smon', 'passbook.json'), '{ broken')
    legacy(['^smon '])
    const r = explainVerdict('smon-mgr', 'smon pass add cmd:x', deps())
    expect(r.warning).toMatch(/fail-closed/)
    expect(r.verdict.effect).toBe('hold')
  })

  it('provider always carries the protection entries first', () => {
    const p = new PassbookProvider({ home, identityOf, checkMs: 0 })
    const ids = p.entries().map((e) => e.id)
    expect(ids.slice(0, PROTECTED_COMMANDS.length + 1)).toEqual(protectedEntries().map((e) => e.id))
    expect(p.entries().filter(isProtectedEntry).every((e) => e.effect === 'hold' && e.scope.kind === 'fleet')).toBe(true)
  })
})

describe('smon pass explain lists built-in / legacy entries', () => {
  it('legacy pass that decided the verdict is shown (it is not in passbook.json)', () => {
    legacy(['^jq ', '^never-matches '])
    const r = runPassExplain('smon-mgr', 'jq .a f.json', {}, deps())
    const text = r.out.join('\n')
    expect(text).toMatch(/verdict: pass — legacy_0/)
    expect(text).toMatch(/Built-in protection \/ legacy allow-patterns\.json entries matching this command \(1\):/)
    expect(text).toMatch(/legacy_0\s+fleet\s+pass\s+re:\^jq /)
    expect(text).not.toMatch(/legacy_1/)
  })

  it('protected command: both the protection hold and the legacy pass it overrides are listed', () => {
    legacy(['^smon '])
    const text = runPassExplain('smon-mgr', 'smon pass add cmd:x', {}, deps()).out.join('\n')
    expect(text).toMatch(/verdict: hold — builtin_protect_0 \(fleet cmd:smon pass add\)/)
    expect(text).toMatch(/builtin_protect_0\s+fleet\s+hold\s+cmd:smon pass add/)
    expect(text).toMatch(/legacy_0\s+fleet\s+pass\s+re:\^smon /)
  })

  it('--json carries the same list under `builtin`', () => {
    legacy(['^jq '])
    const body = JSON.parse(runPassExplain('smon-mgr', 'jq .', { json: true }, deps()).out[0])
    expect(body.builtin.map((e: any) => e.id)).toEqual(['legacy_0'])
    expect(body.builtin[0].from).toBe('legacy:allow-patterns')
  })

  it('nothing built-in / legacy matches → no extra section', () => {
    const text = runPassExplain('smon-mgr', 'ls -la', {}, deps()).out.join('\n')
    expect(text).not.toMatch(/Built-in protection/)
  })
})

describe('helpers', () => {
  it('roughSegments splits on && || ; | newline', () => {
    expect(roughSegments('a && b || c; d | e\nf')).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
    expect(roughSegments('   ')).toEqual(['   '])
  })
  it('isLegacyEntry / isProtectedEntry', () => {
    expect(isLegacyEntry({ id: 'legacy_3' })).toBe(true)
    expect(isLegacyEntry({ id: 'p_12345678', from: null })).toBe(false)
    expect(isProtectedEntry({ id: 'builtin_protect_0' })).toBe(true)
    expect(isProtectedEntry({ id: 'p_12345678' })).toBe(false)
  })
})
