/**
 * Unit tests for the sidecar metadata + gc system (design §5/§6, B안).
 *
 * Runner: Node built-in test runner (`node --test`) — no extra deps.
 * Isolation: HOME -> fresh temp dir BEFORE requiring built modules, so all
 * state paths resolve under the temp dir. The real ~/.ist/state is NEVER
 * touched. Time is pinned via IST_STATE_NOW for deterministic TTL/retention.
 *
 * Build first:  npm run build
 * Run:          node --test test/
 */

const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sesh-meta-gc-'));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;
process.env.IST_SESSION_NAME = 'meta-test-session';
delete process.env.IST_PROFILE;
delete process.env.LOGSESSION_PROFILE;
delete process.env.LOGSESSION_NAME;
delete process.env.UCL_SESSION_ID;

// Pin "now" for deterministic expiry/retention math.
const NOW = '2026-09-11T00:00:00.000Z';
process.env.IST_STATE_NOW = NOW;

const test = require('node:test');
const assert = require('node:assert');

const { handleState } = require('../dist/commands.js');
const m = require('../dist/meta.js');
const { getGlobalStatePath, getSessionStatePath } = require('../dist/paths.js');

const GLOBAL_VALUE = getGlobalStatePath();
const GLOBAL_META = m.metaPathFromValue(GLOBAL_VALUE);
const SESSION = 'meta-test-session';
const SESSION_VALUE = getSessionStatePath(SESSION);
const SESSION_META = m.metaPathFromValue(SESSION_VALUE);
const STATE_ROOT = path.dirname(GLOBAL_VALUE);

assert.ok(GLOBAL_VALUE.startsWith(TMP_HOME), `SAFETY: escaped temp HOME: ${GLOBAL_VALUE}`);

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}
function writeJson(p, o) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n');
}
const base = { verbose: false };

test.after(() => {
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// parseDuration
// ---------------------------------------------------------------------------
test('parseDuration: units, combos, invalid', () => {
  assert.strictEqual(m.parseDuration('7d'), 7 * 86400000);
  assert.strictEqual(m.parseDuration('12h'), 12 * 3600000);
  assert.strictEqual(m.parseDuration('30m'), 30 * 60000);
  assert.strictEqual(m.parseDuration('1d12h'), 86400000 + 12 * 3600000);
  assert.strictEqual(m.parseDuration('7x'), null);
  assert.strictEqual(m.parseDuration('abc'), null);
  assert.strictEqual(m.parseDuration(''), null);
  assert.strictEqual(m.parseDuration(undefined), null);
});

// ---------------------------------------------------------------------------
// set -> meta creation
// ---------------------------------------------------------------------------
test('set creates sidecar meta (createdAt/author/state=active); value file unchanged shape', () => {
  const code = handleState('set', 'note', 'hi', { ...base });
  assert.strictEqual(code, 0);
  // value file is still a flat { key: value }
  assert.deepStrictEqual(readJson(SESSION_VALUE), { note: 'hi' });
  const meta = readJson(SESSION_META);
  assert.ok(meta && meta.note, 'meta entry must exist');
  assert.strictEqual(meta.note.createdAt, NOW);
  assert.strictEqual(meta.note.author, SESSION);
  assert.strictEqual(meta.note.state, 'active');
  assert.strictEqual(meta.note.expiresAt, undefined, 'no ttl -> no expiresAt');
});

test('set --ttl computes expiresAt = createdAt + ttl', () => {
  const code = handleState('set', 'tmp', 'x', { ...base, ttl: '7d' });
  assert.strictEqual(code, 0);
  const meta = readJson(SESSION_META);
  const expected = new Date(new Date(NOW).getTime() + 7 * 86400000).toISOString();
  assert.strictEqual(meta.tmp.expiresAt, expected);
});

test('set --ttl invalid is rejected and does NOT write the value', () => {
  const before = readJson(SESSION_VALUE);
  const code = handleState('set', 'bad', 'x', { ...base, ttl: '7x' });
  assert.strictEqual(code, 1);
  const after = readJson(SESSION_VALUE);
  assert.ok(!after.bad, 'value must not be written on invalid ttl');
  assert.deepStrictEqual(after, before, 'value file unchanged');
});

test('set --durable marks durable, clears expiresAt', () => {
  const code = handleState('set', 'contract', 'v', { ...base, durable: true, ttl: '1d' });
  assert.strictEqual(code, 0);
  const meta = readJson(SESSION_META);
  assert.strictEqual(meta.contract.durable, true);
  assert.strictEqual(meta.contract.expiresAt, null, 'durable overrides ttl');
});

test('createdAt is preserved across re-set (author too)', () => {
  handleState('set', 'keepcreated', 'a', { ...base });
  const first = readJson(SESSION_META).keepcreated.createdAt;
  // advance time, re-set
  process.env.IST_STATE_NOW = '2026-09-12T00:00:00.000Z';
  handleState('set', 'keepcreated', 'b', { ...base });
  const meta = readJson(SESSION_META);
  assert.strictEqual(meta.keepcreated.createdAt, first, 'createdAt must be stable');
  process.env.IST_STATE_NOW = NOW; // restore
});

// ---------------------------------------------------------------------------
// backward compat: get/list read value file only
// ---------------------------------------------------------------------------
test('get still returns plain value (no meta wrapping)', () => {
  handleState('set', 'plain', 'hello', { ...base });
  // capture stdout
  const logs = [];
  const orig = console.log;
  console.log = (s) => logs.push(s);
  try {
    const code = handleState('get', 'plain', undefined, { ...base, scope: 'session' });
    assert.strictEqual(code, 0);
  } finally {
    console.log = orig;
  }
  assert.ok(logs.includes('hello'), `get should print raw value; got ${JSON.stringify(logs)}`);
});

test('legacy key (value present, no meta) is preserved and listable', () => {
  // Seed a value directly with no meta (simulates pre-meta global entry).
  const vals = readJson(GLOBAL_VALUE) || {};
  vals['legacy-key'] = 'legacy-val';
  writeJson(GLOBAL_VALUE, vals);
  // reconcile must NOT remove legacy value keys
  m.reconcile('global');
  assert.strictEqual(readJson(GLOBAL_VALUE)['legacy-key'], 'legacy-val');
});

// ---------------------------------------------------------------------------
// delete-sync
// ---------------------------------------------------------------------------
test('delete removes both value and meta', () => {
  handleState('set', 'todelete', 'x', { ...base });
  assert.ok(readJson(SESSION_META).todelete, 'meta present before delete');
  const code = handleState('delete', 'todelete', undefined, { ...base });
  assert.strictEqual(code, 0);
  assert.ok(!readJson(SESSION_VALUE).todelete, 'value gone');
  assert.ok(!readJson(SESSION_META).todelete, 'meta gone (delete-sync)');
});

// ---------------------------------------------------------------------------
// self-heal orphan meta (meta without value)
// ---------------------------------------------------------------------------
test('reconcile removes orphan meta (meta key with no value)', () => {
  const meta = readJson(SESSION_META) || {};
  meta['ghost'] = { createdAt: NOW, author: SESSION, state: 'active' };
  writeJson(SESSION_META, meta);
  const warnings = m.reconcile('session', SESSION);
  assert.ok(warnings.some(w => w.includes('ghost')), 'should warn about orphan');
  assert.ok(!readJson(SESSION_META).ghost, 'orphan meta removed');
});

// ---------------------------------------------------------------------------
// gc stage 1: archive-first
// ---------------------------------------------------------------------------
test('gc archives expired non-durable; leaves durable and active untouched', () => {
  // expired entry
  handleState('set', 'exp', 'old', { ...base, ttl: '1d' });
  // make it expired by pinning now past expiry
  process.env.IST_STATE_NOW = '2026-09-20T00:00:00.000Z';
  // durable + active
  handleState('set', 'dur', 'keep', { ...base, durable: true });
  handleState('set', 'act', 'keep', { ...base, ttl: '365d' });

  const report = m.runGc({ scope: 'session', scopeId: SESSION });
  const archivedKeys = report.actions.filter(a => a.stage === 'archive').map(a => a.key);
  assert.ok(archivedKeys.includes('exp'), 'expired key archived');
  assert.ok(!archivedKeys.includes('dur'), 'durable never archived');
  assert.ok(!archivedKeys.includes('act'), 'non-expired not archived');

  // value + meta moved out of live store
  assert.ok(!readJson(SESSION_VALUE).exp, 'expired removed from live value');
  assert.ok(!readJson(SESSION_META).exp, 'expired removed from live meta');
  // into archive
  const archVal = readJson(path.join(STATE_ROOT, 'archive', 'session', `${SESSION}.json`));
  const archMeta = readJson(path.join(STATE_ROOT, 'archive', 'session', `${SESSION}.meta.json`));
  assert.strictEqual(archVal.exp, 'old');
  assert.strictEqual(archMeta.exp.state, 'archived');
  assert.ok(archMeta.exp.archivedAt, 'archivedAt stamped');

  process.env.IST_STATE_NOW = NOW;
});

test('gc --dry-run changes nothing', () => {
  handleState('set', 'exp2', 'old', { ...base, ttl: '1d' });
  process.env.IST_STATE_NOW = '2026-09-20T00:00:00.000Z';
  const beforeVal = JSON.stringify(readJson(SESSION_VALUE));
  const beforeMeta = JSON.stringify(readJson(SESSION_META));
  const report = m.runGc({ scope: 'session', scopeId: SESSION, dryRun: true });
  assert.ok(report.dryRun);
  assert.ok(report.actions.some(a => a.key === 'exp2'), 'dry-run still reports planned action');
  assert.strictEqual(JSON.stringify(readJson(SESSION_VALUE)), beforeVal, 'value unchanged');
  assert.strictEqual(JSON.stringify(readJson(SESSION_META)), beforeMeta, 'meta unchanged');
  process.env.IST_STATE_NOW = NOW;
});

test('gc --mine only collects entries authored by the given session', () => {
  // seed an expired key authored by someone else, directly
  const vals = readJson(SESSION_VALUE) || {};
  vals['other-exp'] = 'x';
  writeJson(SESSION_VALUE, vals);
  const meta = readJson(SESSION_META) || {};
  meta['other-exp'] = {
    createdAt: NOW,
    author: 'someone-else',
    state: 'active',
    expiresAt: '2026-01-01T00:00:00.000Z', // long expired
  };
  writeJson(SESSION_META, meta);

  const report = m.runGc({ scope: 'session', scopeId: SESSION, mine: SESSION });
  const keys = report.actions.filter(a => a.stage === 'archive').map(a => a.key);
  assert.ok(!keys.includes('other-exp'), '--mine must skip other authors');
  assert.ok(readJson(SESSION_VALUE)['other-exp'], 'other author entry untouched');
});

// ---------------------------------------------------------------------------
// gc stage 2: hard-delete retention boundary + --purge
// ---------------------------------------------------------------------------
test('hard-delete only past 30d retention; within window kept', () => {
  // Seed archive directly: one old (35d), one recent (5d).
  const archDir = path.join(STATE_ROOT, 'archive', 'global');
  const av = path.join(archDir, 'global.json');
  const am = path.join(archDir, 'global.meta.json');
  writeJson(av, { old: 'o', recent: 'r' });
  writeJson(am, {
    old: { createdAt: NOW, author: 'x', state: 'archived', archivedAt: '2026-08-07T00:00:00.000Z' }, // 35d before NOW
    recent: { createdAt: NOW, author: 'x', state: 'archived', archivedAt: '2026-09-06T00:00:00.000Z' }, // 5d before NOW
  });

  const report = m.runGc({ scope: 'global' });
  const deleted = report.actions.filter(a => a.stage === 'hard-delete').map(a => a.key);
  assert.ok(deleted.includes('old'), '35d-old archived entry hard-deleted');
  assert.ok(!deleted.includes('recent'), '5d-old archived entry kept');
  assert.ok(!readJson(av).old, 'old purged from archive');
  assert.strictEqual(readJson(av).recent, 'r', 'recent remains in archive');
});

test('gc --purge hard-deletes archived entries immediately (ignores 30d)', () => {
  const archDir = path.join(STATE_ROOT, 'archive', 'global');
  const av = path.join(archDir, 'global.json');
  const am = path.join(archDir, 'global.meta.json');
  writeJson(av, { fresh: 'f' });
  writeJson(am, {
    fresh: { createdAt: NOW, author: 'x', state: 'archived', archivedAt: '2026-09-10T00:00:00.000Z' }, // 1d
  });
  const report = m.runGc({ scope: 'global', purge: true });
  assert.ok(report.actions.some(a => a.stage === 'hard-delete' && a.key === 'fresh'));
  assert.ok(!readJson(av).fresh, '--purge removes even recent archived entry');
});

// ---------------------------------------------------------------------------
// list --stale / --verbose
// ---------------------------------------------------------------------------
test('list --stale (single scope) shows only expired keys', () => {
  // fresh session file
  writeJson(SESSION_VALUE, { fresha: '1', stalea: '2' });
  writeJson(SESSION_META, {
    fresha: { createdAt: NOW, author: SESSION, state: 'active', expiresAt: '2099-01-01T00:00:00.000Z' },
    stalea: { createdAt: NOW, author: SESSION, state: 'active', expiresAt: '2026-01-01T00:00:00.000Z' },
  });
  const logs = [];
  const orig = console.log;
  console.log = (s) => logs.push(s);
  try {
    handleState('list', undefined, undefined, { ...base, scope: 'session', session: SESSION, stale: true });
  } finally {
    console.log = orig;
  }
  const out = logs.join('\n');
  assert.ok(out.includes('stalea'), 'stale key shown');
  assert.ok(!out.includes('fresha'), 'fresh key hidden under --stale');
});

// ---------------------------------------------------------------------------
// migrate plan (dry-run, no mutation)
// ---------------------------------------------------------------------------
test('migratePlan proposes createdAt backfill + durable, without mutating', () => {
  writeJson(GLOBAL_VALUE, {
    'detector-mgr-HANDOFF-foo-2026-08-24': 'x',
    'default_cli': 'cursor',
    'random-key': 'y',
  });
  writeJson(GLOBAL_META, {}); // no meta yet
  const plan = m.migratePlan('global');
  const backfill = plan.find(p => p.key === 'detector-mgr-HANDOFF-foo-2026-08-24' && p.action === 'backfill-createdAt');
  const durable = plan.find(p => p.key === 'default_cli' && p.action === 'mark-durable');
  assert.ok(backfill, 'date-suffixed key planned for createdAt backfill');
  assert.ok(backfill.detail.includes('2026-08-24'), 'backfill uses key date');
  assert.ok(durable, 'contract key planned for durable');
  assert.ok(!plan.some(p => p.key === 'random-key'), 'non-contract, non-dated key untouched');
  // no mutation
  assert.deepStrictEqual(readJson(GLOBAL_META), {}, 'migratePlan must not write meta');
});

test('handleState gc --migrate prints plan and makes no changes', () => {
  writeJson(GLOBAL_VALUE, { 'x-RESUME-2026-09-01': 'v', 'auth-token-contract': 't' });
  writeJson(GLOBAL_META, {});
  const logs = [];
  const orig = console.log;
  console.log = (s) => logs.push(s);
  try {
    const code = handleState('gc', undefined, undefined, { ...base, scope: 'global', migrate: true });
    assert.strictEqual(code, 0);
  } finally {
    console.log = orig;
  }
  const out = logs.join('\n');
  assert.ok(out.includes('Migration plan'), 'prints plan header');
  assert.ok(out.includes('NO changes'), 'states it made no changes');
  assert.deepStrictEqual(readJson(GLOBAL_META), {}, 'no meta written by --migrate');
});
