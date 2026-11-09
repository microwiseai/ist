/**
 * Test HOME isolation (win-dev rule): every test file runs with HOME/USERPROFILE pointing at its
 * own mkdtemp dir, so nothing can read or write the real ~/.ist (or anything under the real home).
 * Deleted afterwards with the guarded removeTmp (only <os.tmpdir()>/hx-session-*).
 */
import { afterAll } from 'vitest';
import { makeTmp, removeTmp } from './tmp';

const PREFIX = 'hx-session-';
const home = makeTmp(PREFIX);
process.env.HOME = home;
process.env.USERPROFILE = home;

afterAll(() => {
  removeTmp(home, PREFIX);
});
