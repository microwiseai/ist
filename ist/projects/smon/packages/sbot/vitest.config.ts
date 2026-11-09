import { defineConfig } from 'vitest/config';
import { mkdtempSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * Tests never touch the real home: every worker runs with HOME = a fresh mkdtemp
 * folder (one per run, kept — no deletion in tests). os.homedir() follows HOME,
 * so SessionStrategy's stale inline-profile sweep (`~/.ist/profiles`) and every
 * other `~/.ist/...` path resolve inside it. Asserted by
 * src/__tests__/test-home-isolation.test.ts.
 */
const testHome = mkdtempSync(join(tmpdir(), 'sbot-test-home-'));
mkdirSync(join(testHome, '.ist', 'profiles'), { recursive: true });
console.log(`[vitest] test HOME (kept): ${testHome}`);

export default defineConfig({
  test: {
    env: { HOME: testHome, SBOT_TEST_HOME: testHome },
  },
});
