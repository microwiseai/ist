/**
 * Regression guard: `isesh state chain` (profile-inheritance state merge) is
 * retired. The subcommand must be rejected like any unknown subcommand, and the
 * profile-chain public API must no longer be exported.
 *
 * Isolation: HOME is redirected to a fresh temp dir BEFORE requiring the built
 * modules. Build first: npm run build
 */

const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sesh-chain-retired-'));
process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;
process.env.IST_SESSION_NAME = 'chain-retired-session';

const test = require('node:test');
const assert = require('node:assert');

const { handleState } = require('../dist/commands.js');
const stateIndex = require('../dist/index.js');

test.after(() => {
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
});

function captureStderr(fn) {
  const orig = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));
  try {
    return { result: fn(), stderr: lines.join('\n') };
  } finally {
    console.error = orig;
  }
}

test('`state chain` is rejected with usage (exit 1), like an unknown subcommand', () => {
  const { result, stderr } = captureStderr(() =>
    handleState('chain', undefined, undefined, { verbose: false, scope: 'session' })
  );
  assert.strictEqual(result, 1);
  assert.match(stderr, /Usage: isesh state </);
  assert.doesNotMatch(stderr, /chain/, 'usage must not advertise chain');
});

test('`state chain --scope profile` is rejected too', () => {
  const { result } = captureStderr(() =>
    handleState('chain', undefined, undefined, {
      verbose: false,
      scope: 'profile',
      profile: 'p1',
    })
  );
  assert.strictEqual(result, 1);
});

test('profile-chain public API is no longer exported', () => {
  for (const name of ['resolveProfileChain', 'getProfileChain', 'ChainedState']) {
    assert.strictEqual(stateIndex[name], undefined, `${name} must not be exported`);
  }
  assert.strictEqual(
    fs.existsSync(path.join(__dirname, '..', 'src', 'profile-chain.ts')),
    false,
    'src/profile-chain.ts must be gone'
  );
});
