/**
 * Key-change history (switchboard R7) via @ist/istate-events.
 *
 * Isolation: HOME -> fresh temp dir (set BEFORE requiring built modules and passed to
 * every spawned istate). Events land in <TMP_HOME>/.ist/logs/istate-events unless a
 * test overrides IST_ISTATE_EVENTS_DIR. The real ~/.ist is never touched.
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'istate-history-'));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;
process.env.IST_SESSION_NAME = 'hist-author';
for (const k of [
  'IST_PROFILE', 'LOGSESSION_PROFILE', 'LOGSESSION_NAME', 'UCL_SESSION_ID',
  'IST_STATE_NAMESPACE', 'TMUX', 'TMUX_PANE', 'IST_STATE_NOW',
  'IST_LOG_DIR', 'IST_ISTATE_EVENTS_DIR', 'IST_ISTATE_EVENTS', 'IST_ISTATE_HISTORY_CONFIG',
  'IST_ISTATE_EVENTS_DEBUG',
]) delete process.env[k];

const test = require('node:test');
const assert = require('node:assert');

const DIST = path.join(__dirname, '..', 'dist');
const CLI = path.join(DIST, 'cli.js');
const lib = require(path.join(DIST, 'index.js'));
const { resetDefaultIstateEventLog, digestValue } = require('@ist/istate-events');

const EVENTS = path.join(TMP_HOME, '.ist', 'logs', 'istate-events');
const CONFIG = path.join(TMP_HOME, '.ist', 'state', 'history.config.json');
const SESS = path.join(TMP_HOME, '.ist', 'state', 'sessions');

function istate(args, envOverrides = {}) {
  const env = { ...process.env, ...envOverrides };
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf-8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** All events written so far (all daily files), in order. */
function events(dir = EVENTS) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort()
    .flatMap((n) => fs.readFileSync(path.join(dir, n), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
}
function reset() {
  fs.rmSync(EVENTS, { recursive: true, force: true });
  fs.rmSync(CONFIG, { force: true });
  resetDefaultIstateEventLog();
}

test.after(() => fs.rmSync(TMP_HOME, { recursive: true, force: true }));

test('SAFETY: events dir is inside the temp HOME', () => {
  assert.ok(EVENTS.startsWith(TMP_HOME));
  assert.ok(require('os').homedir().startsWith(TMP_HOME));
});

test('CLI set (new, overwrite) and delete → set / set(from) / unset; len+hash only by default', () => {
  reset();
  assert.strictEqual(istate(['set', 'manager', 'mgr-a']).code, 0);
  assert.strictEqual(istate(['set', 'manager', 'mgr-b']).code, 0);
  assert.strictEqual(istate(['delete', 'manager']).code, 0);
  const ev = events();
  assert.deepStrictEqual(ev.map((e) => e.op), ['set', 'set', 'unset']);
  for (const e of ev) {
    assert.strictEqual(e.v, 1);
    assert.strictEqual(e.scope, 'session');
    assert.strictEqual(e.id, 'hist-author');
    assert.strictEqual(e.key, 'manager');
    assert.ok(!('from' in e) && !('to' in e), 'no plaintext without allowlist');
  }
  assert.ok(!('fromLen' in ev[0]), 'new key has no from');
  assert.strictEqual(ev[0].toHash, digestValue('mgr-a').hash);
  assert.strictEqual(ev[1].fromHash, digestValue('mgr-a').hash);
  assert.strictEqual(ev[1].toHash, digestValue('mgr-b').hash);
  assert.strictEqual(ev[2].fromHash, digestValue('mgr-b').hash);
  assert.ok(!('toLen' in ev[2]));
});

test('allowlist config → plaintext from/to for that key only', () => {
  reset();
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify({ plainKeys: ['manager'] }));
  istate(['set', 'manager', 'mgr-a', '--session', 'w1']);
  istate(['set', 'manager', 'mgr-b', '--session', 'w1']);
  istate(['set', 'token', 'sekret', '--session', 'w1']);
  const ev = events();
  assert.strictEqual(ev[0].to, 'mgr-a');
  assert.deepStrictEqual([ev[1].from, ev[1].to], ['mgr-a', 'mgr-b']);
  assert.strictEqual(ev[1].id, 'w1');
  assert.ok(!('to' in ev[2]));
  assert.ok(!fs.readFileSync(path.join(EVENTS, fs.readdirSync(EVENTS).find((n) => n.endsWith('.jsonl'))), 'utf-8').includes('sekret'));
});

test('scopes: profile alias → namespace with id; global → no id; refused global write → no event', () => {
  reset();
  assert.strictEqual(istate(['set', 'k', '1', '--scope', 'profile', '-p', 'pr1']).code, 0);
  const refused = istate(['set', 'g', '1', '--scope', 'global']);
  assert.strictEqual(refused.code, 1);
  assert.strictEqual(istate(['set', 'g', '1', '--scope', 'global', '--allow-global', '--reason', 'test']).code, 0);
  istate(['delete', 'g', '--scope', 'global']);
  const ev = events();
  assert.deepStrictEqual(ev.map((e) => [e.op, e.scope, e.id]), [
    ['set', 'namespace', 'pr1'],
    ['set', 'global', undefined],
    ['unset', 'global', undefined],
  ]);
});

test('failed delete (missing key) → no event, exit code unchanged', () => {
  reset();
  const r = istate(['delete', 'nope']);
  assert.notStrictEqual(r.code, 0);
  assert.deepStrictEqual(events(), []);
});

test('library setState / deleteState record too', () => {
  reset();
  assert.ok(lib.setState('lk', { a: 1 }, 'session', 'libsess').success);
  assert.ok(lib.deleteState('lk', 'session', 'libsess').success);
  const ev = events();
  assert.deepStrictEqual(ev.map((e) => [e.op, e.id, e.key]), [['set', 'libsess', 'lk'], ['unset', 'libsess', 'lk']]);
  assert.strictEqual(ev[0].toLen, Buffer.byteLength('{"a":1}'));
});

test('drop / rename / rename --force (drop of newId first); dry-run records nothing', () => {
  reset();
  istate(['set', 'x', '1', '--session', 'old-a']);
  istate(['set', 'x', '1', '--session', 'old-b']);
  istate(['set', 'x', '1', '--session', 'taken']);
  fs.rmSync(EVENTS, { recursive: true, force: true }); resetDefaultIstateEventLog();

  assert.strictEqual(istate(['drop', '--session', 'old-a', '--dry-run']).code, 0);
  assert.strictEqual(istate(['rename', '--session', 'old-b', 'new-b', '--dry-run']).code, 0);
  assert.deepStrictEqual(events(), [], 'dry-run → no events');

  assert.strictEqual(istate(['drop', '--session', 'old-a']).code, 0);
  assert.strictEqual(istate(['rename', '--session', 'old-b', 'new-b']).code, 0);
  assert.notStrictEqual(istate(['rename', '--session', 'new-b', 'taken']).code, 0, 'refused without --force');
  assert.strictEqual(istate(['rename', '--session', 'new-b', 'taken', '--force']).code, 0);
  assert.deepStrictEqual(events().map((e) => [e.op, e.scope, e.id, e.newId, e.key]), [
    ['drop', 'session', 'old-a', undefined, undefined],
    ['rename', 'session', 'old-b', 'new-b', undefined],
    ['drop', 'session', 'taken', undefined, undefined],
    ['rename', 'session', 'new-b', 'taken', undefined],
  ]);
});

test('log failure (unwritable dir) → identical istate output, exit codes and state', () => {
  reset();
  const blocker = path.join(TMP_HOME, 'blocker-file');
  fs.writeFileSync(blocker, 'x');
  const bad = { IST_ISTATE_EVENTS_DIR: path.join(blocker, 'sub') };
  const runs = [['set', 'f', '"v1"', '--session', 'fs'], ['get', 'f', '--session', 'fs'], ['delete', 'f', '--session', 'fs'], ['delete', 'f', '--session', 'fs']];
  const withBad = runs.map((a) => istate(a, bad));
  const withOk = runs.map((a) => istate(a));
  assert.deepStrictEqual(withBad, withOk, 'stdout/stderr/exit identical with a broken log');
  assert.deepStrictEqual(withBad.map((r) => r.code), [0, 0, 0, 1]);
  assert.ok(!fs.existsSync(path.join(blocker, 'sub')));
});

test('IST_ISTATE_EVENTS=off → no events, same behaviour', () => {
  reset();
  const off = { IST_ISTATE_EVENTS: 'off' };
  assert.strictEqual(istate(['set', 'o', '1', '--session', 'offs'], off).code, 0);
  assert.strictEqual(istate(['get', 'o', '--session', 'offs'], off).out, '1\n');
  assert.strictEqual(istate(['delete', 'o', '--session', 'offs'], off).code, 0);
  assert.strictEqual(istate(['set', 'o2', '1', '--session', 'offs'], off).code, 0);
  assert.strictEqual(istate(['rename', '--session', 'offs', 'offs2'], off).code, 0);
  assert.strictEqual(istate(['drop', '--session', 'offs2'], off).code, 0);
  assert.deepStrictEqual(events(), []);
  assert.ok(!fs.existsSync(EVENTS));
});

test('library writes still succeed when the events dir is unwritable', () => {
  reset();
  const blocker = path.join(TMP_HOME, 'blocker2'); fs.writeFileSync(blocker, 'x');
  process.env.IST_ISTATE_EVENTS_DIR = path.join(blocker, 'sub');
  try {
    resetDefaultIstateEventLog();
    assert.ok(lib.setState('w', 2, 'session', 'lw').success);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(SESS, 'lw.json'), 'utf-8')).w, 2);
    assert.ok(lib.deleteState('w', 'session', 'lw').success);
  } finally {
    delete process.env.IST_ISTATE_EVENTS_DIR;
    resetDefaultIstateEventLog();
  }
});

test('clearState → per-key unset with cause "clear"', () => {
  reset();
  lib.setState('a', 1, 'session', 'clr');
  lib.setState('b', 'two', 'session', 'clr');
  fs.rmSync(EVENTS, { recursive: true, force: true }); resetDefaultIstateEventLog();
  assert.ok(lib.clearState('session', 'clr').success);
  const ev = events();
  assert.deepStrictEqual(ev.map((e) => [e.op, e.id, e.key, e.cause]), [['unset', 'clr', 'a', 'clear'], ['unset', 'clr', 'b', 'clear']]);
  assert.strictEqual(ev[1].fromHash, digestValue('two').hash);
});

test('gc archive → unset with cause "ttl" (expiresAt passed) or "gc" (marked expired); dry-run records nothing', () => {
  reset();
  const T0 = '2026-10-01T00:00:00.000Z';
  assert.strictEqual(istate(['set', 'short', '"x"', '--session', 'gcs', '--ttl', '1d'], { IST_STATE_NOW: T0 }).code, 0);
  assert.strictEqual(istate(['set', 'marked', '1', '--session', 'gcs'], { IST_STATE_NOW: T0 }).code, 0);
  assert.strictEqual(istate(['set', 'keep', '1', '--session', 'gcs'], { IST_STATE_NOW: T0 }).code, 0);
  const metaFile = path.join(SESS, 'gcs.meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf-8'));
  meta.marked.state = 'expired';
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  fs.rmSync(EVENTS, { recursive: true, force: true }); resetDefaultIstateEventLog();

  const later = { IST_STATE_NOW: '2026-10-05T00:00:00.000Z' };
  assert.strictEqual(istate(['gc', '--scope', 'session', '--session', 'gcs', '--dry-run'], later).code, 0);
  assert.deepStrictEqual(events(), []);
  assert.strictEqual(istate(['gc', '--scope', 'session', '--session', 'gcs'], later).code, 0);
  const ev = events();
  assert.deepStrictEqual(ev.map((e) => [e.op, e.scope, e.id, e.key, e.cause]).sort(), [
    ['unset', 'session', 'gcs', 'marked', 'gc'],
    ['unset', 'session', 'gcs', 'short', 'ttl'],
  ]);
  assert.strictEqual(ev.find((e) => e.key === 'short').fromHash, digestValue('x').hash);
});
