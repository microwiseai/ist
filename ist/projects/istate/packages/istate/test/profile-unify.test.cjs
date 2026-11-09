/**
 * Unit tests for the PROFILE-scope single-file store unification.
 *
 * Regression guard for the split-store bug: `set/get/list/path --scope profile`
 * (via getProfileStatePath -> profiles/<p>.json) and the profile-state loader
 * (via loadProfileState) used to read DIFFERENT stores. They must now agree.
 *
 * Runner: Node built-in test runner (`node --test`) — no extra deps.
 * Isolation: HOME is redirected to a fresh temp dir BEFORE requiring the built
 * modules, so the local paths module computes IST_BASE under the temp dir. The
 * real ~/.ist/state is NEVER touched.
 *
 * Build first:  npm run build
 * Run:          node --test test/
 */

const os = require('os');
const fs = require('fs');
const path = require('path');

// --- Isolation: must happen BEFORE requiring modules that read os.homedir() ---
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sesh-profile-unify-'));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME; // win32 safety
process.env.IST_SESSION_NAME = 'profile-test-session';
delete process.env.IST_PROFILE;
delete process.env.LOGSESSION_PROFILE;
delete process.env.LOGSESSION_NAME;
delete process.env.UCL_SESSION_ID;

const test = require('node:test');
const assert = require('node:assert');

// Now safe to load built modules (they resolve paths under TMP_HOME).
const { handleState } = require('../dist/commands.js');
const {
  loadProfileState,
  hasProfileState,
  listProfilesWithState,
} = require('../dist/profile-state.js');
const { getNamespaceStatePath } = require('../dist/paths.js');

const PROFILE = 'p1';
const PROFILE_FILE = getNamespaceStatePath(PROFILE); // canonical (0.6.0)

// Guardrail: resolved path must be inside our temp HOME, never the real one.
assert.ok(
  PROFILE_FILE.startsWith(TMP_HOME),
  `SAFETY: profile path escaped temp HOME: ${PROFILE_FILE}`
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

test('set --scope profile writes to the single canonical file namespaces/<p>.json', () => {
  const code = handleState('set', 'greeting', 'hello', {
    ...baseOpts,
    scope: 'profile',
    profile: PROFILE,
  });
  assert.strictEqual(code, 0, 'profile set should succeed');
  const store = readJson(PROFILE_FILE);
  assert.ok(store && store.greeting === 'hello', 'value must land in namespaces/p1.json');
});

test('no per-profile DIRECTORY is created (old layout is gone)', () => {
  const oldDir = path.join(TMP_HOME, '.ist', 'state', 'profiles', PROFILE);
  assert.strictEqual(
    fs.existsSync(oldDir),
    false,
    'the legacy profiles/<p>/ directory must NOT exist'
  );
});

test('loadProfileState reads the SAME store set wrote', () => {
  // loadProfileState is the profile-state loader used by profile-scope reads.
  const loaded = loadProfileState(PROFILE);
  assert.strictEqual(
    loaded.greeting,
    'hello',
    'the profile-state loader must see the value written by the CRUD path'
  );
});

test('get --scope profile returns the value', () => {
  const code = handleState('get', 'greeting', undefined, {
    ...baseOpts,
    scope: 'profile',
    profile: PROFILE,
  });
  assert.strictEqual(code, 0, 'profile get should succeed');
});

test('hasProfileState / listProfilesWithState reflect the single-file store', () => {
  assert.strictEqual(hasProfileState(PROFILE), true, 'hasProfileState must be true');
  assert.ok(
    listProfilesWithState().includes(PROFILE),
    'listProfilesWithState must include the profile (suffix stripped)'
  );
});

test('delete --scope profile removes from the same store; loader agrees', () => {
  const code = handleState('delete', 'greeting', undefined, {
    ...baseOpts,
    scope: 'profile',
    profile: PROFILE,
  });
  assert.strictEqual(code, 0, 'profile delete should succeed');
  const store = readJson(PROFILE_FILE);
  assert.ok(!store || store.greeting === undefined, 'key must be gone from the file');
  assert.strictEqual(
    loadProfileState(PROFILE).greeting,
    undefined,
    'the profile-state loader must also see the deletion'
  );
});
