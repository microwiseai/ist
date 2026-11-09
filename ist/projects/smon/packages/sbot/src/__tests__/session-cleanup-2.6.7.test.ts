import { describe, it, expect, vi, beforeEach } from 'vitest';

// No real tmux/isesh: spawnSync is mocked, sessionExists is driven per test.
vi.mock('child_process', () => ({
  spawnSync: vi.fn(() => ({ status: 0, stderr: '' })),
}));
const live = new Set<string>(); // tmux sessions that "exist"
vi.mock('../tmux.js', () => ({
  sessionExists: vi.fn(async (name: string) => live.has(name)),
  capturePane: vi.fn(async () => ''),
}));
vi.mock('@ist/basic-messenger', () => ({
  send: vi.fn(async () => ({ success: true })),
}));

import { spawnSync } from 'child_process';
// tmux-dip executor injection: backend tmux argv → the spawnSync mock (as before the migration).
import { setTerminalExecutor } from '../terminal.js';
setTerminalExecutor({ async runArgv(file: string, args: string[]) { const r = (spawnSync as any)(file, args); if (r?.status) throw new Error(`exit ${r.status}`); return { stdout: '', stderr: '' }; } });
import { SessionStrategy } from '../strategies/session.js';

function newStrategy(opts: Record<string, unknown> = {}) {
  const s = new SessionStrategy(opts as any);
  vi.spyOn(s as any, 'sleep').mockResolvedValue(undefined);
  return s;
}

/** ensureApproverSession + mark the created tmux session as live. */
async function ensure(s: SessionStrategy, target: string) {
  await (s as any).ensureApproverSession(target);
  live.add(`ist--${s.getApproverSession(target)}`);
}

function stops(): string[] {
  return (spawnSync as any).mock.calls
    .filter((c: any[]) => c[0] === 'isesh' && c[1][0] === 'stop')
    .map((c: any[]) => c[1][1]);
}

describe('SessionStrategy cleanup tracks every created approver (2.6.7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    live.clear();
  });

  it('two targets: cleanup(A) and cleanup(B) stop both approvers', async () => {
    const s = newStrategy();
    await ensure(s, 'ist--a');
    await ensure(s, 'ist--b');
    s.cleanup('ist--a');
    s.cleanup('ist--b');
    expect(stops()).toEqual(['sbot-a-approver', 'sbot-b-approver']);
  });

  it('duplicate cleanup of the same target stops only once', async () => {
    const s = newStrategy();
    await ensure(s, 'ist--a');
    s.cleanup('ist--a');
    s.cleanup('ist--a');
    expect(stops()).toEqual(['sbot-a-approver']);
  });

  it('cleanup of a target with no created approver is a no-op', () => {
    const s = newStrategy();
    s.cleanup('ist--never');
    expect(stops()).toEqual([]);
  });

  it('pre-existing approver (not started by us) is not stopped', async () => {
    live.add('ist--sbot-a-approver');
    const s = newStrategy();
    await ensure(s, 'ist--a');
    s.cleanup('ist--a');
    expect(stops()).toEqual([]);
  });

  it('shared fixed-name approver: stopped once, after its last target', async () => {
    const s = newStrategy({ approverSession: 'sbot-resident-approver-1' });
    await ensure(s, 'ist--m1'); // creates
    await ensure(s, 'ist--m2'); // reuses (exists)
    const starts = (spawnSync as any).mock.calls.filter((c: any[]) => c[1][0] === 'start');
    expect(starts).toHaveLength(1);

    s.cleanup('ist--m1');
    expect(stops()).toEqual([]); // m2 still uses it
    s.cleanup('ist--m2');
    expect(stops()).toEqual(['sbot-resident-approver-1']);
    s.cleanup('ist--m2');
    s.cleanup('ist--m1');
    expect(stops()).toEqual(['sbot-resident-approver-1']);
  });

  it('shared approver recreated after stop is tracked again', async () => {
    const s = newStrategy({ approverSession: 'sbot-resident-approver-1' });
    await ensure(s, 'ist--m1');
    s.cleanup('ist--m1');
    live.clear();
    await ensure(s, 'ist--m1');
    s.cleanup('ist--m1');
    expect(stops()).toEqual(['sbot-resident-approver-1', 'sbot-resident-approver-1']);
  });

  it('cleanupAll stops every created approver once and is idempotent', async () => {
    const s = newStrategy();
    await ensure(s, 'ist--a');
    await ensure(s, 'ist--b');
    await ensure(s, 'ist--c');
    s.cleanup('ist--b');
    s.cleanupAll();
    s.cleanupAll();
    s.cleanup('ist--a');
    expect(stops().sort()).toEqual(['sbot-a-approver', 'sbot-b-approver', 'sbot-c-approver']);
  });
});
