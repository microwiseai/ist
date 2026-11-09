import { describe, it, expect } from 'vitest';
import { homedir, tmpdir, userInfo } from 'os';
import { join } from 'path';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'fs';
import { SessionStrategy, __resetStaleSweep } from '../strategies/session.js';

/**
 * Tests must not change real operating state: the stale inline-profile sweep run
 * by `new SessionStrategy()` deletes old `sbot-tmp-*.md` from `~/.ist/profiles`.
 * vitest.config.ts runs every worker with HOME = a mkdtemp folder; this checks
 * it, and that the sweep acts there — never on the real profiles folder.
 */
describe('test HOME isolation', () => {
  const realHome = userInfo().homedir; // from passwd, ignores $HOME

  it('homedir() is the per-run temp HOME, not the real home', () => {
    expect(process.env.SBOT_TEST_HOME).toBeTruthy();
    expect(homedir()).toBe(process.env.SBOT_TEST_HOME);
    expect(homedir().startsWith(tmpdir())).toBe(true);
    expect(homedir()).not.toBe(realHome);
  });

  it('the stale-profile sweep of new SessionStrategy() works in the temp HOME only', () => {
    // Guard first: never create or delete anything unless HOME is isolated.
    if (homedir() === realHome || !homedir().startsWith(tmpdir())) throw new Error('HOME not isolated');
    const dir = join(homedir(), '.ist', 'profiles');
    mkdirSync(dir, { recursive: true });
    const stale = join(dir, 'sbot-tmp-isolation-probe.md');
    writeFileSync(stale, 'x');
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(stale, old, old);

    __resetStaleSweep();
    new SessionStrategy({ idleStopMs: 0 });

    // Swept in the temp HOME → the sweep's folder is the temp one, not the real one.
    expect(existsSync(stale)).toBe(false);
  });
});
