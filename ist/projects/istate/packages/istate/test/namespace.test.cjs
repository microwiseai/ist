/**
 * Unit tests for the `profile` -> `namespace` scope generalisation (0.6.0).
 *
 * Covers: deprecated alias equivalence, legacy `profiles/` read fallback, lazy
 * legacy -> canonical migration (value + meta sidecar), list union, `'profile'`
 * scope input normalisation, env precedence, programName injection, gc over
 * legacy namespaces.
 *
 * Isolation: HOME -> fresh temp dir BEFORE requiring built modules.
 */

const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sesh-namespace-'));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;
process.env.IST_SESSION_NAME = 'ns-test-session';
for (const k of [
  'IST_STATE_NAMESPACE',
  'IST_PROFILE',
  'LOGSESSION_PROFILE',
  'LOGSESSION_NAME',
  'UCL_SESSION_ID',
]) {
  delete process.env[k];
}
process.env.IST_STATE_NOW = '2026-10-09T00:00:00.000Z';

const test = require('node:test');
const assert = require('node:assert');

const api = require('../dist/index.js');
const { handleState } = api;

const STATE = path.join(TMP_HOME, '.ist', 'state');
const NS_DIR = path.join(STATE, 'namespaces');
const LEGACY_DIR = path.join(STATE, 'profiles');

assert.ok(api.getNamespaceStatePath('x').startsWith(TMP_HOME), 'SAFETY: escaped temp HOME');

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
function capture(fn) {
  const out = [];
  const err = [];
  const ol = console.log;
  const oe = console.error;
  console.log = (m) => out.push(String(m));
  console.error = (m) => err.push(String(m));
  try {
    return { code: fn(), out, err };
  } finally {
    console.log = ol;
    console.error = oe;
  }
}
function withEnv(env, fn) {
  const saved = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}
const base = { verbose: false };

test.after(() => {
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Alias equivalence
// ---------------------------------------------------------------------------

test('deprecated profile aliases are the namespace functions', () => {
  assert.strictEqual(api.loadProfileState, api.loadNamespaceState);
  assert.strictEqual(api.hasProfileState, api.hasNamespaceState);
  assert.strictEqual(api.listProfilesWithState, api.listNamespacesWithState);
  assert.strictEqual(api.getCurrentProfile, api.getCurrentNamespace);
  const legacyModule = require('../dist/profile-state.js');
  assert.strictEqual(legacyModule.loadProfileState, api.loadNamespaceState);
});

test("scope 'profile' and 'namespace' address the same canonical store", () => {
  assert.strictEqual(api.normalizeScope('profile'), 'namespace');
  assert.strictEqual(api.normalizeScope('namespace'), 'namespace');
  assert.strictEqual(api.normalizeScope('session'), 'session');
  assert.strictEqual(api.normalizeScope('global'), 'global');

  assert.ok(api.setState('a', 1, 'profile', 'eq').success);
  assert.ok(api.setState('b', 2, 'namespace', 'eq').success);
  assert.deepStrictEqual(readJson(path.join(NS_DIR, 'eq.json')), { a: 1, b: 2 });
  assert.strictEqual(fs.existsSync(path.join(LEGACY_DIR, 'eq.json')), false, 'no legacy write');
  assert.strictEqual(api.getState('a', 'namespace', 'eq'), 1);
  assert.strictEqual(api.getState('b', 'profile', 'eq'), 2);
  assert.deepStrictEqual(api.loadProfileState('eq'), api.loadNamespaceState('eq'));
});

test('handleState --scope profile / --scope namespace are equivalent; output label kept', () => {
  const r1 = capture(() =>
    handleState('set', 'k1', 'v1', { ...base, scope: 'profile', profile: 'cli' })
  );
  assert.strictEqual(r1.code, 0);
  assert.deepStrictEqual(r1.out, ['Set k1 = v1 (scope: profile)'], 'legacy output unchanged');

  const r2 = capture(() =>
    handleState('set', 'k2', 'v2', { ...base, scope: 'namespace', namespace: 'cli' })
  );
  assert.strictEqual(r2.code, 0);
  assert.deepStrictEqual(r2.out, ['Set k2 = v2 (scope: namespace)']);

  assert.deepStrictEqual(readJson(path.join(NS_DIR, 'cli.json')), { k1: 'v1', k2: 'v2' });
  const meta = readJson(path.join(NS_DIR, 'cli.meta.json'));
  assert.ok(meta.k1 && meta.k2, 'meta sidecar stamped in canonical dir');
});

test('--namespace wins over --profile', () => {
  const r = capture(() =>
    handleState('set', 'w', '1', { ...base, scope: 'namespace', namespace: 'win', profile: 'lose' })
  );
  assert.strictEqual(r.code, 0);
  assert.strictEqual(api.getState('w', 'namespace', 'win'), 1);
  assert.strictEqual(api.hasNamespaceState('lose'), false);
});

// ---------------------------------------------------------------------------
// Legacy read fallback
// ---------------------------------------------------------------------------

test('reads fall back to legacy profiles/<n>.json when canonical is absent', () => {
  writeJson(path.join(LEGACY_DIR, 'old.json'), { greeting: 'hi', n: 7 });
  assert.deepStrictEqual(api.loadNamespaceState('old'), { greeting: 'hi', n: 7 });
  assert.strictEqual(api.getState('greeting', 'namespace', 'old'), 'hi');
  assert.strictEqual(api.getState('n', 'profile', 'old'), 7);
  assert.strictEqual(api.hasNamespaceState('old'), true);
  assert.strictEqual(api.getStateWithFallback('greeting', undefined, 'old'), 'hi');
  assert.strictEqual(api.getMergedState(undefined, 'old').greeting, 'hi');

  // Path helpers: canonical vs effective vs deprecated alias.
  assert.strictEqual(api.getNamespaceStatePath('old'), path.join(NS_DIR, 'old.json'));
  assert.strictEqual(api.resolveNamespaceStatePath('old'), path.join(LEGACY_DIR, 'old.json'));
  assert.strictEqual(api.getProfileStatePath('old'), path.join(LEGACY_DIR, 'old.json'));
  const r = capture(() => handleState('path', undefined, undefined, { ...base, scope: 'profile', profile: 'old' }));
  assert.deepStrictEqual(r.out, [path.join(LEGACY_DIR, 'old.json')]);

  // Reading never migrates.
  assert.strictEqual(fs.existsSync(path.join(NS_DIR, 'old.json')), false);
});

test('legacy meta sidecar is read as fallback', () => {
  writeJson(path.join(LEGACY_DIR, 'oldmeta.json'), { k: 1 });
  writeJson(path.join(LEGACY_DIR, 'oldmeta.meta.json'), {
    k: { createdAt: '2026-01-01T00:00:00.000Z', author: 'legacy', state: 'active' },
  });
  assert.strictEqual(api.loadMeta('namespace', 'oldmeta').k.author, 'legacy');
  assert.strictEqual(api.metaPathFor('profile', 'oldmeta'), path.join(LEGACY_DIR, 'oldmeta.meta.json'));
});

test('canonical wins over legacy when both exist', () => {
  writeJson(path.join(LEGACY_DIR, 'both.json'), { from: 'legacy' });
  writeJson(path.join(NS_DIR, 'both.json'), { from: 'canonical' });
  assert.strictEqual(api.getState('from', 'namespace', 'both'), 'canonical');
  assert.strictEqual(api.getProfileStatePath('both'), path.join(NS_DIR, 'both.json'));
});

// ---------------------------------------------------------------------------
// Lazy migration
// ---------------------------------------------------------------------------

test('first write lazily copies legacy value + meta to canonical; legacy kept', () => {
  const legacyVal = path.join(LEGACY_DIR, 'mig.json');
  const legacyMeta = path.join(LEGACY_DIR, 'mig.meta.json');
  writeJson(legacyVal, { keep: 'me' });
  writeJson(legacyMeta, {
    keep: { createdAt: '2026-01-01T00:00:00.000Z', author: 'legacy-author', state: 'active' },
  });
  const legacyValBytes = fs.readFileSync(legacyVal, 'utf-8');
  const legacyMetaBytes = fs.readFileSync(legacyMeta, 'utf-8');

  const r = capture(() =>
    handleState('set', 'added', 'x', { ...base, scope: 'namespace', namespace: 'mig' })
  );
  assert.strictEqual(r.code, 0);

  assert.deepStrictEqual(readJson(path.join(NS_DIR, 'mig.json')), { keep: 'me', added: 'x' });
  const meta = readJson(path.join(NS_DIR, 'mig.meta.json'));
  assert.strictEqual(meta.keep.author, 'legacy-author', 'legacy meta carried over');
  assert.strictEqual(meta.added.author, 'ns-test-session');

  // Legacy files untouched (not deleted, not modified).
  assert.strictEqual(fs.readFileSync(legacyVal, 'utf-8'), legacyValBytes);
  assert.strictEqual(fs.readFileSync(legacyMeta, 'utf-8'), legacyMetaBytes);

  // Reads now come from canonical; effective path flips.
  assert.strictEqual(api.getProfileStatePath('mig'), path.join(NS_DIR, 'mig.json'));
  assert.strictEqual(api.loadProfileState('mig').added, 'x');
});

test('delete on a legacy-only namespace migrates then deletes in canonical', () => {
  writeJson(path.join(LEGACY_DIR, 'del.json'), { a: 1, b: 2 });
  const r = capture(() =>
    handleState('delete', 'a', undefined, { ...base, scope: 'profile', profile: 'del' })
  );
  assert.strictEqual(r.code, 0);
  assert.deepStrictEqual(r.out, ['Deleted: a (scope: profile)']);
  assert.deepStrictEqual(readJson(path.join(NS_DIR, 'del.json')), { b: 2 });
  assert.deepStrictEqual(readJson(path.join(LEGACY_DIR, 'del.json')), { a: 1, b: 2 });
});

test('migrateNamespace is idempotent and never overwrites canonical', () => {
  writeJson(path.join(LEGACY_DIR, 'idem.json'), { v: 'legacy' });
  assert.strictEqual(api.migrateNamespace('idem'), true);
  writeJson(path.join(LEGACY_DIR, 'idem.json'), { v: 'legacy-changed' });
  assert.strictEqual(api.migrateNamespace('idem'), false);
  assert.deepStrictEqual(readJson(path.join(NS_DIR, 'idem.json')), { v: 'legacy' });
  assert.strictEqual(api.migrateNamespace('does-not-exist'), false);
  // No stray temp files left behind.
  assert.deepStrictEqual(
    fs.readdirSync(NS_DIR).filter((n) => n.includes('.tmp-')),
    []
  );
});

// ---------------------------------------------------------------------------
// List union
// ---------------------------------------------------------------------------

test('listNamespacesWithState = de-duplicated union, sidecars excluded', () => {
  writeJson(path.join(NS_DIR, 'only-new.json'), {});
  writeJson(path.join(LEGACY_DIR, 'only-old.json'), {});
  writeJson(path.join(NS_DIR, 'dup.json'), {});
  writeJson(path.join(LEGACY_DIR, 'dup.json'), {});
  writeJson(path.join(LEGACY_DIR, 'dup.meta.json'), {});
  const list = api.listNamespacesWithState();
  for (const id of ['only-new', 'only-old', 'dup']) assert.ok(list.includes(id), id);
  assert.strictEqual(list.filter((n) => n === 'dup').length, 1, 'no duplicates');
  assert.ok(!list.some((n) => n.endsWith('.meta')), 'no .meta entries');
  assert.deepStrictEqual(list, [...list].sort(), 'sorted');
  assert.deepStrictEqual(api.listProfilesWithState(), list);
});

// ---------------------------------------------------------------------------
// gc over legacy namespaces
// ---------------------------------------------------------------------------

test('gc scans legacy-only namespaces and archives to archive/namespace', () => {
  writeJson(path.join(LEGACY_DIR, 'gcold.json'), { stale: 1, fresh: 2 });
  writeJson(path.join(LEGACY_DIR, 'gcold.meta.json'), {
    stale: {
      createdAt: '2026-01-01T00:00:00.000Z',
      author: 'x',
      state: 'active',
      expiresAt: '2026-02-01T00:00:00.000Z',
    },
  });
  const dry = api.runGc({ dryRun: true });
  const planned = dry.actions.filter((a) => a.scopeId === 'gcold');
  assert.deepStrictEqual(
    planned.map((a) => [a.stage, a.scope, a.key]),
    [['archive', 'namespace', 'stale']]
  );

  const report = api.runGc({ scope: 'profile', scopeId: 'gcold' });
  assert.strictEqual(report.actions.length, 1);
  assert.deepStrictEqual(readJson(path.join(NS_DIR, 'gcold.json')), { fresh: 2 });
  assert.deepStrictEqual(readJson(path.join(STATE, 'archive', 'namespace', 'gcold.json')), { stale: 1 });
  // Legacy kept intact.
  assert.deepStrictEqual(readJson(path.join(LEGACY_DIR, 'gcold.json')), { stale: 1, fresh: 2 });
});

test('gc hard-delete reads legacy archive/profile as fallback', () => {
  writeJson(path.join(STATE, 'archive', 'profile', 'arch.json'), { old: 1 });
  writeJson(path.join(STATE, 'archive', 'profile', 'arch.meta.json'), {
    old: { createdAt: '2025-01-01T00:00:00.000Z', author: 'x', state: 'archived', archivedAt: '2025-06-01T00:00:00.000Z' },
  });
  const report = api.runGc({});
  const del = report.actions.filter((a) => a.stage === 'hard-delete' && a.scopeId === 'arch');
  assert.deepStrictEqual(del.map((a) => a.key), ['old']);
  assert.deepStrictEqual(readJson(path.join(STATE, 'archive', 'namespace', 'arch.json')), {});
});

// ---------------------------------------------------------------------------
// Env precedence
// ---------------------------------------------------------------------------

test('getCurrentNamespace: IST_STATE_NAMESPACE > IST_PROFILE > LOGSESSION_PROFILE', () => {
  withEnv({ IST_STATE_NAMESPACE: 'n', IST_PROFILE: 'p', LOGSESSION_PROFILE: 'l' }, () =>
    assert.strictEqual(api.getCurrentNamespace(), 'n')
  );
  withEnv({ IST_STATE_NAMESPACE: undefined, IST_PROFILE: 'p', LOGSESSION_PROFILE: 'l' }, () =>
    assert.strictEqual(api.getCurrentNamespace(), 'p')
  );
  withEnv({ IST_STATE_NAMESPACE: undefined, IST_PROFILE: undefined, LOGSESSION_PROFILE: 'l' }, () =>
    assert.strictEqual(api.getCurrentNamespace(), 'l')
  );
  withEnv({ IST_STATE_NAMESPACE: undefined, IST_PROFILE: undefined, LOGSESSION_PROFILE: undefined }, () =>
    assert.strictEqual(api.getCurrentNamespace(), undefined)
  );
});

test('handleState uses env namespace; list labels follow the source', () => {
  withEnv({ IST_STATE_NAMESPACE: 'envns', IST_PROFILE: 'envprof' }, () => {
    const r = capture(() => handleState('set', 'e', '1', { ...base, scope: 'namespace' }));
    assert.strictEqual(r.code, 0);
    assert.strictEqual(api.getState('e', 'namespace', 'envns'), 1);
    const l = capture(() => handleState('list', undefined, undefined, { ...base }));
    assert.ok(l.out.includes('[namespace: envns]'), l.out.join('\n'));
  });
  withEnv({ IST_STATE_NAMESPACE: undefined, IST_PROFILE: 'envns' }, () => {
    const l = capture(() => handleState('list', undefined, undefined, { ...base }));
    assert.ok(l.out.includes('[profile: envns]'), 'legacy label preserved');
  });
});

test('missing namespace id: legacy message for profile, neutral for namespace', () => {
  const p = capture(() => handleState('get', 'k', undefined, { ...base, scope: 'profile' }));
  assert.strictEqual(p.code, 1);
  assert.deepStrictEqual(p.err, ['Error: Profile scope requires --profile option or IST_PROFILE env var']);
  const n = capture(() => handleState('get', 'k', undefined, { ...base, scope: 'namespace' }));
  assert.strictEqual(n.code, 1);
  assert.match(n.err[0], /Namespace scope requires --namespace/);
});

// ---------------------------------------------------------------------------
// programName injection
// ---------------------------------------------------------------------------

test("usage strings default to 'isesh state' and honour programName", () => {
  const d = capture(() => handleState('bogus', undefined, undefined, { ...base }));
  assert.deepStrictEqual(d.err, [
    'Error: Usage: isesh state <get|set|list|delete|path> [key] [value] [--scope <scope>]',
  ]);
  assert.strictEqual(api.DEFAULT_PROGRAM_NAME, 'isesh state');
  const c = capture(() => handleState('get', undefined, undefined, { ...base, programName: 'mytool state' }));
  assert.deepStrictEqual(c.err, ['Error: Usage: mytool state get <key> [--scope <scope>]']);
});
