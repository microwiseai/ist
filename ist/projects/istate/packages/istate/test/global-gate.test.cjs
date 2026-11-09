/**
 * Unit tests for the GLOBAL-write intent gate + fallback preservation.
 *
 * Runner: Node built-in test runner (`node --test`) — no extra deps.
 * Isolation: HOME is redirected to a fresh temp dir BEFORE requiring the built
 * modules, so the local paths module computes IST_BASE under the temp dir. The
 * real ~/.ist/state/global.json is NEVER touched.
 *
 * Build first:  npm run build
 * Run:          node --test test/
 */

const os = require('os');
const fs = require('fs');
const path = require('path');

// --- Isolation: must happen BEFORE requiring modules that read os.homedir() ---
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'istate-gate-'));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME; // win32 safety
process.env.IST_SESSION_NAME = 'gate-test-session';
delete process.env.IST_PROFILE;
delete process.env.LOGSESSION_PROFILE;
delete process.env.LOGSESSION_NAME;
delete process.env.UCL_SESSION_ID;

const test = require('node:test');
const assert = require('node:assert');

// Now safe to load built modules (they resolve paths under TMP_HOME).
const { handleState } = require('../dist/commands.js');
const {
  getStateWithFallback,
  setState,
} = require('../dist/state.js');
const {
  getGlobalStatePath,
  getSessionStatePath,
} = require('../dist/paths.js');

const GLOBAL_PATH = getGlobalStatePath();
const SESSION_PATH = getSessionStatePath('gate-test-session');

// Guardrail: the resolved paths must be inside our temp HOME, never the real one.
assert.ok(
  GLOBAL_PATH.startsWith(TMP_HOME),
  `SAFETY: global path escaped temp HOME: ${GLOBAL_PATH}`
);

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

const baseOpts = { verbose: false };

test.after(() => {
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
});

test('no-flag set writes to SESSION scope, not global', () => {
  const code = handleState('set', 'note1', 'hello', { ...baseOpts });
  assert.strictEqual(code, 0, 'default set should succeed');
  const session = readJson(SESSION_PATH);
  assert.ok(session && session.note1 === 'hello', 'value must land in session state');
  const global = readJson(GLOBAL_PATH);
  assert.ok(!global || global.note1 === undefined, 'value must NOT land in global state');
});

test('--scope global with NO intent flags is refused (non-zero, file untouched)', () => {
  const before = readJson(GLOBAL_PATH);
  const code = handleState('set', 'gk1', 'v', { ...baseOpts, scope: 'global' });
  assert.strictEqual(code, 1, 'global set without flags must be refused');
  const after = readJson(GLOBAL_PATH);
  assert.deepStrictEqual(after, before, 'global.json must be unchanged on refusal');
  assert.ok(!after || after.gk1 === undefined, 'key must not exist after refusal');
});

test('--scope global with --allow-global ONLY is refused', () => {
  const code = handleState('set', 'gk2', 'v', {
    ...baseOpts,
    scope: 'global',
    allowGlobal: true,
  });
  assert.strictEqual(code, 1, 'allow-global without reason must be refused');
  const after = readJson(GLOBAL_PATH);
  assert.ok(!after || after.gk2 === undefined, 'key must not be written');
});

test('--scope global with --reason ONLY is refused', () => {
  const code = handleState('set', 'gk3', 'v', {
    ...baseOpts,
    scope: 'global',
    reason: 'because',
  });
  assert.strictEqual(code, 1, 'reason without allow-global must be refused');
  const after = readJson(GLOBAL_PATH);
  assert.ok(!after || after.gk3 === undefined, 'key must not be written');
});

test('--scope global with whitespace-only --reason is refused (M1)', () => {
  const code = handleState('set', 'gk4', 'v', {
    ...baseOpts,
    scope: 'global',
    allowGlobal: true,
    reason: '   ',
  });
  assert.strictEqual(code, 1, 'whitespace-only reason must be refused');
  const after = readJson(GLOBAL_PATH);
  assert.ok(!after || after.gk4 === undefined, 'key must not be written');
});

test('--scope global with BOTH flags succeeds and writes to global.json', () => {
  const code = handleState('set', 'contract-key', 'shared-value', {
    ...baseOpts,
    scope: 'global',
    allowGlobal: true,
    reason: 'updating shared contract key',
  });
  assert.strictEqual(code, 0, 'global set with both flags must succeed');
  const after = readJson(GLOBAL_PATH);
  assert.ok(after && after['contract-key'] === 'shared-value', 'value must be in global.json');
  // Conservative audit: no schema pollution — only the intended key is stored.
  assert.strictEqual(after.__reason, undefined, 'no audit meta key should pollute global');
  assert.strictEqual(after.__setBy, undefined, 'no audit meta key should pollute global');
});

test('getStateWithFallback still reads global values (fallback preserved)', () => {
  // Seed a global-only key directly (bypassing CLI gate) to simulate an
  // existing shared contract key. This is the read-path we must NOT break.
  setState('shared-only', 'from-global', 'global');
  const val = getStateWithFallback('shared-only');
  assert.strictEqual(val, 'from-global', 'fallback session->profile->global must still resolve global');
});
