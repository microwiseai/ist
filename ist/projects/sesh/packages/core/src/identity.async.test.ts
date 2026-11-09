/**
 * getCurrentSessionIdAsync (tmux-dip): same scenarios as the pre-migration lock of the removed sync
 * form (identity.golden.test.ts, 36443c5 — deleted in 0.6.0, covered 1:1 here) must give the same
 * result through @ist/terminal-backend.
 * Real pickBackend/TmuxBackend (linux) with a recording runArgv.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';

const runArgv = vi.hoisted(() => vi.fn());
const picked = vi.hoisted(() => [] as unknown[]);
vi.mock('@ist/terminal-backend', async (orig) => {
  const real = await orig<typeof import('@ist/terminal-backend')>();
  return {
    ...real,
    pickBackend: (o: Parameters<typeof real.pickBackend>[0] = {}) => {
      picked.push(o);
      return real.pickBackend({ ...o, platform: 'linux', tmux: { ...o.tmux, exec: { runArgv } } });
    },
  };
});

import { getCurrentSessionIdAsync } from './identity';

const LEGACY_CMD = 'tmux display-message -p "#S"';
const KEYS = ['IST_SESSION_NAME', 'LOGSESSION_NAME', 'UCL_SESSION_ID', 'TMUX'];

function legacyArgv(command: string): string[] {
  const out = execFileSync('bash', ['-c', `printf '%s\\0' ${command}`], { encoding: 'utf-8' });
  const parts = out.split('\0');
  parts.pop();
  return parts;
}
const recorded = () => runArgv.mock.calls.map((c) => [c[0], ...c[1]]);

describe('getCurrentSessionIdAsync == legacy sync semantics', () => {
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    process.env.TMUX = '/tmp/tmux-1000/default,1,0';
    runArgv.mockReset();
    picked.length = 0;
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('argv golden (byte-identical to legacy) + timeout 2000 passed to the executor', async () => {
    runArgv.mockResolvedValue({ stdout: 'ist--me\n', stderr: '' });
    expect(await getCurrentSessionIdAsync()).toBe('me');
    expect(recorded()).toEqual([legacyArgv(LEGACY_CMD)]);
    expect(runArgv.mock.calls[0][2]).toMatchObject({ timeoutMs: 2000 });
    expect(picked[0]).toEqual({ tmux: { timeoutMs: 2000 }, conpty: { autoStartDaemon: false } });
  });

  it('non-ist name is returned as-is', async () => {
    runArgv.mockResolvedValue({ stdout: 'plain\n', stderr: '' });
    expect(await getCurrentSessionIdAsync()).toBe('plain');
  });

  it('env order: IST_SESSION_NAME > LOGSESSION_NAME > UCL_SESSION_ID, no tmux call', async () => {
    process.env.UCL_SESSION_ID = 'ucl';
    expect(await getCurrentSessionIdAsync()).toBe('ucl');
    process.env.LOGSESSION_NAME = 'log';
    expect(await getCurrentSessionIdAsync()).toBe('log');
    process.env.IST_SESSION_NAME = 'ist';
    expect(await getCurrentSessionIdAsync()).toBe('ist');
    expect(runArgv).not.toHaveBeenCalled();
  });

  it('outside tmux ($TMUX unset): no call → "default"', async () => {
    delete process.env.TMUX;
    expect(await getCurrentSessionIdAsync()).toBe('default');
    expect(runArgv).not.toHaveBeenCalled();
  });

  const failures: Record<string, () => Error> = {
    'no tmux server': () => Object.assign(new Error('no server running'), { code: 1 }),
    'command failed': () => Object.assign(new Error('Command failed'), { code: 1 }),
    'tmux missing': () => Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' }),
    // defaultExecutor marks execFile's own timeout kill as timedOut → TerminalTimeoutError.
    'timeout (executor timedOut)': () =>
      Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL', timedOut: true }),
  };
  for (const [name, mk] of Object.entries(failures)) {
    it(`${name} → "default" (swallowed, no throw)`, async () => {
      runArgv.mockRejectedValue(mk());
      expect(await getCurrentSessionIdAsync()).toBe('default');
    });
  }

  it('timeout (hung tmux, backend guard deadline) → "default"', async () => {
    vi.useFakeTimers();
    try {
      runArgv.mockReturnValue(new Promise(() => {})); // never settles
      const p = getCurrentSessionIdAsync();
      await vi.advanceTimersByTimeAsync(2000 + 250 + 1);
      expect(await p).toBe('default');
    } finally {
      vi.useRealTimers();
    }
  });

  it('empty output → "default"', async () => {
    runArgv.mockResolvedValue({ stdout: '\n', stderr: '' });
    expect(await getCurrentSessionIdAsync()).toBe('default');
  });
});
