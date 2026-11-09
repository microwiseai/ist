/**
 * Golden lock (tmux-dip campaign). Phase 1 (commit 23e0907) recorded the exact tmux command
 * strings the LEGACY Linux branch of renameTmuxSession handed to the shell (`LEGACY` below).
 * Phase 2 (now): renameTmuxSession runs through @ist/terminal-backend. The REAL pickBackend /
 * TmuxBackend is used with a recording runArgv, and each recorded argv must equal what a REAL
 * bash produced from the legacy string (byte-identical; `2>/dev/null` was a redirect, not an arg).
 */
import { execFileSync } from 'child_process';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { removeTmp, resetTmp } from '../test/tmp';
import * as fs from 'fs';
import * as path from 'path';

const TMP_PREFIX = 'sesh-golden-rename-';
const TEST_DIR = await vi.hoisted(async () => (await import('../test/tmp')).makeTmp('sesh-golden-rename-'));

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

// Recording executor injected into the real TmuxBackend (the only test seam: runArgv).
const runArgv = vi.hoisted(() => vi.fn());
vi.mock('@ist/terminal-backend', async (orig) => {
  const real = await orig<typeof import('@ist/terminal-backend')>();
  return {
    ...real,
    pickBackend: (o: Parameters<typeof real.pickBackend>[0] = {}) =>
      real.pickBackend({ ...o, platform: 'linux', tmux: { ...o.tmux, exec: { runArgv } } }),
  };
});

/** Real-bash oracle (as terminal-backend legacyArgv.testutil): the argv a legacy string produced. */
function legacyArgv(command: string): string[] {
  const out = execFileSync('bash', ['-c', `printf '%s\\0' ${command}`], { encoding: 'utf-8' });
  const parts = out.split('\0');
  parts.pop();
  return parts;
}

import { renameSession } from './session';

/** Legacy command strings, per (old, new) case. */
export const LEGACY: Record<string, { live: string[]; dead: string[] }> = {
  'old-session>new-session': {
    live: [
      'tmux has-session -t =ist--old-session 2>/dev/null',
      'tmux rename-session -t =ist--old-session ist--new-session',
    ],
    dead: ['tmux has-session -t =ist--old-session 2>/dev/null'],
  },
  'a.b_c-1>X.y_2': {
    live: ['tmux has-session -t =ist--a.b_c-1 2>/dev/null', 'tmux rename-session -t =ist--a.b_c-1 ist--X.y_2'],
    dead: ['tmux has-session -t =ist--a.b_c-1 2>/dev/null'],
  },
};

function seed(name: string) {
  resetTmp(TEST_DIR, TMP_PREFIX);
  fs.mkdirSync(path.join(TEST_DIR, 'configs'), { recursive: true });
  fs.writeFileSync(path.join(TEST_DIR, 'configs', `${name}.json`), JSON.stringify({ name }));
}

describe('renameTmuxSession argv == legacy golden (Linux)', () => {
  beforeEach(() => {
    runArgv.mockReset();
  });
  const recorded = () => runArgv.mock.calls.map((c) => [c[0], ...c[1]]);

  it('oracle sanity: explicit argv for the canonical case', () => {
    expect(LEGACY['old-session>new-session'].live.map(legacyArgv)).toEqual([
      ['tmux', 'has-session', '-t', '=ist--old-session'],
      ['tmux', 'rename-session', '-t', '=ist--old-session', 'ist--new-session'],
    ]);
  });

  for (const [key, exp] of Object.entries(LEGACY)) {
    const [oldName, newName] = key.split('>');
    it(`live session: ${key}`, async () => {
      seed(oldName);
      runArgv.mockResolvedValue({ stdout: '', stderr: '' });
      const r = await renameSession(oldName, newName);
      expect(r.success && r.data.tmux).toBe(true);
      expect(recorded()).toEqual(exp.live.map(legacyArgv));
    });
    it(`no session: ${key}`, async () => {
      seed(oldName);
      runArgv.mockRejectedValue(Object.assign(new Error('Command failed: tmux has-session'), { code: 1 }));
      const r = await renameSession(oldName, newName);
      expect(r.success && r.data.tmux).toBe(false);
      expect(recorded()).toEqual(exp.dead.map(legacyArgv));
    });
  }
});

// Gate (4): backend 0.4.0 intentional changes. Legacy ran these through /bin/sh (injection /
// $VAR expansion). Now: control operators / $() / backticks → ShellSyntaxError before any tmux
// call (caught → tmux:false, config rename still proceeds); $VAR is delivered literally.
describe('renameTmuxSession with shell-syntax names (backend 0.4.0 intentional change)', () => {
  beforeEach(() => {
    runArgv.mockReset();
    runArgv.mockResolvedValue({ stdout: '', stderr: '' });
  });

  for (const bad of ['x;touch-pwned', 'a$(id)', 'a|b', 'a`id`']) {
    it(`rejects ${JSON.stringify(bad)} without running tmux`, async () => {
      seed('old-session');
      const r = await renameSession('old-session', bad);
      expect(r.success && r.data.config).toBe(true);
      expect(r.success && r.data.tmux).toBe(false);
      // has-session on the (valid) old name ran; the rename itself never reached tmux.
      expect(runArgv.mock.calls.map((c) => c[1][0])).toEqual(['has-session']);
    });
  }

  it('$VAR is passed literally (no expansion)', async () => {
    seed('old-session');
    const r = await renameSession('old-session', 'n$HOME');
    expect(r.success && r.data.tmux).toBe(true);
    expect(runArgv.mock.calls[1][1]).toEqual(['rename-session', '-t', '=ist--old-session', 'ist--n$HOME']);
  });
});

afterAll(() => {
  removeTmp(TEST_DIR, TMP_PREFIX);
});
