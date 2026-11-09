/**
 * Gate (5) — error semantics of renameTmuxSession must not change across the tmux-dip migration.
 *
 * The SAME scenario driver feeds both execution seams: legacy `child_process.execSync` (shell
 * string) and the backend's `runArgv` (argv). So this file runs unchanged against the legacy
 * session.ts (23e0907) and the migrated one (c1410b5+); it was verified green on both.
 *
 * Each tmux call is step 0 (has-session), step 1 (rename-session). A scenario says which step
 * fails and how. Expected renameSession result is identical before/after:
 *   success:true (config rename always proceeds), tmux:false on any failure, no throw.
 * Timeout: neither legacy (execSync) nor backend (execFile) set a tmux timeout — unchanged; a
 * timeout-shaped failure (killed/SIGTERM) is covered as just another failure.
 */
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { removeTmp, resetTmp } from '../test/tmp';
import * as fs from 'fs';
import * as path from 'path';

const TMP_PREFIX = 'sesh-errors-rename-';
const TEST_DIR = await vi.hoisted(async () => (await import('../test/tmp')).makeTmp('sesh-errors-rename-'));

vi.mock('@ist/sesh-core', () => ({
  IST_BASE: TEST_DIR,
  SETTABLE_CONFIG_FIELDS: [],
  getLogsDir: () => path.join(TEST_DIR, 'logs'),
  getSessionConfigPath: (name: string) => path.join(TEST_DIR, 'configs', `${name}.json`),
  getSessionPromptsDir: (name: string) => path.join(TEST_DIR, 'prompts', name),
  getSessionLogsDir: (name: string) => path.join(TEST_DIR, 'logs', name),
  ok: <T>(data: T) => ({ success: true as const, data }),
  err: (error: string) => ({ success: false as const, error }),
}));

type Failure = { step: number; error: () => Error };
const drv = vi.hoisted(() => ({ failure: null as null | { step: number; error: () => Error }, step: 0 }));

/** One tmux invocation: throws/rejects when the scenario says this step fails. */
function nextStep(): void {
  const i = drv.step++;
  if (drv.failure && drv.failure.step === i) throw drv.failure.error();
}

// Legacy seam: execSync(shellString)
vi.mock('child_process', async (orig) => ({
  ...(await orig<object>()),
  execSync: vi.fn(() => {
    nextStep();
    return '';
  }),
}));
// Migrated seam: backend runArgv (real TmuxBackend on linux)
vi.mock('@ist/terminal-backend', async (orig) => {
  const real = await orig<typeof import('@ist/terminal-backend')>();
  const runArgv = async () => {
    nextStep();
    return { stdout: '', stderr: '' };
  };
  return {
    ...real,
    pickBackend: (o: Parameters<typeof real.pickBackend>[0] = {}) =>
      real.pickBackend({ ...o, platform: 'linux', tmux: { ...o.tmux, exec: { runArgv } } }),
  };
});

import { renameSession } from './session';

const exitErr = (stderr: string, code = 1) =>
  Object.assign(new Error(`Command failed: tmux\n${stderr}`), { status: code, code, stderr });

const SCENARIOS: Record<string, { failure: Failure | null; tmux: boolean }> = {
  'live session, rename ok': { failure: null, tmux: true },
  'no such session (has-session exit 1)': {
    failure: { step: 0, error: () => exitErr("can't find session: =ist--old") },
    tmux: false,
  },
  'no tmux server': {
    failure: { step: 0, error: () => exitErr('no server running on /tmp/tmux-1000/default') },
    tmux: false,
  },
  'tmux binary missing (ENOENT / sh 127)': {
    failure: { step: 0, error: () => Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT', status: 127 }) },
    tmux: false,
  },
  'rename-session fails (duplicate)': {
    failure: { step: 1, error: () => exitErr('duplicate session: ist--new') },
    tmux: false,
  },
  'timeout-shaped failure (killed, SIGTERM)': {
    failure: { step: 0, error: () => Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }) },
    tmux: false,
  },
};

describe('renameTmuxSession error semantics (gate 5, before == after)', () => {
  beforeEach(() => {
    resetTmp(TEST_DIR, TMP_PREFIX);
    fs.mkdirSync(path.join(TEST_DIR, 'configs'), { recursive: true });
    fs.writeFileSync(path.join(TEST_DIR, 'configs', 'old.json'), JSON.stringify({ name: 'old' }));
    drv.step = 0;
  });

  for (const [name, sc] of Object.entries(SCENARIOS)) {
    it(name, async () => {
      drv.failure = sc.failure;
      const r = await renameSession('old', 'new');
      expect(r.success).toBe(true);
      expect(r.success && r.data.config).toBe(true);
      expect(r.success && r.data.tmux).toBe(sc.tmux);
      // has-session failure short-circuits: rename-session is never attempted.
      expect(drv.step).toBe(sc.failure?.step === 0 ? 1 : 2);
    });
  }
});

afterAll(() => {
  removeTmp(TEST_DIR, TMP_PREFIX);
});
