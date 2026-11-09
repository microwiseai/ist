/**
 * @ist/sesh-session - handleList: running-only default, -a/--all, deprecated -r, JSON contract,
 * stopped-hidden hint, batched liveness, EPIPE guard.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

vi.mock('@ist/loggable-core', () => ({
  AdapterRegistry: { tryGet: vi.fn(), listTypes: () => [] },
  FileSystemRegistry: vi.fn().mockImplementation(() => ({
    loadProfile: (p: string) => ({ job: p === 'tda-worker' ? 'worker' : 'manager' }),
  })),
}));
vi.mock('@ist/sesh-core', () => ({}));

const configs: Record<string, { name: string; profile?: string; workspace?: string; archived?: boolean; cli?: string }> = {
  alpha: { name: 'alpha', profile: 'tda-worker', workspace: '/home/u/ws/a' },
  beta: { name: 'beta', profile: 'tda-manager' },
  gamma: { name: 'gamma', profile: 'tda-worker' },
  delta: { name: 'delta', profile: 'tda-worker', archived: true },
};

vi.mock('./session', () => ({
  listSessions: vi.fn(() => Object.keys(configs)),
  getSession: vi.fn((n: string) => configs[n] ?? null),
  createSession: vi.fn(),
  saveSession: vi.fn(),
  setSessionField: vi.fn(),
  deleteSession: vi.fn(),
  archiveSession: vi.fn(),
  sessionExists: vi.fn(),
  renameSession: vi.fn(),
}));

vi.mock('./logsession', () => ({
  startSession: vi.fn(),
  passthrough: vi.fn(),
  // alpha + beta live; delta's tmux name present but it is archived → must stay "archived".
  getRunningSessionNames: vi.fn(async () => new Set(['alpha', 'beta', 'delta'])),
  isTmuxSessionRunning: vi.fn(async (n: string) => n === 'alpha'),
}));

import { handleList, resolveRunningOnly, installEpipeGuard } from './commands';
import { getRunningSessionNames, isTmuxSessionRunning } from './logsession';

let out: string[];
let err: string[];

beforeEach(() => {
  vi.clearAllMocks();
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((m: unknown) => { out.push(String(m)); });
  vi.spyOn(console, 'error').mockImplementation((m: unknown) => { err.push(String(m)); });
});

const names = () => out.filter((l) => l.startsWith('- ')).map((l) => l.slice(2).split(' ')[0]);

describe('resolveRunningOnly', () => {
  it('text: running-only by default, --all shows everything, -r is a no-op', () => {
    expect(resolveRunningOnly({})).toBe(true);
    expect(resolveRunningOnly({ running: true })).toBe(true);
    expect(resolveRunningOnly({ all: true })).toBe(false);
    expect(resolveRunningOnly({ all: true, running: true })).toBe(false);
  });
  it('json: full list by default (stable machine contract), -r narrows, --all wins', () => {
    expect(resolveRunningOnly({ json: true })).toBe(false);
    expect(resolveRunningOnly({ json: true, running: true })).toBe(true);
    expect(resolveRunningOnly({ json: true, all: true, running: true })).toBe(false);
  });
});

describe('handleList text output', () => {
  it('default shows only running sessions + stderr hint with hidden count', async () => {
    expect(await handleList({})).toBe(0);
    expect(names()).toEqual(['alpha', 'beta']);
    expect(err).toEqual(['(2 stopped/archived hidden — use -a to show all)']);
    // hint never pollutes stdout
    expect(out.join('\n')).not.toContain('hidden');
  });

  it('-r behaves exactly like the default', async () => {
    await handleList({ running: true });
    expect(names()).toEqual(['alpha', 'beta']);
  });

  it('-a shows all sessions with correct statuses and no hint', async () => {
    await handleList({ all: true });
    expect(names()).toEqual(['alpha', 'beta', 'gamma', 'delta']);
    const text = out.join('\n');
    expect(text).toMatch(/gamma \(tda-worker\) .*\[stopped\]/);
    expect(text).toMatch(/delta \(tda-worker\) .*\[archived\]/);
    expect(text).toContain('~/ws/a');
    expect(err).toEqual([]);
  });

  it('archived session is never "running" even if a tmux session with its name exists', async () => {
    await handleList({});
    expect(names()).not.toContain('delta');
  });

  it('profile filter composes with running-only default', async () => {
    await handleList({ profile: 'tda-worker' });
    expect(names()).toEqual(['alpha']);
    expect(err).toEqual(['(2 stopped/archived hidden — use -a to show all)']);
  });

  it('empty running set prints a running-specific message', async () => {
    vi.mocked(getRunningSessionNames).mockResolvedValueOnce(new Set());
    await handleList({ profile: 'tda-manager' });
    expect(out).toEqual(["(no running sessions with profile 'tda-manager')"]);
  });

  it('uses one batched liveness query, not per-session has-session', async () => {
    await handleList({ all: true });
    expect(getRunningSessionNames).toHaveBeenCalledTimes(1);
    expect(isTmuxSessionRunning).not.toHaveBeenCalled();
  });

  it('falls back to per-session checks when the backend cannot be listed', async () => {
    vi.mocked(getRunningSessionNames).mockResolvedValueOnce(null);
    await handleList({});
    expect(names()).toEqual(['alpha']);
    expect(isTmuxSessionRunning).toHaveBeenCalled();
  });
});

describe('handleList --json', () => {
  const parsed = () => JSON.parse(out.join('\n')) as Array<{ name: string; status: string }>;

  it('default json still returns every session (back-compat) with unchanged schema', async () => {
    await handleList({ json: true });
    const items = parsed();
    expect(items.map((i) => i.name)).toEqual(['alpha', 'beta', 'gamma', 'delta']);
    expect(items.map((i) => i.status)).toEqual(['running', 'running', 'stopped', 'archived']);
    expect(items[0]).toEqual({ name: 'alpha', profile: 'tda-worker', workspace: '/home/u/ws/a', status: 'running' });
    expect(err).toEqual([]);
  });

  it('json -r returns running only', async () => {
    await handleList({ json: true, running: true });
    expect(parsed().map((i) => i.name)).toEqual(['alpha', 'beta']);
  });
});

describe('installEpipeGuard', () => {
  it('exits 0 on EPIPE and re-throws other stream errors', () => {
    const stream = new EventEmitter() as unknown as NodeJS.WriteStream;
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    installEpipeGuard(stream);
    stream.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    expect(exit).toHaveBeenCalledWith(0);
    expect(() => stream.emit('error', Object.assign(new Error('boom'), { code: 'EIO' }))).toThrow('boom');
    exit.mockRestore();
  });
});
