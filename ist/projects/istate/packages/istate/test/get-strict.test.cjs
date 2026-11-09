/**
 * `istate get --strict / --json`: the fail-closed contract.
 *   0 = found (stdout = value) | 2 = not found (no file / no key / null|"") | 1 = read/parse error.
 * Default `get` (no flag) keeps the legacy "(undefined)" + exit 0 behaviour.
 *
 * Isolation: HOME -> fresh temp dir. Real ~/.ist/state is never touched.
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'istate-get-strict-'));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;
process.env.IST_SESSION_NAME = 'strict-sess';
for (const k of [
  'IST_PROFILE', 'LOGSESSION_PROFILE', 'LOGSESSION_NAME', 'UCL_SESSION_ID',
  'IST_STATE_NAMESPACE', 'TMUX', 'TMUX_PANE',
]) delete process.env[k];

const test = require('node:test');
const assert = require('node:assert');

const DIST = path.join(__dirname, '..', 'dist');
const CLI = path.join(DIST, 'cli.js');
const lib = require(path.join(DIST, 'index.js'));
const STATE = path.join(TMP_HOME, '.ist', 'state');
const SESS_FILE = path.join(STATE, 'sessions', 'strict-sess.json');

function istate(args, envOverrides = {}) {
  const env = { ...process.env, ...envOverrides };
  for (const [k, v] of Object.entries(envOverrides)) if (v === undefined) delete env[k];
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf-8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function writeRaw(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function reset() { fs.rmSync(STATE, { recursive: true, force: true }); }

test.after(() => fs.rmSync(TMP_HOME, { recursive: true, force: true }));

test('legacy default unchanged: missing key -> "(undefined)" exit 0, corrupt file too', () => {
  reset();
  assert.deepStrictEqual(istate(['get', 'k']), { code: 0, out: '(undefined)\n', err: '' });
  writeRaw(SESS_FILE, '{not json');
  assert.deepStrictEqual(istate(['get', 'k']), { code: 0, out: '(undefined)\n', err: '' });
});

test('--strict: found -> exit 0, stdout = value (strings raw, objects pretty JSON, 0/false found)', () => {
  reset();
  writeRaw(SESS_FILE, JSON.stringify({ s: 'hello', o: { a: 1 }, z: 0, f: false }));
  assert.deepStrictEqual(istate(['get', 's', '--strict']), { code: 0, out: 'hello\n', err: '' });
  assert.deepStrictEqual(istate(['get', 'o', '--strict']), { code: 0, out: '{\n  "a": 1\n}\n', err: '' });
  assert.deepStrictEqual(istate(['get', 'z', '--strict']), { code: 0, out: '0\n', err: '' });
  assert.deepStrictEqual(istate(['get', 'f', '--strict']), { code: 0, out: 'false\n', err: '' });
});

test('--strict: not found -> exit 2, empty stdout (no file / no key / null / "")', () => {
  reset();
  assert.deepStrictEqual(istate(['get', 'k', '--strict']), { code: 2, out: '', err: '' });
  writeRaw(SESS_FILE, JSON.stringify({ other: 1, n: null, e: '' }));
  assert.deepStrictEqual(istate(['get', 'k', '--strict']), { code: 2, out: '', err: '' });
  assert.deepStrictEqual(istate(['get', 'n', '--strict']), { code: 2, out: '', err: '' });
  assert.deepStrictEqual(istate(['get', 'e', '--strict']), { code: 2, out: '', err: '' });
});

test('--strict: unreadable / corrupt / non-object -> exit 1, reason on stderr', () => {
  for (const content of ['{not json', '', '[1,2]', 'null', '42']) {
    reset();
    writeRaw(SESS_FILE, content);
    const r = istate(['get', 'k', '--strict']);
    assert.strictEqual(r.code, 1, `content=${JSON.stringify(content)}`);
    assert.strictEqual(r.out, '');
    assert.match(r.err, /^Error: (invalid JSON in|not a JSON object)/);
    assert.ok(r.err.includes(SESS_FILE));
  }
  // A directory where the file should be (EISDIR) is a read failure, not "missing".
  reset();
  fs.mkdirSync(SESS_FILE, { recursive: true });
  const r = istate(['get', 'k', '--strict']);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /cannot read .*EISDIR/);
});

test('--strict: EACCES is an error (skipped as root / win32)', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  reset();
  writeRaw(SESS_FILE, JSON.stringify({ k: 'v' }));
  fs.chmodSync(SESS_FILE, 0o000);
  try {
    const r = istate(['get', 'k', '--strict']);
    assert.strictEqual(r.code, 1);
    assert.match(r.err, /cannot read .*EACCES/);
  } finally {
    fs.chmodSync(SESS_FILE, 0o600);
  }
});

test('--json (implies strict): one JSON line per outcome, same exit codes', () => {
  reset();
  const j = (args) => { const r = istate(args); return { code: r.code, body: JSON.parse(r.out) }; };
  assert.deepStrictEqual(j(['get', 'k', '--json']), { code: 2, body: { found: false, reason: 'no-file' } });
  writeRaw(SESS_FILE, JSON.stringify({ k: { a: [1] }, n: null, e: '' }));
  assert.deepStrictEqual(j(['get', 'k', '--json']), { code: 0, body: { found: true, value: { a: [1] } } });
  assert.deepStrictEqual(j(['get', 'x', '--json']), { code: 2, body: { found: false, reason: 'no-key' } });
  assert.deepStrictEqual(j(['get', 'n', '--json']), { code: 2, body: { found: false, reason: 'empty', value: null } });
  assert.deepStrictEqual(j(['get', 'e', '--json']), { code: 2, body: { found: false, reason: 'empty', value: '' } });
  assert.strictEqual(istate(['get', 'k', '--json']).out.split('\n').length, 2, 'single line + newline');
  writeRaw(SESS_FILE, '{bad');
  const r = istate(['get', 'k', '--json']);
  assert.strictEqual(r.code, 1);
  const body = JSON.parse(r.out);
  assert.strictEqual(body.found, false);
  assert.match(body.error, /invalid JSON/);
  assert.match(r.err, /^Error: invalid JSON/);
});

test('--strict across scopes: global / namespace (incl. legacy profiles/ fallback)', () => {
  reset();
  assert.strictEqual(istate(['get', 'g', '--strict', '--scope', 'global']).code, 2);
  writeRaw(path.join(STATE, 'global.json'), JSON.stringify({ g: 'G' }));
  assert.deepStrictEqual(istate(['get', 'g', '--strict', '--scope', 'global']), { code: 0, out: 'G\n', err: '' });
  writeRaw(path.join(STATE, 'profiles', 'p1.json'), JSON.stringify({ k: 'legacy' }));
  assert.deepStrictEqual(
    istate(['get', 'k', '--strict', '--scope', 'namespace', '--namespace', 'p1']),
    { code: 0, out: 'legacy\n', err: '' }
  );
  writeRaw(path.join(STATE, 'namespaces', 'p2.json'), '{bad');
  assert.strictEqual(istate(['get', 'k', '--strict', '--scope', 'namespace', '--namespace', 'p2']).code, 1);
});

test('--strict: usage / session / namespace errors stay exit 1', () => {
  reset();
  assert.strictEqual(istate(['get', '--strict']).code, 1);
  assert.strictEqual(istate(['get', 'k', '--strict', '--scope', 'namespace']).code, 1);
  const r = istate(['get', 'k', '--strict'], { IST_SESSION_NAME: undefined });
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /No current session detected/);
});

test('help documents --strict / --json and the exit codes', () => {
  const r = istate(['get', '--help']);
  assert.strictEqual(r.code, 0);
  for (const s of ['--strict', '--json', '0  found', '2  not found', '1  error']) assert.ok(r.out.includes(s), s);
});

test('library: lookupState / lookupStateWithFallback are fail-closed', () => {
  reset();
  assert.deepStrictEqual(lib.lookupState('k', 'session', 'strict-sess'), { status: 'missing', reason: 'no-file' });
  writeRaw(path.join(STATE, 'global.json'), JSON.stringify({ k: 'G' }));
  assert.deepStrictEqual(lib.lookupStateWithFallback('k', 'strict-sess'), { status: 'found', value: 'G' });
  // A corrupt session file BEFORE the global hit must surface as an error, not be skipped.
  writeRaw(SESS_FILE, '{bad');
  assert.strictEqual(lib.lookupStateWithFallback('k', 'strict-sess').status, 'error');
  // handleState fallback path (no --scope; isesh-style) with strict.
  const errs = []; const oe = console.error; console.error = (m) => errs.push(String(m));
  try {
    assert.strictEqual(lib.handleState('get', 'k', undefined, { verbose: false, strict: true }), 1);
  } finally { console.error = oe; }
  assert.match(errs.join('\n'), /invalid JSON/);
});
