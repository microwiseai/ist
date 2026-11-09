/**
 * Stream H (owner ruling #1) — istate (formerly sesh-state) current-session GOLDEN / characterization.
 *
 * Locks the byte-identity of `getCurrentSessionId()` on Linux so the env-marker migration is
 * non-destructive (D2 golden gate). istate has no test runner, so this is a dependency-free
 * Node assertion script run against the built dist:  `node golden/currentsession.golden.cjs`
 *
 * Asserts:
 *   A. IST_SESSION_NAME env marker is PRIMARY (owner SSOT).
 *   B. Marker absent + inside tmux → value is BYTE-IDENTICAL to the legacy
 *      `tmux display-message -p "#S"` (with the `ist--` prefix stripped) — the pre-migration
 *      behavior, unchanged. (Skips gracefully if not run inside tmux.)
 *   C. No markers + not in tmux (the win32-shaped path) → 'default'.
 */
const assert = require('node:assert');
const { execSync } = require('node:child_process');
const { getCurrentSessionId } = require('../dist/state.js');

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log('PASS', name);
  } catch (e) {
    failures++;
    console.error('FAIL', name, '-', e.message);
  }
}

const saved = {
  IST_SESSION_NAME: process.env.IST_SESSION_NAME,
  LOGSESSION_NAME: process.env.LOGSESSION_NAME,
  UCL_SESSION_ID: process.env.UCL_SESSION_ID,
  TMUX: process.env.TMUX,
};
function resetMarkers() {
  delete process.env.IST_SESSION_NAME;
  delete process.env.LOGSESSION_NAME;
  delete process.env.UCL_SESSION_ID;
}
function restore() {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

check('A: IST_SESSION_NAME marker is primary (SSOT)', () => {
  resetMarkers();
  process.env.IST_SESSION_NAME = 'golden-foo';
  assert.strictEqual(getCurrentSessionId(), 'golden-foo');
});

check('B: marker absent + in tmux → byte-identical to stripped `tmux display-message #S`', () => {
  if (!saved.TMUX) {
    console.log('   (skip: not running inside tmux)');
    return;
  }
  resetMarkers();
  process.env.TMUX = saved.TMUX;
  const raw = execSync('tmux display-message -p "#S"', { encoding: 'utf-8' }).trim();
  const expected = raw.startsWith('ist--') ? raw.slice(5) : raw;
  assert.strictEqual(getCurrentSessionId(), expected);
});

check('C: no markers + no tmux → "default" (win32-shaped path)', () => {
  resetMarkers();
  delete process.env.TMUX;
  assert.strictEqual(getCurrentSessionId(), 'default');
});

restore();
if (failures) {
  console.error(`\nGOLDEN FAILED: ${failures} failure(s)`);
  process.exit(1);
}
console.log('\nGOLDEN OK');
