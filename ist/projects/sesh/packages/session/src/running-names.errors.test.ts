/**
 * getRunningSessionNames — error semantics per tmux failure (gate 5), via the REAL TmuxBackend with
 * a mock executor (no tmux is run). The contract with handleList: a Set is the live snapshot;
 * null means "cannot list" → per-session has-session fallback (list.test.ts covers that wiring).
 *
 * BEFORE = backend default listSessions(): every failure → [] → empty Set → all [stopped].
 * AFTER  = listSessions({throwOnError:true}): "no server"/stale socket stay [] (empty Set);
 *          tmux missing (ENOENT) → empty Set; any other typed error → null (fallback).
 * The table keeps both columns; the suite asserts the column matching the current code.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const runArgv = vi.hoisted(() => vi.fn());
vi.mock('@ist/terminal-backend', async (orig) => {
  const real = await orig<typeof import('@ist/terminal-backend')>();
  return {
    ...real,
    pickBackend: (o: Parameters<typeof real.pickBackend>[0] = {}) =>
      real.pickBackend({ ...o, platform: 'linux', tmux: { ...o.tmux, exec: { runArgv } } }),
  };
});

import { getRunningSessionNames } from './logsession';

/** Which column the current code must satisfy. */
const MODE: 'before' | 'after' = 'after';

const tmuxErr = (stderr: string) =>
  Object.assign(new Error(`Command failed: tmux list-sessions\n${stderr}`), { code: 1, stderr });

type Expect = 'empty' | 'null';
const CASES: Record<string, { error: () => Error; before: Expect; after: Expect }> = {
  'no server running': {
    error: () => tmuxErr('no server running on /tmp/tmux-1000/default'),
    before: 'empty',
    after: 'empty',
  },
  'stale socket (Connection refused)': {
    error: () => tmuxErr('error connecting to /tmp/tmux-1000/default (Connection refused)'),
    before: 'empty',
    after: 'empty',
  },
  'socket gone (No such file or directory)': {
    error: () => tmuxErr('error connecting to /tmp/tmux-1000/default (No such file or directory)'),
    before: 'empty',
    after: 'empty',
  },
  'tmux missing (ENOENT)': {
    error: () => Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT', errno: -2, syscall: 'spawn tmux' }),
    before: 'empty',
    after: 'empty',
  },
  'permission denied on socket': {
    error: () => tmuxErr('error connecting to /tmp/tmux-1000/default (Permission denied)'),
    before: 'empty',
    after: 'null',
  },
  'stdout maxBuffer exceeded': {
    error: () =>
      Object.assign(new RangeError('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
    before: 'empty',
    after: 'null',
  },
  'killed / timed out': {
    error: () => Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL', timedOut: true }),
    before: 'empty',
    after: 'null',
  },
  'other tmux failure': {
    error: () => tmuxErr('server exited unexpectedly'),
    before: 'empty',
    after: 'null',
  },
};

describe(`getRunningSessionNames error semantics (${MODE})`, () => {
  beforeEach(() => {
    runArgv.mockReset();
  });

  it('live snapshot: ist-- sessions only, prefix stripped; argv unchanged', async () => {
    runArgv.mockResolvedValue({ stdout: 'ist--a\nother\nist--b-w1\n', stderr: '' });
    expect(await getRunningSessionNames()).toEqual(new Set(['a', 'b-w1']));
    expect(runArgv.mock.calls.map((c) => [c[0], ...c[1]])).toEqual([['tmux', 'list-sessions', '-F', '#{session_name}']]);
  });

  for (const [name, c] of Object.entries(CASES)) {
    it(`${name} → ${c[MODE] === 'null' ? 'null (has-session fallback)' : 'empty Set (nothing running)'}`, async () => {
      runArgv.mockRejectedValue(c.error());
      const r = await getRunningSessionNames();
      if (c[MODE] === 'null') expect(r).toBeNull();
      else expect(r).toEqual(new Set());
    });
  }
});
