import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  readNotifyOnlyMarker,
  createNotifyOnlyPolicy,
  createWatchMatcher,
  parseNotifyOnlyConfig,
  wildcardToRegExp,
  type MarkerRead,
} from '../cli/notifyOnly.js'

function tempHome(files: Record<string, string>): string {
  const home = mkdtempSync(join(tmpdir(), 'smon-notify-'))
  const dir = join(home, '.ist', 'state', 'sessions')
  mkdirSync(dir, { recursive: true })
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, `${name}.json`), body)
  return home
}

describe('readNotifyOnlyMarker (isesh session state file)', () => {
  // Same shape `isesh state set smon.notifyOnly true --session <s>` writes.
  const home = tempHome({
    on: JSON.stringify({ 'smon.notifyOnly': true, manager: 'm' }),
    str: JSON.stringify({ 'smon.notifyOnly': 'true' }),
    off: JSON.stringify({ 'smon.notifyOnly': false }),
    none: JSON.stringify({ manager: 'm' }),
    bad: '{ not json',
    weird: JSON.stringify({ 'smon.notifyOnly': 'yes please' }),
  })

  it('reads true/"true"/false, missing key/file → undefined', () => {
    expect(readNotifyOnlyMarker('on', home)).toEqual({ value: true })
    expect(readNotifyOnlyMarker('str', home)).toEqual({ value: true })
    expect(readNotifyOnlyMarker('off', home)).toEqual({ value: false })
    expect(readNotifyOnlyMarker('none', home)).toEqual({ value: undefined })
    expect(readNotifyOnlyMarker('absent', home)).toEqual({ value: undefined })
  })
  it('corrupt file / invalid value → undefined + error (never throws)', () => {
    expect(readNotifyOnlyMarker('bad', home).error).toBeTruthy()
    expect(readNotifyOnlyMarker('weird', home).error).toMatch(/invalid smon.notifyOnly/)
  })
  it('refuses path traversal', () => {
    expect(readNotifyOnlyMarker('../../etc/passwd', home)).toEqual({ value: undefined })
  })
})

describe('createNotifyOnlyPolicy — CLI > marker > config > default', () => {
  const markers: Record<string, MarkerRead> = {}
  const readMarker = (s: string) => markers[s] ?? { value: undefined }
  const watched = (s: string) => s.startsWith('w-')
  beforeEach(() => { for (const k of Object.keys(markers)) delete markers[k] })

  const P = (o: { cli?: boolean; config?: unknown }) =>
    createNotifyOnlyPolicy({ cliFlag: o.cli, configValue: o.config, isWatched: watched, readMarker, cacheMs: 0 })

  it('default off', () => {
    expect(P({}).explain('w-a')).toEqual({ notifyOnly: false, source: 'default' })
  })
  it('config on for watched sessions only', () => {
    expect(P({ config: true }).explain('w-a')).toEqual({ notifyOnly: true, source: 'config' })
    expect(P({ config: true }).explain('other')).toEqual({ notifyOnly: false, source: 'default' })
  })
  it('marker beats config (both directions), applies to ANY session', () => {
    markers['w-a'] = { value: false }
    expect(P({ config: true }).explain('w-a')).toEqual({ notifyOnly: false, source: 'marker' })
    markers['other'] = { value: true }
    expect(P({}).explain('other')).toEqual({ notifyOnly: true, source: 'marker' }) // not watched: inbox guard case
  })
  it('CLI beats marker for watched sessions; does not leak to unwatched sessions', () => {
    markers['w-a'] = { value: false }
    expect(P({ cli: true }).explain('w-a')).toEqual({ notifyOnly: true, source: 'cli' })
    expect(P({ cli: true }).explain('other')).toEqual({ notifyOnly: false, source: 'default' })
  })
  it('QA MED-3: marker file present but unreadable/invalid → FAIL CLOSED (notify-only), logged once', () => {
    const log = vi.fn()
    markers['w-a'] = { value: undefined, error: 'EACCES' }
    const p = createNotifyOnlyPolicy({ isWatched: watched, readMarker, log, cacheMs: 0 })
    expect(p.explain('w-a')).toEqual({ notifyOnly: true, source: 'marker-error' })
    expect(p.isNotifyOnly('w-a')).toBe(true)
    p.isNotifyOnly('w-a')
    const failures = log.mock.calls.map((c) => c[0]).filter((m: string) => m.includes('FAILING CLOSED'))
    expect(failures).toHaveLength(1)
    // also for sessions this daemon does not watch (inbox path)
    markers['other'] = { value: undefined, error: 'invalid smon.notifyOnly value "yes"' }
    expect(p.isNotifyOnly('other')).toBe(true)
  })
  it('a throwing marker reader fails closed too', () => {
    const p = createNotifyOnlyPolicy({ isWatched: watched, readMarker: () => { throw new Error('boom') }, cacheMs: 0 })
    expect(p.isNotifyOnly('w-a')).toBe(true)
  })
  it('logs ON/OFF transitions, caches marker reads', () => {
    const log = vi.fn()
    let t = 0
    const read = vi.fn((s: string) => readMarker(s))
    const p = createNotifyOnlyPolicy({ isWatched: watched, readMarker: read, log, cacheMs: 3000, now: () => t })
    markers['w-a'] = { value: true }
    p.isNotifyOnly('w-a'); p.isNotifyOnly('w-a')
    expect(read).toHaveBeenCalledTimes(1)
    markers['w-a'] = { value: false }
    t = 5000
    expect(p.isNotifyOnly('w-a')).toBe(false)
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      '[NOTIFY-ONLY] w-a: ON (source: marker)',
      '[NOTIFY-ONLY] w-a: OFF (source: marker)',
    ])
  })
})

describe('helpers', () => {
  it('createWatchMatcher: exact + wildcard patterns', () => {
    const m = createWatchMatcher(['a'], ['exp-*', 'x,resp-*'])
    expect(['a', 'exp-1', 'resp-z'].every(m)).toBe(true)
    expect(m('other')).toBe(false)
    expect(m('xexp-1')).toBe(false)
  })
  it('parseNotifyOnlyConfig', () => {
    expect(parseNotifyOnlyConfig(true)).toBe(true)
    expect(parseNotifyOnlyConfig('false')).toBe(false)
    expect(parseNotifyOnlyConfig('maybe')).toBeUndefined()
    expect(parseNotifyOnlyConfig(undefined)).toBeUndefined()
  })
})

describe('QA MED-3 with real files: exists-but-bad → closed; missing file/key → normal', () => {
  const home = tempHome({
    corrupt: '{ not json',
    invalid: JSON.stringify({ 'smon.notifyOnly': 'yes' }),
    number: JSON.stringify({ 'smon.notifyOnly': 1 }),
    nokey: JSON.stringify({ manager: 'm' }),
  })
  const p = createNotifyOnlyPolicy({ isWatched: () => false, readMarker: (s) => readNotifyOnlyMarker(s, home), cacheMs: 0 })
  it.each(['corrupt', 'invalid', 'number'])('%s → notify-only (marker-error)', (s) => {
    expect(p.explain(s)).toEqual({ notifyOnly: true, source: 'marker-error' })
  })
  it.each(['nokey', 'absent'])('%s → default (existing behaviour)', (s) => {
    expect(p.explain(s)).toEqual({ notifyOnly: false, source: 'default' })
  })
})

describe('QA HIGH-1/MED-2: every alias of a pane hits the same marker and watch entry', () => {
  const home = tempHome({ worker: JSON.stringify({ 'smon.notifyOnly': true }) })
  const aliases = ['worker', 'ist--worker', '=ist--worker:', '=ist--worker:0.1', 'logsession-worker']
  it.each(aliases)('marker for "worker" applies to %s', (alias) => {
    const p = createNotifyOnlyPolicy({ isWatched: () => false, readMarker: (s) => readNotifyOnlyMarker(s, home), cacheMs: 0 })
    expect(p.isNotifyOnly(alias)).toBe(true)
    expect(p.isNotifyOnlyFresh(alias)).toBe(true)
    expect(readNotifyOnlyMarker(alias, home)).toEqual({ value: true })
  })
  it('watch list given with a prefix still scopes the CLI flag to the canonical session', () => {
    const m = createWatchMatcher(['ist--exp'], ['=ist--resp-*:'])
    for (const s of ['exp', 'ist--exp', '=ist--exp:', 'resp-1', 'ist--resp-1']) expect(m(s)).toBe(true)
    const p = createNotifyOnlyPolicy({ cliFlag: true, isWatched: m, readMarker: () => ({ value: undefined }), cacheMs: 0 })
    expect(p.isNotifyOnly('=ist--exp:')).toBe(true)
    expect(p.isNotifyOnly('other')).toBe(false)
  })
})

describe('QA LOW-4: fresh check bypasses the marker cache', () => {
  it('isNotifyOnlyFresh sees a marker set after the cached read', () => {
    let v: boolean | undefined = undefined
    const p = createNotifyOnlyPolicy({ isWatched: () => true, readMarker: () => ({ value: v }), cacheMs: 60_000, now: () => 0 })
    expect(p.isNotifyOnly('exp')).toBe(false)
    v = true
    expect(p.isNotifyOnly('exp')).toBe(false) // cached
    expect(p.isNotifyOnlyFresh('exp')).toBe(true) // fire-time read
  })
})

describe('QA LOW-6: one wildcard builder', () => {
  it("'.' is literal, '*' is a wildcard", () => {
    const r = wildcardToRegExp('w.r*')
    expect(r.test('w.r1')).toBe(true)
    expect(r.test('wxr1')).toBe(false)
    expect(createWatchMatcher([], ['w.r*'])('wxr1')).toBe(false)
  })
})
