'use strict'
const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const ev = require('../dist/index.js')
const {
  IstateEventLog, readIstateEvents, readHistoryConfig, normalizeHistoryConfig,
  pruneEvents, digestValue, buildIstateEvent, parseIstateEventLine, listIstateEventDays,
  recordIstateEvent, resetDefaultIstateEventLog, resolveEventsDir, resolveHistoryConfigPath,
  PRUNE_MARKER, MAX_PLAIN_BYTES, DEFAULT_MAX_DAY_BYTES, DEFAULT_MAX_TOTAL_BYTES, DEFAULT_RETENTION_DAYS,
} = ev

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'istate-events-')) }
function fixed(iso) { return () => new Date(iso) }
function lines(file) { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) }
async function collect(it) { const out = []; for await (const e of it) out.push(e); return out }

describe('CJS / ESM loading', () => {
  test('require() exposes the API with no runtime deps', () => {
    assert.equal(typeof IstateEventLog, 'function')
    assert.equal(typeof readIstateEvents, 'function')
    assert.equal(typeof recordIstateEvent, 'function')
    const pkg = require('../package.json')
    assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [])
    assert.equal(pkg.type ?? 'commonjs', 'commonjs')
  })
  test('ESM import of the CJS build works', () => {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e',
      `import { IstateEventLog, readIstateEvents } from ${JSON.stringify(path.resolve(__dirname, '../dist/index.js'))}; console.log(typeof IstateEventLog, typeof readIstateEvents)`,
    ], { encoding: 'utf8' })
    assert.equal(out.trim(), 'function function')
  })
  test('defaults match the contract', () => {
    assert.equal(DEFAULT_RETENTION_DAYS, 30)
    assert.equal(DEFAULT_MAX_DAY_BYTES, 5 * 1024 * 1024)
    assert.equal(DEFAULT_MAX_TOTAL_BYTES, 50 * 1024 * 1024)
  })
})

describe('paths / env', () => {
  test('events dir resolution', () => {
    assert.equal(resolveEventsDir({ IST_ISTATE_EVENTS_DIR: '/x/y' }), '/x/y')
    assert.equal(resolveEventsDir({ IST_LOG_DIR: '/logs' }), path.join('/logs', 'istate-events'))
    assert.equal(resolveEventsDir({}), path.join(os.homedir(), '.ist', 'logs', 'istate-events'))
  })
  test('config path resolution', () => {
    assert.equal(resolveHistoryConfigPath({ IST_ISTATE_HISTORY_CONFIG: '/c.json' }), '/c.json')
    assert.equal(resolveHistoryConfigPath({}), path.join(os.homedir(), '.ist', 'state', 'history.config.json'))
  })
})

describe('history config', () => {
  test('missing file → []', () => {
    assert.deepEqual(readHistoryConfig(path.join(tmp(), 'nope.json')), { plainKeys: [] })
  })
  test('broken JSON → [] (no throw)', () => {
    const f = path.join(tmp(), 'c.json'); fs.writeFileSync(f, '{"plainKeys": [')
    assert.deepEqual(readHistoryConfig(f), { plainKeys: [] })
  })
  test('wrong shapes → [] / filtered', () => {
    assert.deepEqual(normalizeHistoryConfig(null), { plainKeys: [] })
    assert.deepEqual(normalizeHistoryConfig([1]), { plainKeys: [] })
    assert.deepEqual(normalizeHistoryConfig({ plainKeys: 'manager' }), { plainKeys: [] })
    assert.deepEqual(normalizeHistoryConfig({ plainKeys: ['manager', 1, '', 'manager', 'x'] }), { plainKeys: ['manager', 'x'] })
  })
  test('directory instead of file → []', () => {
    assert.deepEqual(readHistoryConfig(tmp()), { plainKeys: [] })
  })
  test('valid file', () => {
    const f = path.join(tmp(), 'c.json'); fs.writeFileSync(f, '{"plainKeys":["manager"]}')
    assert.deepEqual(readHistoryConfig(f), { plainKeys: ['manager'] })
  })
})

describe('event building', () => {
  const at = new Date('2026-10-25T01:02:03.456Z')
  test('digest = utf8 len + 16-hex sha256 of JSON', () => {
    const d = digestValue('héllo')
    assert.equal(d.json, '"héllo"')
    assert.equal(d.len, Buffer.byteLength('"héllo"'))
    assert.match(d.hash, /^[0-9a-f]{16}$/)
    assert.equal(digestValue(undefined), undefined)
    const circ = {}; circ.self = circ
    assert.equal(digestValue(circ), undefined)
    assert.equal(digestValue(1n), undefined)
  })
  test('non-allowlisted key: len + hash only, never plaintext', () => {
    const r = buildIstateEvent({ op: 'set', scope: 'session', id: 'w1', key: 'secret', from: 'old', to: 'new-value' }, [], at)
    assert.equal(r.v, 1)
    assert.equal(r.ts, '2026-10-25T01:02:03.456Z')
    assert.equal(r.fromLen, 5); assert.equal(r.toLen, 11)
    assert.equal(r.fromHash, digestValue('old').hash)
    assert.ok(!('from' in r) && !('to' in r))
    assert.ok(!JSON.stringify(r).includes('new-value'))
  })
  test('allowlisted key: plaintext + len/hash', () => {
    const r = buildIstateEvent({ op: 'set', scope: 'session', id: 'w1', key: 'manager', from: 'mgr-a', to: 'mgr-b' }, ['manager'], at)
    assert.equal(r.from, 'mgr-a'); assert.equal(r.to, 'mgr-b')
    assert.equal(r.toHash, digestValue('mgr-b').hash)
  })
  test('allowlisted but oversized value → no plaintext', () => {
    const big = 'x'.repeat(MAX_PLAIN_BYTES + 10)
    const r = buildIstateEvent({ op: 'set', scope: 'global', key: 'manager', to: big }, ['manager'], at)
    assert.ok(!('to' in r)); assert.equal(r.toLen, MAX_PLAIN_BYTES + 12)
  })
  test('set of new key has no from; unset has no to', () => {
    const s = buildIstateEvent({ op: 'set', scope: 'namespace', id: 'ns', key: 'k', to: 1 }, [], at)
    assert.ok(!('fromLen' in s)); assert.equal(s.toLen, 1)
    const u = buildIstateEvent({ op: 'unset', scope: 'session', id: 'w', key: 'k', from: 'a', to: 'ignored' }, [], at)
    assert.equal(u.fromLen, 3); assert.ok(!('toLen' in u))
  })
  test('drop / rename carry no key or values', () => {
    const d = buildIstateEvent({ op: 'drop', scope: 'session', id: 'w', key: 'k', from: 'v' }, ['k'], at)
    assert.deepEqual(Object.keys(d).sort(), ['id', 'op', 'scope', 'ts', 'v'])
    const r = buildIstateEvent({ op: 'rename', scope: 'session', id: 'a', newId: 'b' }, [], at)
    assert.equal(r.newId, 'b')
    assert.equal(buildIstateEvent({ op: 'rename', scope: 'session', id: 'a' }, [], at), null)
  })
  test('cause (0.1.1): kept on set/unset, dropped on drop/rename, unknown → null', () => {
    const u = buildIstateEvent({ op: 'unset', scope: 'session', id: 'w', key: 'k', from: 1, cause: 'ttl' }, [], at)
    assert.equal(u.cause, 'ttl')
    assert.equal(buildIstateEvent({ op: 'unset', scope: 'global', key: 'k', from: 1, cause: 'clear' }, [], at).cause, 'clear')
    assert.equal(buildIstateEvent({ op: 'unset', scope: 'global', key: 'k', from: 1, cause: 'gc' }, [], at).cause, 'gc')
    assert.ok(!('cause' in buildIstateEvent({ op: 'unset', scope: 'global', key: 'k', from: 1 }, [], at)))
    assert.ok(!('cause' in buildIstateEvent({ op: 'drop', scope: 'session', id: 'w', cause: 'gc' }, [], at)))
    assert.equal(buildIstateEvent({ op: 'unset', scope: 'global', key: 'k', cause: 'nuke' }, [], at), null)
    assert.deepEqual([...ev.ISTATE_CAUSES], ['clear', 'gc', 'ttl'])
  })
  test('invalid inputs → null', () => {
    assert.equal(buildIstateEvent({ op: 'nuke', scope: 'session', key: 'k' }, [], at), null)
    assert.equal(buildIstateEvent({ op: 'set', scope: 'planet', key: 'k' }, [], at), null)
    assert.equal(buildIstateEvent({ op: 'set', scope: 'session', id: 3, key: 'k' }, [], at), null)
    assert.equal(buildIstateEvent({ op: 'set', scope: 'session' }, [], at), null)
    assert.equal(buildIstateEvent(null, [], at), null)
  })
})

describe('writer', () => {
  test('appends to <dir>/<UTC day>.jsonl, allowlist read from config file', () => {
    const dir = tmp(); const cfg = path.join(tmp(), 'history.config.json')
    fs.writeFileSync(cfg, JSON.stringify({ plainKeys: ['manager'] }))
    const log = new IstateEventLog({ dir, configPath: cfg, now: fixed('2026-10-25T23:59:59.999Z') })
    assert.ok(log.record({ op: 'set', scope: 'session', id: 'w1', key: 'manager', to: 'mgr' }))
    assert.ok(log.record({ op: 'set', scope: 'session', id: 'w1', key: 'token', to: 'abc' }))
    const recs = lines(path.join(dir, '2026-10-25.jsonl'))
    assert.equal(recs.length, 2)
    assert.equal(recs[0].to, 'mgr')
    assert.ok(!('to' in recs[1]))
  })
  test('allowlist off (no config) → no plaintext even for "manager"', () => {
    const dir = tmp()
    const log = new IstateEventLog({ dir, configPath: path.join(dir, 'missing.json'), now: fixed('2026-10-25T00:00:00Z') })
    const r = log.record({ op: 'set', scope: 'session', id: 'w1', key: 'manager', to: 'mgr' })
    assert.ok(!('to' in r))
  })
  test('broken config → no plaintext, still writes', () => {
    const dir = tmp(); const cfg = path.join(dir, 'c.json'); fs.writeFileSync(cfg, 'not json')
    const log = new IstateEventLog({ dir, configPath: cfg, now: fixed('2026-10-25T00:00:00Z') })
    const r = log.record({ op: 'set', scope: 'session', id: 'w1', key: 'manager', to: 'mgr' })
    assert.ok(r && !('to' in r))
  })
  test('config changes are picked up without restart', () => {
    const dir = tmp(); const cfg = path.join(dir, 'c.json')
    const log = new IstateEventLog({ dir, configPath: cfg, now: fixed('2026-10-25T00:00:00Z') })
    assert.ok(!('to' in log.record({ op: 'set', scope: 'global', key: 'manager', to: 'a' })))
    fs.writeFileSync(cfg, '{"plainKeys":["manager"]}')
    assert.equal(log.record({ op: 'set', scope: 'global', key: 'manager', to: 'b' }).to, 'b')
  })
  test('unwritable dir → null, no throw', () => {
    const base = tmp(); const blocker = path.join(base, 'file'); fs.writeFileSync(blocker, 'x')
    const warns = []
    const log = new IstateEventLog({ dir: path.join(blocker, 'sub'), plainKeys: [], warn: (m) => warns.push(m) })
    assert.equal(log.record({ op: 'set', scope: 'session', id: 'a', key: 'k', to: 1 }), null)
    assert.equal(log.record({ op: 'set', scope: 'session', id: 'a', key: 'k', to: 2 }), null)
    assert.equal(warns.length, 1, 'warned once per kind per day')
  })
  test('read-only dir → null, no throw', { skip: process.getuid && process.getuid() === 0 }, () => {
    const dir = tmp(); fs.chmodSync(dir, 0o500)
    try {
      const log = new IstateEventLog({ dir, plainKeys: [] })
      assert.equal(log.record({ op: 'set', scope: 'session', id: 'a', key: 'k', to: 1 }), null)
    } finally { fs.chmodSync(dir, 0o700) }
  })
  test('throwing warn sink never escapes', () => {
    const log = new IstateEventLog({ dir: '/dev/null/x', plainKeys: [], warn: () => { throw new Error('boom') } })
    assert.equal(log.record({ op: 'set', scope: 'session', id: 'a', key: 'k', to: 1 }), null)
    assert.equal(log.record({ op: 'bogus' }), null)
  })
  test('invalid input → null, nothing written', () => {
    const dir = tmp()
    const log = new IstateEventLog({ dir, plainKeys: [] })
    assert.equal(log.record({ op: 'set', scope: 'session' }), null)
    assert.equal(log.record(undefined), null)
    assert.deepEqual(fs.readdirSync(dir), [])
  })
  test('disabled (option and env) → no file', () => {
    const dir = tmp()
    assert.equal(new IstateEventLog({ dir, disabled: true }).record({ op: 'drop', scope: 'session', id: 'a' }), null)
    process.env.IST_ISTATE_EVENTS = 'off'
    try {
      assert.equal(new IstateEventLog({ dir }).record({ op: 'drop', scope: 'session', id: 'a' }), null)
    } finally { delete process.env.IST_ISTATE_EVENTS }
    assert.deepEqual(fs.readdirSync(dir), [])
  })
  test('day cap: stop writing that day, resume next day', () => {
    const dir = tmp(); let now = '2026-10-25T10:00:00Z'
    const warns = []
    const log = new IstateEventLog({ dir, plainKeys: [], maxDayBytes: 400, now: () => new Date(now), warn: (m) => warns.push(m) })
    let written = 0
    for (let i = 0; i < 20; i++) if (log.record({ op: 'set', scope: 'session', id: 'w', key: 'k', to: i })) written++
    assert.ok(written > 0 && written < 20)
    assert.ok(fs.statSync(path.join(dir, '2026-10-25.jsonl')).size <= 400)
    assert.equal(warns.filter((w) => w.includes('cap')).length, 1)
    now = '2026-10-26T00:00:01Z'
    assert.ok(log.record({ op: 'set', scope: 'session', id: 'w', key: 'k', to: 'x' }))
  })
  test('day cap is shared across instances/processes (uses real file size)', () => {
    const dir = tmp(); const now = fixed('2026-10-25T10:00:00Z')
    fs.writeFileSync(path.join(dir, '2026-10-25.jsonl'), 'x'.repeat(399) + '\n')
    assert.equal(new IstateEventLog({ dir, plainKeys: [], maxDayBytes: 400, now }).record({ op: 'drop', scope: 'session', id: 'a' }), null)
  })
  test('torn tail gets isolated on its own line', async () => {
    const dir = tmp(); const f = path.join(dir, '2026-10-25.jsonl')
    fs.writeFileSync(f, '{"v":1,"ts":"2026-10-25T00:00:00.000Z","op":"set"}\n{"v":1,"ts":"2026-1')
    new IstateEventLog({ dir, plainKeys: [], now: fixed('2026-10-25T01:00:00Z') }).record({ op: 'drop', scope: 'session', id: 'z' })
    const skipped = []
    const recs = await collect(readIstateEvents({ dir, onSkip: (s) => skipped.push(s) }))
    assert.equal(recs.length, 2); assert.equal(recs[1].id, 'z')
    assert.equal(skipped.length, 1)
  })
  test('recordIstateEvent uses env dir + config, never throws', () => {
    const dir = tmp(); const cfg = path.join(dir, 'c.json'); fs.writeFileSync(cfg, '{"plainKeys":["manager"]}')
    process.env.IST_ISTATE_EVENTS_DIR = dir; process.env.IST_ISTATE_HISTORY_CONFIG = cfg
    try {
      resetDefaultIstateEventLog()
      const r = recordIstateEvent({ op: 'unset', scope: 'session', id: 'w', key: 'manager', from: 'm' })
      assert.equal(r.from, 'm')
      assert.equal(recordIstateEvent({ nonsense: true }), null)
      assert.equal(listIstateEventDays(dir).length, 1)
    } finally {
      delete process.env.IST_ISTATE_EVENTS_DIR; delete process.env.IST_ISTATE_HISTORY_CONFIG
      resetDefaultIstateEventLog()
    }
  })
})

describe('retention / prune', () => {
  function seed(dir, days, size = 10) {
    for (const d of days) fs.writeFileSync(path.join(dir, `${d}.jsonl`), 'x'.repeat(size - 1) + '\n')
  }
  test('retention: >30 days deleted, other files untouched', () => {
    const dir = tmp()
    seed(dir, ['2026-09-24', '2026-09-25', '2026-10-25'])
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep')
    const del = pruneEvents(dir, 30, new Date('2026-10-25T12:00:00Z'), 0)
    assert.deepEqual(del, ['2026-09-24.jsonl'])
    assert.ok(fs.existsSync(path.join(dir, 'notes.txt')))
  })
  test('total cap: oldest first, never today', () => {
    const dir = tmp()
    seed(dir, ['2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25'], 100)
    const del = pruneEvents(dir, 30, new Date('2026-10-25T12:00:00Z'), 250)
    assert.deepEqual(del, ['2026-10-22.jsonl', '2026-10-23.jsonl'])
    assert.deepEqual(pruneEvents(dir, 30, new Date('2026-10-25T12:00:00Z'), 50), ['2026-10-24.jsonl'])
    assert.deepEqual(listIstateEventDays(dir), ['2026-10-25'])
  })
  test('missing dir → [] no throw', () => {
    assert.deepEqual(pruneEvents('/nonexistent/istate-events'), [])
  })
  test('writer prunes at most once per UTC day across instances (marker)', () => {
    const dir = tmp(); const now = fixed('2026-10-25T12:00:00Z')
    seed(dir, ['2026-09-01'])
    new IstateEventLog({ dir, plainKeys: [], now }).record({ op: 'drop', scope: 'session', id: 'a' })
    assert.ok(!fs.existsSync(path.join(dir, '2026-09-01.jsonl')))
    assert.equal(fs.readFileSync(path.join(dir, PRUNE_MARKER), 'utf8').trim(), '2026-10-25')
    // A new old file appears; another process today must NOT scan again.
    seed(dir, ['2026-09-02'])
    new IstateEventLog({ dir, plainKeys: [], now }).record({ op: 'drop', scope: 'session', id: 'b' })
    assert.ok(fs.existsSync(path.join(dir, '2026-09-02.jsonl')))
    // Next day → prunes.
    new IstateEventLog({ dir, plainKeys: [], now: fixed('2026-10-26T00:00:00Z') }).record({ op: 'drop', scope: 'session', id: 'c' })
    assert.ok(!fs.existsSync(path.join(dir, '2026-09-02.jsonl')))
  })
})

describe('reader', () => {
  function write(dir, day, content) { fs.writeFileSync(path.join(dir, `${day}.jsonl`), content) }
  test('date range, order, unknown fields/ops pass through, broken lines skipped', async () => {
    const dir = tmp()
    write(dir, '2026-10-23', '{"v":1,"ts":"2026-10-23T00:00:00.000Z","op":"set","scope":"session","id":"a","key":"k"}\n')
    write(dir, '2026-10-24', [
      '{"v":1,"ts":"2026-10-24T00:00:00.000Z","op":"set","scope":"session","id":"a","key":"manager","from":"x","to":"y"}',
      'garbage{',
      '[1,2]',
      '{"v":1,"op":"set"}',
      '\0\0\0',
      '',
      '{"v":2,"ts":"2026-10-24T00:00:01.000Z","op":"merge","scope":"cluster","extra":{"n":1}}',
    ].join('\n') + '\n')
    write(dir, '2026-10-25', '{"v":1,"ts":"2026-10-25T00:00:00.000Z","op":"drop","scope":"session","id":"b"}\n')
    fs.writeFileSync(path.join(dir, 'README'), 'ignored')
    const skipped = []
    const recs = await collect(readIstateEvents({ dir, from: '2026-10-24', to: new Date('2026-10-24T23:00:00Z'), onSkip: (s) => skipped.push(s.reason) }))
    assert.equal(recs.length, 2)
    assert.equal(recs[0].to, 'y')
    assert.equal(recs[1].op, 'merge'); assert.deepEqual(recs[1].extra, { n: 1 }); assert.equal(recs[1].v, 2)
    assert.deepEqual(skipped, ['parse', 'invalid', 'invalid'])
    assert.equal((await collect(readIstateEvents({ dir }))).length, 4)
  })
  test('filter by id (incl. rename newId) and key', async () => {
    const dir = tmp()
    const log = new IstateEventLog({ dir, plainKeys: ['manager'], now: fixed('2026-10-25T00:00:00Z') })
    log.record({ op: 'set', scope: 'session', id: 'w1', key: 'manager', to: 'm1' })
    log.record({ op: 'set', scope: 'session', id: 'w2', key: 'manager', to: 'm1' })
    log.record({ op: 'set', scope: 'session', id: 'w1', key: 'other', to: 1 })
    log.record({ op: 'rename', scope: 'session', id: 'w1', newId: 'w9' })
    log.record({ op: 'drop', scope: 'session', id: 'w9' })
    assert.equal((await collect(readIstateEvents({ dir, id: 'w1' }))).length, 3)
    assert.deepEqual((await collect(readIstateEvents({ dir, id: 'w9' }))).map((e) => e.op), ['rename', 'drop'])
    assert.equal((await collect(readIstateEvents({ dir, key: 'manager' }))).length, 2)
    assert.equal((await collect(readIstateEvents({ dir, id: 'w1', key: 'manager' }))).length, 1)
  })
  test('missing dir → nothing; invalid range → RangeError', async () => {
    assert.deepEqual(await collect(readIstateEvents({ dir: '/nonexistent/x' })), [])
    await assert.rejects(collect(readIstateEvents({ dir: tmp(), from: '2026/10/25' })), RangeError)
    await assert.rejects(collect(readIstateEvents({ dir: tmp(), to: new Date('bad') })), RangeError)
  })
  test('throwing onSkip is swallowed', async () => {
    const dir = tmp(); write(dir, '2026-10-25', 'bad\n')
    assert.deepEqual(await collect(readIstateEvents({ dir, onSkip: () => { throw new Error('x') } })), [])
  })
  test('parseIstateEventLine', () => {
    assert.equal(parseIstateEventLine('{'), 'parse')
    assert.equal(parseIstateEventLine('null'), 'invalid')
    assert.equal(parseIstateEventLine('{"v":"1","ts":"t","op":"set"}'), 'invalid')
    assert.equal(parseIstateEventLine('{"v":1,"ts":"t","op":"set"}').op, 'set')
  })
})
