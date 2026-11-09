import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  parseSelector, formatSelector, selectorApplies, specificity, applicableRules, validateMatch, matchEquals,
  type Selector,
} from '../rules/selector.js'
import { resolveSessionContext, createSessionContextResolver, listSessionsWithManager } from '../rules/sessionContext.js'
import { checkSelectorWrite, defaultSelector, globHitsWorkers, writerFromCaller } from '../rules/writePermission.js'

const sel = (s: string): Selector => {
  const p = parseSelector(s)
  if (!p.ok) throw new Error(p.error)
  return p.value
}

describe('parseSelector / formatSelector', () => {
  it.each(['all', 'profile=tda-manager', 'session=smon-mgr', 'session=qa-*', 'workers-of=smon-mgr'])('round-trips %s', (s) => {
    expect(formatSelector(sel(s))).toBe(s)
  })
  it('session=* normalises to all', () => {
    expect(sel('session=*')).toEqual({ kind: 'all' })
  })
  it('strips the ist-- prefix', () => {
    expect(formatSelector(sel('session=ist--w1'))).toBe('session=w1')
    expect(formatSelector(sel('workers-of=ist--m'))).toBe('workers-of=m')
  })
  it.each(['', 'everyone', 'profile=', 'session=a b', 'workers-of=m*', 'profile=a/b', 'host=x', 'session=a?'])('rejects %j', (s) => {
    expect(parseSelector(s).ok).toBe(false)
  })
})

describe('selectorApplies (§1.2)', () => {
  const worker = { name: 'smon-mgr-bashhdr', manager: 'smon-mgr', profile: 'tda-worker' }
  const mgr = { name: 'smon-mgr', profile: 'tda-manager' }
  const bare = { name: 'x' }

  it('session exact matches only that name', () => {
    expect(selectorApplies(sel('session=smon-mgr'), mgr)).toBe(true)
    expect(selectorApplies(sel('session=smon-mgr'), worker)).toBe(false)
  })
  it('session glob trap: smon-mgr* also hits the worker', () => {
    expect(selectorApplies(sel('session=smon-mgr*'), worker)).toBe(true)
    expect(selectorApplies(sel('session=smon-mgr*'), mgr)).toBe(true)
  })
  it('glob metacharacters other than * are literal', () => {
    expect(selectorApplies(sel('session=a.b'), { name: 'axb' })).toBe(false)
  })
  it('workers-of matches by manager key only; never the manager itself', () => {
    expect(selectorApplies(sel('workers-of=smon-mgr'), worker)).toBe(true)
    expect(selectorApplies(sel('workers-of=smon-mgr'), mgr)).toBe(false)
    expect(selectorApplies(sel('workers-of=smon-mgr'), bare)).toBe(false)
  })
  it('profile is exact (no prefix/inheritance)', () => {
    expect(selectorApplies(sel('profile=tda-manager'), mgr)).toBe(true)
    expect(selectorApplies(sel('profile=tda'), mgr)).toBe(false)
    expect(selectorApplies(sel('profile=tda-worker'), bare)).toBe(false)
  })
  it('uses the smon-core normalizer: logsession-/=ist--…: tmux targets map to the same session', () => {
    for (const n of ['x', 'ist--x', 'logsession-x', '=ist--x:', '=ist--x:0.1', '  ist--x  ']) {
      expect(selectorApplies(sel('session=x'), { name: n }), n).toBe(true)
    }
    expect(formatSelector(sel('workers-of=logsession-m'))).toBe('workers-of=m')
  })

  it('all applies everywhere; ist-- prefixed ctx name is normalised', () => {
    expect(selectorApplies(sel('all'), bare)).toBe(true)
    expect(selectorApplies(sel('session=x'), { name: 'ist--x' })).toBe(true)
  })
  it('specificity order and applicableRules sorting', () => {
    expect(['session=a', 'session=a*', 'workers-of=m', 'profile=p', 'all'].map((s) => specificity(sel(s)))).toEqual([1, 2, 3, 4, 5])
    const rules = ['all', 'profile=tda-worker', 'workers-of=smon-mgr', 'session=smon-mgr*', 'session=smon-mgr-bashhdr', 'session=other']
      .map((s) => ({ selector: sel(s) }))
    expect(applicableRules(rules, worker).map((r) => formatSelector(r.selector))).toEqual([
      'session=smon-mgr-bashhdr', 'session=smon-mgr*', 'workers-of=smon-mgr', 'profile=tda-worker', 'all',
    ])
  })
})

describe('validateMatch', () => {
  it('accepts regex/glob/known matcher, rejects bad regex and unknown matcher', () => {
    expect(validateMatch({ regex: '^git\\b' }).ok).toBe(true)
    expect(validateMatch({ glob: 'speek *' }).ok).toBe(true)
    expect(validateMatch({ matcher: 'own-worker-approve' }).ok).toBe(true)
    expect(validateMatch({ regex: '(' }).ok).toBe(false)
    expect(validateMatch({ matcher: 'anything' }).ok).toBe(false)
    expect(validateMatch('x').ok).toBe(false)
  })
  it('matchEquals distinguishes kinds', () => {
    expect(matchEquals({ regex: 'a' }, { regex: 'a' })).toBe(true)
    expect(matchEquals({ regex: 'a' }, { glob: 'a' })).toBe(false)
  })
})

describe('session context (§2)', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'smon-ctx-'))
    mkdirSync(join(home, '.ist', 'state', 'sessions'), { recursive: true })
    mkdirSync(join(home, '.ist', 'sessions'), { recursive: true })
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))
  const state = (n: string, body: string) => writeFileSync(join(home, '.ist', 'state', 'sessions', `${n}.json`), body)
  const meta = (n: string, body: string) => writeFileSync(join(home, '.ist', 'sessions', `${n}.json`), body)

  it('reads manager and profile', () => {
    state('w1', JSON.stringify({ manager: 'm1' }))
    meta('w1', JSON.stringify({ profile: 'tda-worker' }))
    expect(resolveSessionContext('ist--w1', home)).toEqual({ name: 'w1', manager: 'm1', profile: 'tda-worker' })
  })
  it('corrupt / empty / missing values are absent (fail-closed)', () => {
    state('w2', '{ corrupt')
    meta('w2', JSON.stringify({ profile: '  ' }))
    state('w3', JSON.stringify({ manager: 42 }))
    expect(resolveSessionContext('w2', home)).toEqual({ name: 'w2' })
    expect(resolveSessionContext('w3', home)).toEqual({ name: 'w3' })
    expect(resolveSessionContext('nobody', home)).toEqual({ name: 'nobody' })
  })
  it('unsafe names never touch the filesystem', () => {
    expect(resolveSessionContext('../etc', home)).toEqual({ name: '../etc' })
  })
  it('cached resolver refreshes after ttl (manager reassignment)', () => {
    let t = 0
    const r = createSessionContextResolver({ home, ttlMs: 100, now: () => t })
    state('w1', JSON.stringify({ manager: 'm1' }))
    expect(r('w1').manager).toBe('m1')
    state('w1', JSON.stringify({ manager: 'm2' }))
    t = 50
    expect(r('w1').manager).toBe('m1')
    t = 150
    expect(r('w1').manager).toBe('m2')
  })
  it('lists sessions that have a manager key', () => {
    state('w1', JSON.stringify({ manager: 'm1' }))
    state('m1', JSON.stringify({}))
    expect(listSessionsWithManager(home).map((c) => c.name)).toEqual(['w1'])
  })
})

describe('write permission table (§2)', () => {
  const M = { kind: 'manager' as const, name: 'smon-mgr' }
  const owner = { kind: 'owner' as const }

  it('manager: own workers-of and own exact session only', () => {
    expect(checkSelectorWrite(M, sel('workers-of=smon-mgr')).ok).toBe(true)
    expect(checkSelectorWrite(M, sel('session=smon-mgr')).ok).toBe(true)
    for (const s of ['workers-of=other', 'session=other', 'session=smon-mgr*', 'profile=tda-manager', 'all']) {
      expect(checkSelectorWrite(M, sel(s)).ok, s).toBe(false)
    }
  })
  it('owner: everything', () => {
    for (const s of ['workers-of=other', 'session=q*', 'profile=tda-manager', 'all']) expect(checkSelectorWrite(owner, sel(s)).ok).toBe(true)
  })
  it('default selector: manager → workers-of=self, owner → none (--for required)', () => {
    expect(defaultSelector(M)).toEqual({ kind: 'workers-of', manager: 'smon-mgr' })
    expect(defaultSelector(owner)).toBeNull()
  })
  it('glob hitting workers is reported', () => {
    const workers = [{ name: 'smon-mgr-a', manager: 'smon-mgr' }]
    expect(globHitsWorkers(sel('session=smon-mgr*'), workers)).toEqual(['smon-mgr-a'])
    expect(globHitsWorkers(sel('session=smon-mgr'), workers)).toEqual([])
  })
  it('writerFromCaller: manager profile → manager, owner terminal → owner, worker → null', () => {
    expect(writerFromCaller({ sessionName: 'smon-mgr', source: 'env', registered: true, profile: 'tda-manager' }).writer).toEqual(M)
    expect(writerFromCaller({ inTmux: false }).writer).toEqual(owner)
    expect(writerFromCaller({ sessionName: 'w', source: 'env', registered: true, profile: 'tda-worker' }).writer).toBeNull()
  })
})
