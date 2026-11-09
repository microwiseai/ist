/**
 * M10 (owner decision 2026-11-04): READ calls never start the ConPTY supervisor.
 * "Cannot connect" = "no session". Runs the REAL ConPtyBackend (platform forced to win32) against a
 * fake supervisor module whose PipeClient never connects (= no supervisor running), and spies on
 * ConPtyBackend.prototype.spawnDaemon — the only place a supervisor gets started.
 *
 * Regression: sesh 0.11.0 on win-dev — `isesh list` fell back (null snapshot) to loggable-core's
 * tmuxSessionExists, whose backend keeps the ConPTY default autoStartDaemon:true → supervisor booted.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { fileURLToPath } from 'node:url';

const FAKE_SUPERVISOR = fileURLToPath(new URL('../test/fixtures/no-daemon-supervisor.mjs', import.meta.url));

vi.mock('@ist/terminal-backend', async (orig) => {
  const real = await orig<typeof import('@ist/terminal-backend')>();
  return {
    ...real,
    // Inject the fake supervisor module; every other option is the code under test's own.
    pickBackend: (o: Parameters<typeof real.pickBackend>[0] = {}) => {
      ((globalThis as { __pickBackendCalls?: number }).__pickBackendCalls ??= 0);
      (globalThis as { __pickBackendCalls?: number }).__pickBackendCalls!++;
      return real.pickBackend({ ...o, conpty: { ...o.conpty, supervisorModule: FAKE_SUPERVISOR } });
    },
  };
});

const mockStop = vi.fn();
const mockAttach = vi.fn();
const ctor = vi.fn();
vi.mock('@ist/loggable-core', () => ({
  LoggableSession: class {
    constructor(name: string) {
      ctor(name);
    }
    stop = mockStop;
    attach = mockAttach;
  },
  createRegistryFromWorkspace: vi.fn(() => ({ loadActiveSession: () => null })),
  // The loggable-core helper boots the supervisor on win32 — the read path must not reach it.
  tmuxSessionExists: vi.fn(async () => {
    throw new Error('loggable-core tmuxSessionExists must not be used on the win32 read path');
  }),
}));
vi.mock('@ist/terminal-display', () => ({ setProcessTitle: vi.fn(), resetTerminalTabTitle: vi.fn() }));

import { ConPtyBackend, pickBackend, TerminalCommandError, isDaemonUnreachable } from '@ist/terminal-backend';
import { tmuxSessionExists } from '@ist/loggable-core';
import {
  isTmuxSessionRunning,
  getRunningSessionNames,
  stopSession,
  attachSession,
  isNoDaemonError,
} from './logsession';

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
let spawnDaemon: ReturnType<typeof vi.spyOn>;
type FakeState = { mode: 'down' | 'up' | 'broken'; sessions: string[]; connects: number };
const fake = ((globalThis as { __fakeSupervisor?: FakeState }).__fakeSupervisor ??= {
  mode: 'down',
  sessions: [],
  connects: 0,
});

beforeAll(() => {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' });
});
afterAll(() => {
  Object.defineProperty(process, 'platform', realPlatform);
});
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(fake, { mode: 'down', sessions: [], connects: 0 });
  spawnDaemon = vi
    .spyOn(ConPtyBackend.prototype as unknown as { spawnDaemon: () => Promise<void> }, 'spawnDaemon')
    .mockRejectedValue(new Error('spawnDaemon called'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('READ paths with no supervisor running (win32 / ConPTY)', () => {
  it('control: a backend with the ConPTY default (autoStartDaemon) DOES try to start one', async () => {
    // Proves the spy catches a spawn — the assertions below are not vacuous.
    await expect(pickBackend({ conpty: { prefix: '' } }).hasSession({ session: 'ist--x' })).rejects.toThrow();
    expect(spawnDaemon).toHaveBeenCalledTimes(1);
  });

  it('getRunningSessionNames → empty Set (no sessions), no spawn, no fallback', async () => {
    expect(await getRunningSessionNames()).toEqual(new Set());
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('isTmuxSessionRunning → false, no spawn, loggable-core helper not used', async () => {
    expect(await isTmuxSessionRunning('alpha')).toBe(false);
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(tmuxSessionExists).not.toHaveBeenCalled();
  });

  it('stop/kill of a session → "not running" (exit 1), no spawn, LoggableSession never built', async () => {
    expect(await stopSession('alpha')).toBe(1);
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(ctor).not.toHaveBeenCalled();
    expect(mockStop).not.toHaveBeenCalled();
  });

  it('attach → "not running" (exit 1), no spawn', async () => {
    expect(await attachSession('alpha')).toBe(1);
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(mockAttach).not.toHaveBeenCalled();
  });
});

describe('READ paths with a supervisor running (win32 / ConPTY)', () => {
  it('list snapshot: ist-- sessions only, prefix stripped', async () => {
    Object.assign(fake, { mode: 'up', sessions: ['ist--a', 'other', 'ist--b-w1'] });
    expect(await getRunningSessionNames()).toEqual(new Set(['a', 'b-w1']));
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('isTmuxSessionRunning answers true/false from the supervisor over one reused connection', async () => {
    Object.assign(fake, { mode: 'up', sessions: ['ist--a'] });
    expect(await isTmuxSessionRunning('a')).toBe(true);
    const afterFirst = fake.connects;
    expect(afterFirst).toBeLessThanOrEqual(1); // 0 when an earlier test's connection is still cached
    expect(await isTmuxSessionRunning('zzz')).toBe(false);
    expect(fake.connects).toBe(afterFirst); // second read: no new connection
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('a supervisor started after a failed read is seen by the next read (failed connect not cached)', async () => {
    const g = globalThis as { __pickBackendCalls?: number };
    fake.mode = 'broken';
    await getRunningSessionNames(); // drop any connected backend left by an earlier test
    fake.mode = 'down';
    expect(await isTmuxSessionRunning('a')).toBe(false);
    const built = g.__pickBackendCalls;
    Object.assign(fake, { mode: 'up', sessions: ['ist--a'] });
    // terminal-backend >=0.5.3 re-dials by itself: the SAME read backend instance sees the supervisor.
    expect(await isTmuxSessionRunning('a')).toBe(true);
    expect(g.__pickBackendCalls).toBe(built);
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('other errors are NOT "no session": getRunningSessionNames → null, isTmuxSessionRunning rethrows', async () => {
    Object.assign(fake, { mode: 'up', sessions: ['ist--a'] });
    expect(await isTmuxSessionRunning('a')).toBe(true); // warm the cached backend, then break it
    fake.mode = 'broken';
    expect(await getRunningSessionNames()).toBeNull();
    await expect(isTmuxSessionRunning('a')).rejects.toThrow(/protocol version mismatch/);
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('stop with a broken supervisor does not report "not running" (error propagates)', async () => {
    fake.mode = 'broken';
    await expect(stopSession('a')).rejects.toThrow(/protocol version mismatch/);
    expect(mockStop).not.toHaveBeenCalled();
  });
});

describe('isNoDaemonError', () => {
  it.each([
    ['ConPTY daemon not reachable and autoStartDaemon=false', true],
    ['[ConPTY supervisor] ConPTY daemon not reachable and autoStartDaemon=false', true],
    ['ConPTY daemon did not become reachable after spawn: x', true],
    ['session not found', false],
    ['timeout', false],
  ])('%s → %s', (msg, want) => {
    expect(isNoDaemonError(new Error(msg))).toBe(want);
  });

  it('wrapped by throwOnError (TerminalCommandError) and v1 ServerUnavailable → true', () => {
    const raw = new Error('ConPTY daemon not reachable and autoStartDaemon=false');
    expect(isNoDaemonError(new TerminalCommandError('conpty', [], raw.message, ''))).toBe(true);
    expect(isNoDaemonError(Object.assign(new Error('pipe down'), { code: 'ServerUnavailable' }))).toBe(true);
    expect(isNoDaemonError(null)).toBe(false);
    expect(isNoDaemonError(undefined)).toBe(false);
  });

  it('is a delegate of terminal-backend isDaemonUnreachable (no duplicated pattern)', () => {
    for (const e of [new Error('ConPTY daemon not reachable'), new Error('timeout'), { code: 'ServerUnavailable' }]) {
      expect(isNoDaemonError(e)).toBe(isDaemonUnreachable(e));
    }
  });

  it('the real 0.5.3 backend error for "no supervisor" is classified as no-daemon', async () => {
    const b = pickBackend({ conpty: { prefix: '', autoStartDaemon: false } });
    const err = await b.listSessions({ throwOnError: true }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TerminalCommandError);
    expect(isNoDaemonError(err)).toBe(true);
    const err2 = await b.hasSession({ session: 'ist--x' }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(isNoDaemonError(err2)).toBe(true);
  });
});
