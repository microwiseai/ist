import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// 2.7.0: approver idle stop (30 s after the last decision), reuse within the
// window (no /clear), shutdown stop, orphan sweep. No real tmux/isesh.
vi.mock('child_process', () => ({
  spawnSync: vi.fn(() => ({ status: 0, stderr: '' })),
}));
vi.mock('../tmux.js', () => ({
  sessionExists: vi.fn(async () => true),
  capturePane: vi.fn(async () => ''),
  listSessions: vi.fn(async () => []),
}));
vi.mock('@ist/basic-messenger', () => ({
  send: vi.fn(async () => ({ success: true })),
}));

import { capturePane, sessionExists, listSessions } from '../tmux.js';
import { spawnSync } from 'child_process';
// tmux-dip executor injection: backend tmux argv → the spawnSync mock.
import { setTerminalExecutor } from '../terminal.js';
setTerminalExecutor({ async runArgv(file: string, args: string[]) { const r = (spawnSync as any)(file, args); if (r?.status) throw new Error(`exit ${r.status}`); return { stdout: '', stderr: '' }; } });
import { send } from '@ist/basic-messenger';
import { SessionStrategy, DEFAULT_APPROVER_IDLE_STOP_MS } from '../strategies/session.js';

const paneMock = capturePane as unknown as ReturnType<typeof vi.fn>;
const existsMock = sessionExists as unknown as ReturnType<typeof vi.fn>;
const listMock = listSessions as unknown as ReturnType<typeof vi.fn>;
const sendMock = send as unknown as ReturnType<typeof vi.fn>;
const spawnMock = spawnSync as unknown as ReturnType<typeof vi.fn>;

const RULE = '─'.repeat(60);
const screen = (above: string[]) => [...above, '', RULE, '❯ ', RULE, '  ? for shortcuts', ''].join('\n');
const APPROVER = 'sbot-w-approver';
const ctx = { targetSession: 'ist--w', content: 'ctx', request: { type: 'bash', action: 'execute', target: 'ls', fullMatch: '', isQuestion: true } } as any;

const stops = () => spawnMock.mock.calls.filter((c) => c[0] === 'isesh' && c[1][0] === 'stop').map((c) => c[1][1]);
const starts = () => spawnMock.mock.calls.filter((c) => c[0] === 'isesh' && c[1][0] === 'start');
const clears = () => spawnMock.mock.calls.filter((c) => c[0] === 'tmux' && (c[1] as string[]).includes('/clear'));

/** Approver that answers every request with approve (echoing its nonce). */
function answeringApprover() {
  let nonce = '';
  sendMock.mockImplementation(async (_s: string, m: string) => {
    nonce = m.match(/\[SBOT_REQ\]\s+(\S+)/)![1];
    return { success: true };
  });
  paneMock.mockImplementation(async (sess: string) => {
    if (sess === 'ist--w') return 'ctx';
    return nonce ? screen([`  [SBOT_REQ] ${nonce}`, `[SBOT_DECISION] ${nonce} approve`]) : screen([]);
  });
}

function newStrategy(opts: Record<string, unknown> = {}) {
  const s = new SessionStrategy({ pollInterval: 1, ...opts });
  vi.spyOn(s as any, 'sleep').mockResolvedValue(undefined);
  return s;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  existsMock.mockImplementation(async () => true);
  listMock.mockImplementation(async () => []);
  spawnMock.mockImplementation(() => ({ status: 0, stderr: '' }));
  answeringApprover();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('approver idle stop', () => {
  it('default 30000 ms', () => {
    expect(DEFAULT_APPROVER_IDLE_STOP_MS).toBe(30_000);
  });

  it('stops the approver (isesh stop) 30 s after the last decision', async () => {
    const s = newStrategy();
    expect((await s.decide(ctx)).decision).toBe('approve');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(stops()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(stops()).toEqual([APPROVER]);
  });

  it('a request within the window reuses the session (no start, no stop, no /clear) and restarts the timer', async () => {
    const s = newStrategy();
    await s.decide(ctx);
    await vi.advanceTimersByTimeAsync(20_000);
    await s.decide(ctx);
    await vi.advanceTimersByTimeAsync(20_000); // 40 s after the 1st, 20 s after the 2nd
    expect(stops()).toEqual([]);
    expect(starts()).toEqual([]);
    expect(clears()).toEqual([]); // no /clear between decisions (default)
    await vi.advanceTimersByTimeAsync(10_000);
    expect(stops()).toEqual([APPROVER]);
  });

  it('after the stop, the next request starts a fresh approver', async () => {
    let alive = true;
    existsMock.mockImplementation(async (n: string) => (n === `ist--${APPROVER}` ? alive : true));
    spawnMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === 'isesh' && args[0] === 'stop') alive = false;
      if (cmd === 'isesh' && args[0] === 'start') alive = true;
      return { status: 0, stderr: '' };
    });
    const s = newStrategy();
    await s.decide(ctx);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stops()).toEqual([APPROVER]);
    expect(starts()).toHaveLength(0);
    await s.decide(ctx);
    expect(starts()).toHaveLength(1);
    expect(starts()[0][1][1]).toBe(APPROVER);
  });

  it('the timer is armed after a failed send (escalate) too', async () => {
    sendMock.mockImplementation(async () => ({ success: false }));
    const s = newStrategy();
    expect((await s.decide(ctx)).decision).toBe('escalate');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stops()).toEqual([APPROVER]);
  });

  it('the timer is armed when decide throws', async () => {
    paneMock.mockImplementation(async () => { throw new Error('boom'); });
    const s = newStrategy();
    await expect(s.decide(ctx)).rejects.toThrow('boom');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stops()).toEqual([APPROVER]);
  });

  it('no stop while a decision is still in flight', async () => {
    const s = newStrategy();
    await s.decide(ctx);
    // Second decision hangs (no answer) past the first window.
    sendMock.mockImplementation(async () => ({ success: true }));
    paneMock.mockImplementation(async (sess: string) => (sess === 'ist--w' ? 'ctx' : screen([])));
    vi.spyOn(s as any, 'targetPromptStillPending').mockResolvedValue(true);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    (s as any).sleep.mockImplementation(() => gate);
    const pending = s.decide(ctx);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stops()).toEqual([]);
    // Let it end via approver-gone.
    existsMock.mockImplementation(async () => false);
    release();
    expect((await pending).decision).toBe('escalate');
  });

  it('idleStopMs is configurable; 0 disables', async () => {
    const s = newStrategy({ idleStopMs: 5_000 });
    await s.decide(ctx);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stops()).toEqual([APPROVER]);

    spawnMock.mockClear();
    const off = newStrategy({ idleStopMs: 0 });
    await off.decide(ctx);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(stops()).toEqual([]);
  });

  it('daemon shutdown: cleanup()/cleanupAll() stop an approver waiting for its idle stop, once', async () => {
    const s = newStrategy();
    await s.decide(ctx); // reused (not started by us)
    s.cleanup('ist--w');
    expect(stops()).toEqual([APPROVER]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stops()).toEqual([APPROVER]); // timer cleared, no 2nd stop

    spawnMock.mockClear();
    const s2 = newStrategy();
    await s2.decide(ctx);
    s2.cleanupAll();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stops()).toEqual([APPROVER]);
  });
});

describe('orphan approver sweep', () => {
  const sessions = [
    'ist--sbot-gone-approver',          // target ist--gone missing → stop
    'ist--sbot-live-approver',          // target alive → keep (may be another daemon's)
    'ist--smon-mgr-approver-design',    // not an sbot approver → keep
    'ist--sbot-x-approver-approver',    // target ist--x-approver missing → stop
    'ist--gone',                        // not an approver
  ];

  it('stops only sbot-<target>-approver sessions whose target is gone', async () => {
    listMock.mockImplementation(async () => sessions);
    existsMock.mockImplementation(async (n: string) => n === 'ist--live');
    const s = newStrategy();
    const stopped = await s.sweepOrphanApprovers();
    expect(stopped).toEqual(['sbot-gone-approver', 'sbot-x-approver-approver']);
  });

  it('runs at construction (daemon start) and on cleanup() (watch release)', async () => {
    listMock.mockImplementation(async () => ['ist--sbot-gone-approver']);
    existsMock.mockImplementation(async () => false);
    const s = newStrategy();
    await vi.advanceTimersByTimeAsync(0);
    expect(stops()).toEqual(['sbot-gone-approver']);
    spawnMock.mockClear();
    s.cleanup('ist--other');
    await vi.advanceTimersByTimeAsync(0);
    expect(stops()).toEqual(['sbot-gone-approver']);
  });

  it('never throws: a failing list is skipped', async () => {
    listMock.mockImplementation(async () => { throw new Error('no server'); });
    const s = newStrategy();
    expect(await s.sweepOrphanApprovers()).toEqual([]);
  });
});
