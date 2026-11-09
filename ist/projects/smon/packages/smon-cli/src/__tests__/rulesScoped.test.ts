/**
 * rules list (selector/source rows, --session, --selector) and rules explain.
 * Home is redirected to a temp dir.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'

const { TEST_HOME } = vi.hoisted(() => {
  const os = require('node:os')
  const path = require('node:path')
  return { TEST_HOME: path.join(os.tmpdir(), `smon-rules-scoped-${process.pid}`) }
})
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  return { ...actual, homedir: () => TEST_HOME }
})

import { join } from 'path'
import { mkdirSync, writeFileSync, rmSync } from 'fs'
import { Command } from 'commander'
import { collectRules, explainCommand, registerRulesCommand } from '../cli/rules.js'

const SMON = join(TEST_HOME, '.ist', 'smon')
const STATE = join(TEST_HOME, '.ist', 'state', 'sessions')
const META = join(TEST_HOME, '.ist', 'sessions')

function rule(id: string, selector: unknown, effect: string, regex: string, extra: Record<string, unknown> = {}) {
  return { id, selector, effect, match: { regex }, source: { type: 'smon' }, ...extra }
}

beforeEach(() => {
  rmSync(TEST_HOME, { recursive: true, force: true })
  for (const d of [SMON, STATE, META]) mkdirSync(d, { recursive: true })
  writeFileSync(join(STATE, 'w1.json'), JSON.stringify({ manager: 'smon-mgr' }))
  writeFileSync(join(META, 'w1.json'), JSON.stringify({ profile: 'tda-worker' }))
  writeFileSync(join(META, 'smon-mgr.json'), JSON.stringify({ profile: 'tda-manager' }))
  writeFileSync(join(SMON, 'allow-patterns.json'), JSON.stringify({
    schemaVersion: 2,
    rules: [
      rule('r_all', { kind: 'all' }, 'allow', '^git -C \\S+ log\\b', { createdBy: 'owner', createdAt: '2026-10-02T00:00:00Z' }),
      rule('r_wk', { kind: 'workers-of', manager: 'smon-mgr' }, 'allow', '^npx vitest run\\b'),
      rule('r_wkd', { kind: 'workers-of', manager: 'smon-mgr' }, 'deny', '^cat\\s'),
      rule('r_me', { kind: 'session', name: 'smon-mgr' }, 'allow', '^isesh state get\\b'),
      { id: 'r_bad', selector: { kind: 'all' }, effect: 'allow', match: { regex: '(' } },
    ],
    patterns: ['^git -C \\S+ log\\b'],
  }))
})
afterAll(() => rmSync(TEST_HOME, { recursive: true, force: true }))

describe('rules list', () => {
  it('rows: stored rules most specific first, then forbid/safe builtins under all', () => {
    const snap = collectRules()
    const stored = snap.rules.filter((r) => r.id !== '-')
    expect(stored.map((r) => r.id)).toEqual(['r_me', 'r_wkd', 'r_wk', 'r_all'])
    expect(stored.find((r) => r.id === 'r_all')).toMatchObject({ enforced: true, source: 'smon (owner, 10-02)' })
    expect(stored.find((r) => r.id === 'r_wk')!.enforced).toBe(false)
    expect(snap.rules.some((r) => r.effect === 'forbid' && r.source === 'sbot built-in DENY')).toBe(true)
    expect(snap.rules.some((r) => r.effect === 'safe' && r.source === 'sbot built-in SAFE')).toBe(true)
    expect(snap.invalid).toEqual([{ index: 4, error: "invalid regex '('" }])
    expect(snap.autoApprove).toEqual(['^git -C \\S+ log\\b'])
  })
  it('--session filters to rules that apply and reports the resolved context', () => {
    const w = collectRules({ session: 'w1' })
    expect(w.session).toEqual({ name: 'w1', manager: 'smon-mgr', profile: 'tda-worker' })
    expect(w.rules.filter((r) => r.id !== '-').map((r) => r.id)).toEqual(['r_wkd', 'r_wk', 'r_all'])
    const m = collectRules({ session: 'smon-mgr' })
    expect(m.rules.filter((r) => r.id !== '-').map((r) => r.id)).toEqual(['r_me', 'r_all'])
  })
  it('--selector filters exactly and omits builtins unless all', () => {
    expect(collectRules({ selector: 'workers-of=smon-mgr' }).rules.map((r) => r.id)).toEqual(['r_wkd', 'r_wk'])
    expect(collectRules({ selector: 'all' }).rules.some((r) => r.id === '-')).toBe(true)
  })
  it('--json keeps the legacy shape and adds rules', async () => {
    const program = new Command()
    registerRulesCommand(program)
    const logs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { logs.push(String(m)) })
    await program.parseAsync(['node', 'smon', 'rules', 'list', '--json', '--session', 'w1'])
    spy.mockRestore()
    const parsed = JSON.parse(logs[0])
    expect(parsed).toHaveProperty('builtin.safe')
    expect(Array.isArray(parsed.autoApprove)).toBe(true)
    expect(parsed.session.manager).toBe('smon-mgr')
    expect(parsed.rules[0].id).toBe('r_wkd')
  })
  it('table output shows the context line and the not-enforced mark', async () => {
    const program = new Command()
    registerRulesCommand(program)
    const logs: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((m?: unknown) => { logs.push(String(m)) })
    await program.parseAsync(['node', 'smon', 'rules', 'list', '--session', 'w1'])
    spy.mockRestore()
    expect(logs).toContain('session w1: manager=smon-mgr profile=tda-worker')
    expect(logs.some((l) => l.startsWith('workers-of=smon-mgr') && l.includes('r_wk') && l.endsWith('(not enforced yet)'))).toBe(true)
  })
})

describe('rules explain', () => {
  it('gate verdict uses the all-allow rules (same as watch today); segments list applicable scoped rules', () => {
    const r = explainCommand('w1', 'git -C /x log --oneline && npx vitest run && cat a.txt')
    expect(r.session.manager).toBe('smon-mgr')
    expect(['MATCH', 'NO_MATCH', 'DENY']).toContain(r.gate.outcome)
    if ('error' in r.segments) throw new Error('unexpected parse failure')
    expect(r.segments.map((s) => s.rules.map((x) => x.id))).toEqual([['r_all'], ['r_wk'], ['r_wkd']])
    expect(r.segments[1].rules[0].enforced).toBe(false)
  })
  it('rules for another manager’s workers do not show for the manager session', () => {
    const r = explainCommand('smon-mgr', 'npx vitest run')
    if ('error' in r.segments) throw new Error('unexpected parse failure')
    expect(r.segments[0].rules).toEqual([])
  })
  it('an all-allow rule makes the gate MATCH (the enforced path)', () => {
    expect(explainCommand('w1', 'git -C /x log').gate.outcome).toBe('MATCH')
  })
})
