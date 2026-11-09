/**
 * Tests for whole-session-scope commands: `istate drop` / `istate rename`
 * (and the library dropSession / renameSession).
 *
 * Isolation: HOME -> fresh temp dir (set BEFORE requiring built modules and
 * passed to every spawned istate). Real ~/.ist/state is never touched.
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'istate-scope-'));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;
process.env.IST_SESSION_NAME = 'scope-test-author';
for (const k of [
  'IST_PROFILE', 'LOGSESSION_PROFILE', 'LOGSESSION_NAME', 'UCL_SESSION_ID',
  'IST_STATE_NAMESPACE', 'TMUX', 'TMUX_PANE', 'IST_STATE_NOW',
]) delete process.env[k];

const test = require('node:test');
const assert = require('node:assert');

const DIST = path.join(__dirname, '..', 'dist');
const CLI = path.join(DIST, 'cli.js');
const lib = require(path.join(DIST, 'index.js'));

const STATE = path.join(TMP_HOME, '.ist', 'state');
const SESS = path.join(STATE, 'sessions');
const ARCH = path.join(STATE, 'archive', 'session');

function istate(args, envOverrides = {}) {
  const env = { ...process.env, ...envOverrides };
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf-8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf-8'));
const valueFile = (id) => path.join(SESS, `${id}.json`);
const metaFile = (id) => path.join(SESS, `${id}.meta.json`);
const archVal = (id) => path.join(ARCH, `${id}.json`);
const archMeta = (id) => path.join(ARCH, `${id}.meta.json`);

function seed(id, kv, extra = []) {
  for (const [k, v] of Object.entries(kv)) {
    const r = istate(['set', k, v, '--session', id, ...extra]);
    assert.strictEqual(r.code, 0, r.err);
  }
}

test.after(() => fs.rmSync(TMP_HOME, { recursive: true, force: true }));

// ---------------------------------------------------------------- help
test('help lists drop and rename with their options', () => {
  const main = istate(['--help']);
  assert.match(main.out, /\n {2}drop\b/);
  assert.match(main.out, /\n {2}rename <new>/);
  const d = istate(['drop', '--help']);
  for (const o of ['--session', '--dry-run', '--force']) assert.ok(d.out.includes(o), o);
  assert.match(d.out, /archive-first/);
  const r = istate(['help', 'rename']);
  for (const o of ['--session', '--dry-run', '--force']) assert.ok(r.out.includes(o), o);
});

// ---------------------------------------------------------------- drop
test('drop requires an explicit --session (never the implicit current session)', () => {
  seed('scope-test-author', { a: '1' });
  const r = istate(['drop']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /--session is required/);
  assert.ok(fs.existsSync(valueFile('scope-test-author')));
});

test('drop of a missing session fails', () => {
  const r = istate(['drop', '--session', 'nope']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /no state for session 'nope'/);
});

test('drop rejects path-like session ids', () => {
  for (const bad of ['../x', 'a/b', '..']) {
    const r = istate(['drop', '--session', bad]);
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /invalid session id/);
  }
});

test('drop --dry-run reports the plan and changes nothing', () => {
  seed('dry', { k1: 'v1', k2: '{"x":1}' }, ['--ttl', '7d']);
  const r = istate(['drop', '--session', 'dry', '--dry-run']);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /Would drop session 'dry' \(DRY-RUN/);
  assert.match(r.out, /2 key\(s\) -> archive\/session\/dry\.json/);
  assert.ok(fs.existsSync(valueFile('dry')));
  assert.ok(fs.existsSync(metaFile('dry')));
  assert.ok(!fs.existsSync(archVal('dry')));
});

test('drop archives all keys (+meta, state=archived) then removes both files', () => {
  seed('gone', { k1: 'v1', k2: '{"x":1}' }, ['--ttl', '7d']);
  const before = readJson(metaFile('gone'));
  const r = istate(['drop', '--session', 'gone']);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /Dropped session 'gone'/);
  assert.ok(!fs.existsSync(valueFile('gone')));
  assert.ok(!fs.existsSync(metaFile('gone')));
  assert.deepStrictEqual(readJson(archVal('gone')), { k1: 'v1', k2: { x: 1 } });
  const am = readJson(archMeta('gone'));
  for (const k of ['k1', 'k2']) {
    assert.strictEqual(am[k].state, 'archived');
    assert.ok(am[k].archivedAt);
    assert.strictEqual(am[k].createdAt, before[k].createdAt);
    assert.strictEqual(am[k].expiresAt, before[k].expiresAt);
  }
  // Archived entries are subject to gc stage 2 (retention / --purge).
  const g = istate(['gc', '--scope', 'session', '--session', 'gone', '--purge', '--dry-run']);
  assert.match(g.out, /\[hard-delete\] session\/gone:k1/);
});

test('drop: legacy keys without meta are archived with author=unknown', () => {
  fs.mkdirSync(SESS, { recursive: true });
  fs.writeFileSync(valueFile('legacy'), JSON.stringify({ old: 1 }));
  const r = istate(['drop', '--session', 'legacy']);
  assert.strictEqual(r.code, 0, r.err);
  assert.ok(!fs.existsSync(valueFile('legacy')));
  assert.strictEqual(readJson(archMeta('legacy')).old.author, 'unknown');
});

test('drop: meta-only (orphan) scope is removed with nothing archived', () => {
  fs.mkdirSync(SESS, { recursive: true });
  fs.writeFileSync(metaFile('orphan'), JSON.stringify({ x: { createdAt: 'z', author: 'a', state: 'active' } }));
  const r = istate(['drop', '--session', 'orphan']);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /no keys to archive/);
  assert.ok(!fs.existsSync(metaFile('orphan')));
  assert.ok(!fs.existsSync(archVal('orphan')));
});

test('drop refuses durable keys (listed) unless --force', () => {
  seed('dur', { plain: 'p' });
  seed('dur', { contract1: 'c1', contract2: 'c2' }, ['--durable']);
  const r = istate(['drop', '--session', 'dur']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /durable key\(s\): contract1, contract2/);
  assert.match(r.err, /--force/);
  assert.ok(fs.existsSync(valueFile('dur')));

  // --dry-run --force: plan only
  const d = istate(['drop', '--session', 'dur', '--force', '--dry-run']);
  assert.strictEqual(d.code, 0, d.err);
  assert.ok(fs.existsSync(valueFile('dur')));

  const f = istate(['drop', '--session', 'dur', '--force']);
  assert.strictEqual(f.code, 0, f.err);
  assert.match(f.out, /\[force\] durable key\(s\): contract1, contract2/);
  assert.ok(!fs.existsSync(valueFile('dur')));
  const am = readJson(archMeta('dur'));
  assert.strictEqual(am.contract1.durable, true);
  assert.strictEqual(am.contract1.state, 'archived');
});

test('drop merges into an existing archive for the same id', () => {
  seed('again', { first: '1' });
  assert.strictEqual(istate(['drop', '--session', 'again']).code, 0);
  seed('again', { second: '2' });
  assert.strictEqual(istate(['drop', '--session', 'again']).code, 0);
  assert.deepStrictEqual(readJson(archVal('again')), { first: 1, second: 2 });
});

// ---------------------------------------------------------------- rename
test('rename requires --session and <new>', () => {
  assert.match(istate(['rename']).err, /missing required argument 'new'/);
  const r = istate(['rename', 'x']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /--session is required/);
});

test('rename moves value + meta; old disappears', () => {
  seed('r-old', { a: '1', b: 'two' }, ['--ttl', '1d']);
  const metaBefore = readJson(metaFile('r-old'));
  const r = istate(['rename', '--session', 'r-old', 'r-new']);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /Renamed session state 'r-old' -> 'r-new' \(2 key\(s\)\)/);
  assert.ok(!fs.existsSync(valueFile('r-old')));
  assert.ok(!fs.existsSync(metaFile('r-old')));
  assert.deepStrictEqual(readJson(valueFile('r-new')), { a: 1, b: 'two' });
  assert.deepStrictEqual(readJson(metaFile('r-new')), metaBefore);
  assert.strictEqual(istate(['get', 'b', '--session', 'r-new']).out.trim(), 'two');
});

test('rename --dry-run changes nothing', () => {
  seed('rd-old', { a: '1' });
  const r = istate(['rename', '--session', 'rd-old', 'rd-new', '--dry-run']);
  assert.strictEqual(r.code, 0, r.err);
  assert.match(r.out, /Would rename .*DRY-RUN/);
  assert.ok(fs.existsSync(valueFile('rd-old')));
  assert.ok(!fs.existsSync(valueFile('rd-new')));
});

test('rename errors: missing source, same id, bad id', () => {
  assert.match(istate(['rename', '--session', 'ghost', 'x']).err, /no state for session 'ghost'/);
  seed('same', { a: '1' });
  assert.match(istate(['rename', '--session', 'same', 'same']).err, /are the same/);
  assert.match(istate(['rename', '--session', 'same', '../evil']).err, /invalid session id/);
  assert.ok(fs.existsSync(valueFile('same')));
});

test('rename refuses an existing <new>; --force archives it, then replaces', () => {
  seed('src', { s: 'from-src' });
  seed('dst', { d: 'old-dst' });
  const r = istate(['rename', '--session', 'src', 'dst']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /'dst' already has state/);
  assert.match(r.err, /--force/);
  assert.ok(fs.existsSync(valueFile('src')));
  assert.deepStrictEqual(readJson(valueFile('dst')), { d: 'old-dst' });

  const f = istate(['rename', '--session', 'src', 'dst', '--force']);
  assert.strictEqual(f.code, 0, f.err);
  assert.match(f.out, /\[force\] existing 'dst' state \(1 key\(s\)\) -> archive\/session\/dst\.json/);
  assert.ok(!fs.existsSync(valueFile('src')));
  assert.deepStrictEqual(readJson(valueFile('dst')), { s: 'from-src' });
  assert.deepStrictEqual(readJson(archVal('dst')), { d: 'old-dst' });
  assert.strictEqual(readJson(archMeta('dst')).d.state, 'archived');
  // old dst meta must not linger in the renamed meta
  assert.ok(!('d' in readJson(metaFile('dst'))));
});

test('rename of a value-only (legacy, no meta) scope works', () => {
  fs.mkdirSync(SESS, { recursive: true });
  fs.writeFileSync(valueFile('lv-old'), JSON.stringify({ z: 1 }));
  const r = istate(['rename', '--session', 'lv-old', 'lv-new']);
  assert.strictEqual(r.code, 0, r.err);
  assert.deepStrictEqual(readJson(valueFile('lv-new')), { z: 1 });
  assert.ok(!fs.existsSync(metaFile('lv-new')));
});

// ---------------------------------------------------------------- library + isesh-state path
test('library dropSession / renameSession return structured results', () => {
  seed('lib-a', { x: '1' }, ['--durable']);
  const refused = lib.dropSession('lib-a');
  assert.strictEqual(refused.ok, false);
  assert.deepStrictEqual(refused.info.durableKeys, ['x']);
  const mv = lib.renameSession('lib-a', 'lib-b', { dryRun: true });
  assert.strictEqual(mv.ok, true);
  assert.strictEqual(mv.dryRun, true);
  assert.ok(fs.existsSync(valueFile('lib-a')));
  const ok = lib.dropSession('lib-a', { force: true });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.archivedTo, 'archive/session/lib-a.json');
});

test('handleState dispatches drop/rename (embedding hosts)', () => {
  seed('h-old', { q: '1' });
  const logs = [];
  const ol = console.log;
  console.log = (m) => logs.push(String(m));
  try {
    assert.strictEqual(lib.handleState('rename', 'h-new', undefined, { session: 'h-old', verbose: false }), 0);
    assert.strictEqual(lib.handleState('drop', undefined, undefined, { session: 'h-new', verbose: false }), 0);
  } finally {
    console.log = ol;
  }
  assert.ok(!fs.existsSync(valueFile('h-old')));
  assert.ok(!fs.existsSync(valueFile('h-new')));
  assert.deepStrictEqual(readJson(archVal('h-new')), { q: 1 });
});
