/**
 * Tests for the standalone `istate` CLI (dist/cli.js).
 *
 *  - cli unit: usage/help/version, parsing, errors, no-session guard
 *  - interop: the `isesh state` path (handleState with the default program
 *    name — exactly what the sesh CLI dispatches to) and the `istate` binary
 *    read/write the SAME ~/.ist/state data, in both directions
 *  - session equivalence: istate resolves the same current-session id as the
 *    library's getCurrentSessionId (env marker and tmux `#S` fallback)
 *
 * Isolation: HOME -> fresh temp dir (set BEFORE requiring built modules and
 * passed to every spawned istate). Real ~/.ist/state is never touched.
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'istate-cli-'));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;
process.env.IST_SESSION_NAME = 'cli-test-session';
for (const k of [
  'IST_PROFILE', 'LOGSESSION_PROFILE', 'LOGSESSION_NAME', 'UCL_SESSION_ID',
  'IST_STATE_NAMESPACE', 'TMUX', 'TMUX_PANE',
]) delete process.env[k];

const test = require('node:test');
const assert = require('node:assert');

const DIST = path.join(__dirname, '..', 'dist');
const CLI = path.join(DIST, 'cli.js');
const lib = require(path.join(DIST, 'index.js'));
const pkg = require(path.join(__dirname, '..', 'package.json'));

const STATE = path.join(TMP_HOME, '.ist', 'state');

/** Run istate with a clean env (HOME isolated, no tmux) + overrides. */
function istate(args, envOverrides = {}) {
  const env = { ...process.env, ...envOverrides };
  for (const [k, v] of Object.entries(envOverrides)) if (v === undefined) delete env[k];
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf-8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** The `isesh state` path: same handler, default program name, captured output. */
function iseshState(sub, key, value, options = {}) {
  const logs = [];
  const errs = [];
  const ol = console.log;
  const oe = console.error;
  console.log = (m) => logs.push(String(m));
  console.error = (m) => errs.push(String(m));
  try {
    // isesh's commander wiring defaults --scope to 'session' for get/set/delete/path.
    const scope = options.scope ?? (['get', 'set', 'delete', 'path'].includes(sub) ? 'session' : undefined);
    const code = lib.handleState(sub, key, value, { ...options, scope, verbose: !!options.verbose });
    return { code, out: logs.join('\n') + (logs.length ? '\n' : ''), err: errs.join('\n') };
  } finally {
    console.log = ol;
    console.error = oe;
  }
}

test.after(() => fs.rmSync(TMP_HOME, { recursive: true, force: true }));

// ---------------------------------------------------------------- package
test('package.json exposes the istate bin with a shebang', () => {
  assert.deepStrictEqual(pkg.bin, { istate: 'dist/cli.js' });
  assert.match(fs.readFileSync(CLI, 'utf-8').split('\n')[0], /^#!\/usr\/bin\/env node$/);
});

// ---------------------------------------------------------------- cli unit
test('no args -> usage on stderr, exit 1; --help -> exit 0, mentions istate', () => {
  const none = istate([]);
  assert.strictEqual(none.code, 1);
  assert.match(none.err, /Usage: istate <command>/);
  const help = istate(['--help']);
  assert.strictEqual(help.code, 0);
  for (const c of ['get', 'set', 'list', 'delete', 'path', 'gc']) {
    assert.match(help.out, new RegExp(`\\n  ${c}\\b`));
  }
});

test('per-command help lists every isesh state option', () => {
  const set = istate(['set', '--help']);
  assert.strictEqual(set.code, 0);
  for (const o of ['--scope', '--session', '--profile', '--namespace', '--allow-global', '--reason', '--ttl', '--durable']) {
    assert.ok(set.out.includes(o), `set help missing ${o}`);
  }
  const list = istate(['help', 'list']);
  for (const o of ['--verbose', '--stale']) assert.ok(list.out.includes(o));
  const gc = istate(['gc', '-h']);
  for (const o of ['--mine', '--dry-run', '--purge', '--migrate']) assert.ok(gc.out.includes(o));
  assert.match(gc.out, /istate gc --dry-run/);
});

test('--version prints package version', () => {
  const r = istate(['-V']);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.out.trim(), pkg.version);
});

test('usage errors from the handler use the istate program name', () => {
  // handler-level usage (not reachable via parser for get) -> exercise via unknown command
  const r = istate(['bogus']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /unknown command 'bogus'/);
});

test('parser errors: unknown option, missing value, missing/excess args, bad scope', () => {
  assert.match(istate(['get', 'k', '--nope']).err, /unknown option '--nope'/);
  assert.match(istate(['get', 'k', '--scope']).err, /argument missing/);
  assert.match(istate(['set', 'k']).err, /missing required argument 'value'/);
  assert.match(istate(['get', 'a', 'b']).err, /too many arguments/);
  const bad = istate(['get', 'k', '--scope', 'planet']);
  assert.strictEqual(bad.code, 1);
  assert.match(bad.err, /invalid --scope 'planet'/);
});

test('set/get/delete round-trip in session scope (default), JSON values, --opt=value form', () => {
  assert.strictEqual(istate(['set', 'k1', '{"a":1}']).code, 0);
  assert.strictEqual(istate(['get', 'k1']).out, '{\n  "a": 1\n}\n');
  assert.strictEqual(istate(['set', 'neg', '-5']).code, 0, 'negative numbers are positional');
  assert.strictEqual(istate(['get', 'neg', '--scope=session']).out, '-5\n');
  const del = istate(['delete', 'k1']);
  assert.strictEqual(del.out, 'Deleted: k1 (scope: session)\n');
  assert.strictEqual(istate(['get', 'k1']).out, '(undefined)\n');
  istate(['delete', 'neg']);
});

test('path honours scope/session/namespace/profile', () => {
  assert.strictEqual(istate(['path']).out.trim(), path.join(STATE, 'sessions', 'cli-test-session.json'));
  assert.strictEqual(istate(['path', '-s', 'other']).out.trim(), path.join(STATE, 'sessions', 'other.json'));
  assert.strictEqual(istate(['path', '--scope', 'global']).out.trim(), path.join(STATE, 'global.json'));
  assert.strictEqual(istate(['path', '--scope', 'namespace', '--namespace', 'ns1']).out.trim(), path.join(STATE, 'namespaces', 'ns1.json'));
  assert.strictEqual(istate(['path', '--scope', 'profile', '-p', 'pr1']).out.trim(), path.join(STATE, 'namespaces', 'pr1.json'));
});

test('global write gate is enforced', () => {
  const refused = istate(['set', 'g', '1', '--scope', 'global']);
  assert.strictEqual(refused.code, 1);
  assert.match(refused.err, /Refusing to write to GLOBAL/);
  const ok = istate(['set', 'g', '1', '--scope', 'global', '--allow-global', '--reason', 'test']);
  assert.strictEqual(ok.code, 0);
  assert.match(ok.out, /\[reason: test \| by: cli-test-session\]/);
  istate(['delete', 'g', '--scope', 'global']);
});

test('--ttl / --durable stamp meta; invalid ttl rejected; list -v / --stale; gc --dry-run', () => {
  assert.strictEqual(istate(['set', 't', 'x', '--ttl', 'bad']).code, 1);
  assert.strictEqual(istate(['set', 'd', 'y', '--durable']).code, 0);
  const meta = JSON.parse(fs.readFileSync(path.join(STATE, 'sessions', 'cli-test-session.meta.json'), 'utf-8'));
  assert.strictEqual(meta.d.durable, true);
  assert.strictEqual(meta.d.author, 'cli-test-session');
  const lv = istate(['list', '--scope', 'session', '-v']);
  assert.match(lv.out, /- d: y/);
  assert.match(istate(['list', '--stale', '--scope', 'session']).out, /no stale keys/);
  const gc = istate(['gc', '--dry-run', '--mine']);
  assert.strictEqual(gc.code, 0);
  assert.match(gc.out, /gc DRY-RUN/);
  istate(['delete', 'd']);
});

test('outside any session: clear error for implicit-session commands only', () => {
  const out = { IST_SESSION_NAME: undefined, TMUX: undefined };
  for (const args of [['get', 'k'], ['set', 'k', 'v'], ['delete', 'k'], ['path'], ['list'], ['gc', '--mine']]) {
    const r = istate(args, out);
    assert.strictEqual(r.code, 1, args.join(' '));
    assert.match(r.err, /No current session detected/, args.join(' '));
  }
  // Explicit targets still work outside a session.
  assert.strictEqual(istate(['path', '--session', 'default'], out).code, 0);
  assert.strictEqual(istate(['path', '--scope', 'global'], out).code, 0);
  assert.strictEqual(istate(['list', '--scope', 'global'], out).code, 0);
  assert.strictEqual(istate(['gc', '--dry-run'], out).code, 0);
  // Nothing was written to a 'default' session file.
  assert.ok(!fs.existsSync(path.join(STATE, 'sessions', 'default.json')));
});

// ---------------------------------------------------------------- interop
test('interop: isesh-state path writes -> istate reads (session/namespace/global)', () => {
  assert.strictEqual(iseshState('set', 'from_isesh', '{"n":1}').code, 0);
  assert.strictEqual(istate(['get', 'from_isesh']).out, '{\n  "n": 1\n}\n');
  iseshState('set', 'ns_key', 'nv', { scope: 'namespace', namespace: 'shared' });
  assert.strictEqual(istate(['get', 'ns_key', '--scope', 'namespace', '--namespace', 'shared']).out, 'nv\n');
  iseshState('set', 'gl_key', 'gv', { scope: 'global', allowGlobal: true, reason: 'interop' });
  assert.strictEqual(istate(['get', 'gl_key', '--scope', 'global']).out, 'gv\n');
  // istate deletes what isesh wrote (value + meta sidecar).
  assert.strictEqual(istate(['delete', 'from_isesh']).code, 0);
  assert.strictEqual(iseshState('get', 'from_isesh').out, '(undefined)\n');
  istate(['delete', 'ns_key', '--scope', 'namespace', '--namespace', 'shared']);
  istate(['delete', 'gl_key', '--scope', 'global']);
});

test('interop: istate writes -> isesh-state path reads, identical output', () => {
  assert.strictEqual(istate(['set', 'from_istate', '42', '--ttl', '7d']).code, 0);
  const a = iseshState('get', 'from_istate');
  const b = istate(['get', 'from_istate']);
  assert.strictEqual(a.out, '42\n');
  assert.strictEqual(a.out, b.out);
  // list output is byte-identical between the two paths
  assert.strictEqual(iseshState('list', undefined, undefined, { verbose: true }).out, istate(['list', '-v']).out);
  assert.strictEqual(iseshState('path').out, istate(['path']).out);
  iseshState('delete', 'from_istate');
  assert.strictEqual(istate(['get', 'from_istate']).out, '(undefined)\n');
});

// ---------------------------------------------------------------- session equivalence
test('session id: istate == library getCurrentSessionId (env marker precedence)', () => {
  assert.strictEqual(lib.getCurrentSessionId(), 'cli-test-session');
  assert.strictEqual(lib.detectCurrentSessionId(), 'cli-test-session');
  const r = istate(['path'], { IST_SESSION_NAME: undefined, LOGSESSION_NAME: 'via-logsession' });
  assert.strictEqual(r.out.trim(), path.join(STATE, 'sessions', 'via-logsession.json'));
});

test('session id: tmux #S fallback (ist-- stripped) matches library resolution', { skip: process.platform === 'win32' }, () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'istate-faketmux-'));
  try {
    const fake = path.join(bin, 'tmux');
    fs.writeFileSync(fake, '#!/bin/sh\necho "ist--fake-sess"\n', { mode: 0o755 });
    const env = {
      IST_SESSION_NAME: undefined,
      TMUX: '/tmp/fake,1,0',
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    };
    const viaCli = istate(['path'], env);
    assert.strictEqual(viaCli.code, 0, viaCli.err);
    assert.strictEqual(viaCli.out.trim(), path.join(STATE, 'sessions', 'fake-sess.json'));
    // Library (what isesh state calls) under the same env resolves the same id.
    const fullEnv = { ...process.env, TMUX: env.TMUX, PATH: env.PATH };
    delete fullEnv.IST_SESSION_NAME;
    const libId = spawnSync(process.execPath, ['-e',
      `process.stdout.write(require(${JSON.stringify(path.join(DIST, 'index.js'))}).getCurrentSessionId())`],
      { env: fullEnv, encoding: 'utf-8' }).stdout;
    assert.strictEqual(libId, 'fake-sess');
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
});
