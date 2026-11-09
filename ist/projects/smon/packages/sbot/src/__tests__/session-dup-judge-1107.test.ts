import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

/**
 * 2026-11-07 (sbot-smon-mgr-pub-approver): two judgments of one prompt ran on the
 * same approver at once. The second found the approver session already there
 * while it was still starting, skipped the init wait and pasted at once; the
 * first pasted 8 s later. Neither request was submitted (approver-input-stuck).
 *
 * No real tmux / isesh / CLI: tmux, isesh and the messenger are fakes, and the
 * approver screen is the real v2.1.317 idle screen with the box replaced.
 */
vi.mock('child_process', async (orig) => ({
  ...(await orig<typeof import('child_process')>()),
  spawnSync: vi.fn(() => ({ status: 0, stderr: '', stdout: '' })),
}));
vi.mock('../tmux.js', () => ({
  sessionExists: vi.fn(async () => true),
  capturePane: vi.fn(async () => ''),
  listSessions: vi.fn(async () => []),
}));
vi.mock('@ist/basic-messenger', () => ({ send: vi.fn(async () => ({ success: true })) }));
vi.mock('../approverSubmit.js', () => ({ runImessengerSubmit: vi.fn(async () => ({ exitCode: 9 })) }));

import { capturePane, sessionExists } from '../tmux.js';
import { spawnSync } from 'child_process';
import { send } from '@ist/basic-messenger';
import { setTerminalExecutor } from '../terminal.js';
setTerminalExecutor({ async runArgv() { return { stdout: '', stderr: '' }; } });
import { SessionStrategy, APPROVER_INIT_WAIT_MS } from '../strategies/session.js';

const paneMock = capturePane as unknown as ReturnType<typeof vi.fn>;
const existsMock = sessionExists as unknown as ReturnType<typeof vi.fn>;
const sendMock = send as unknown as ReturnType<typeof vi.fn>;
const spawnMock = spawnSync as unknown as ReturnType<typeof vi.fn>;

const IDLE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-2.1.317', 'approver-idle-after-clear.txt'), 'utf-8');
function screen(above: string[]): string {
  const lines = IDLE.replace(/\n$/, '').split('\n');
  lines.splice(lines.lastIndexOf('❯') - 1, 0, ...above);
  return lines.join('\n') + '\n';
}

const PROMPT = '● Bash(ls)\n Bash command\n   ls\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel';
const ctx = (target = 'ist--w') => ({
  targetSession: target,
  content: PROMPT,
  request: { type: 'bash', action: 'execute', target: 'ls', fullMatch: 'ls', isQuestion: true },
}) as any;

/**
 * Fake world. Each paste is answered `answerMs` (virtual) later. `events` logs
 * pastes and decide() completions in order; `inPaste` counts pastes per approver
 * that are not answered yet (more than one = two judgments on one approver).
 */
function world(opts: { answerMs?: number; targetOpen?: (t: string) => boolean } = {}) {
  const st = {
    clock: 0,
    events: [] as string[],
    pastes: [] as Array<{ approver: string; nonce: string; at: number }>,
    answered: new Map<string, number>(), // nonce → answer time
    maxOpen: new Map<string, number>(),
  };
  const open = (approver: string) => st.pastes.filter((p) => p.approver === approver && !(st.answered.get(p.nonce)! <= st.clock)).length;
  sendMock.mockImplementation(async (approver: string, m: string) => {
    const nonce = m.match(/\[SBOT_REQ\]\s+(\S+)/)![1];
    st.pastes.push({ approver, nonce, at: st.clock });
    st.answered.set(nonce, st.clock + (opts.answerMs ?? 3_000));
    st.events.push(`paste ${approver}`);
    st.maxOpen.set(approver, Math.max(st.maxOpen.get(approver) ?? 0, open(approver)));
    return { success: true };
  });
  paneMock.mockImplementation(async (sess: string) => {
    if (!sess.includes('approver')) return opts.targetOpen && !opts.targetOpen(sess) ? '● done\n\n> ' : PROMPT;
    const name = sess.replace(/^ist--/, '');
    const above = st.pastes.filter((p) => p.approver === name && st.answered.get(p.nonce)! <= st.clock)
      .map((p) => `● [SBOT_DECISION] ${p.nonce} approve`);
    return screen(above);
  });
  return st;
}

function strategy(st: { clock: number }, sleep?: (ms: number) => Promise<void>) {
  const s = new SessionStrategy({ pollInterval: 500, clearAfterDecision: false, idleStopMs: 0 } as any);
  const fake = sleep ?? (async (ms: number) => { st.clock += ms; });
  vi.spyOn(s as any, 'sleep').mockImplementation((ms: unknown) => fake(Number(ms)));
  return s;
}

beforeEach(() => {
  vi.clearAllMocks();
  existsMock.mockReset();
  existsMock.mockImplementation(async () => true);
  spawnMock.mockReset();
  spawnMock.mockImplementation(() => ({ status: 0, stderr: '', stdout: '' }));
});

describe('one judgment at a time per approver', () => {
  it('two judgments at once on one approver: the second is pasted only after the first is decided', async () => {
    const st = world();
    const s = strategy(st);
    const [a, b] = await Promise.all([
      s.decide(ctx()).then((r) => { st.events.push('decided'); return r; }),
      s.decide(ctx()).then((r) => { st.events.push('decided'); return r; }),
    ]);
    expect(a.decision).toBe('approve');
    expect(b.decision).toBe('approve');
    expect(st.events).toEqual(['paste sbot-w-approver', 'decided', 'paste sbot-w-approver', 'decided']);
    expect(st.maxOpen.get('sbot-w-approver')).toBe(1);
  });

  it('the prompt closed while the second waited: nothing is sent, the decision is discarded', async () => {
    let firstDone = false;
    const st = world({ targetOpen: () => !firstDone });
    const s = strategy(st);
    const [a, b] = await Promise.all([
      s.decide(ctx()).then((r) => { firstDone = true; return r; }),
      s.decide(ctx()),
    ]);
    expect(a.decision).toBe('approve');
    expect(b).toMatchObject({ decision: 'escalate', discarded: true });
    expect(st.pastes).toHaveLength(1);
  });

  it('three in line: each one after the previous', async () => {
    const st = world();
    const s = strategy(st);
    await Promise.all([1, 2, 3].map(() => s.decide(ctx()).then(() => { st.events.push('decided'); })));
    expect(st.events).toEqual(Array(3).fill(['paste sbot-w-approver', 'decided']).flat());
  });

  it('different approvers are not held up by each other', async () => {
    const st = world({ answerMs: 10_000 });
    const s = strategy(st);
    await Promise.all([s.decide(ctx('ist--w')), s.decide(ctx('ist--v'))]);
    const [p1, p2] = st.pastes;
    expect(new Set([p1.approver, p2.approver])).toEqual(new Set(['sbot-w-approver', 'sbot-v-approver']));
    expect(p2.at).toBeLessThan(st.answered.get(p1.nonce)!); // pasted while the other was still judging
  });

  it('a judgment that throws still lets the next one in', async () => {
    const st = world();
    const s = strategy(st);
    sendMock.mockImplementationOnce(async () => { throw new Error('boom'); });
    const results = await Promise.allSettled([s.decide(ctx()), s.decide(ctx())]);
    expect(results[0].status).toBe('rejected');
    expect(results[1]).toMatchObject({ status: 'fulfilled', value: { decision: 'approve' } });
  });

  it('a lone judgment is unchanged: no extra look at the target before sending', async () => {
    const st = world();
    const s = strategy(st);
    expect((await s.decide(ctx())).decision).toBe('approve');
    expect(st.pastes).toHaveLength(1);
  });
});

describe('an approver being started is shared', () => {
  /** isesh start makes the session exist at once; the init wait resolves when told to. */
  function starting() {
    const live = new Set<string>();
    existsMock.mockImplementation(async (n: string) => live.has(n));
    spawnMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === 'isesh' && args[0] === 'start') live.add(`ist--${args[1]}`);
      return { status: 0, stderr: '', stdout: '' };
    });
    let finishInit!: () => void;
    const init = new Promise<void>((r) => { finishInit = r; });
    return { live, init, finishInit, starts: () => spawnMock.mock.calls.filter((c: any[]) => c[0] === 'isesh' && c[1][0] === 'start').length };
  }

  it('a second caller while the approver starts waits for the same init, and it is started once', async () => {
    const w = starting();
    const st = { clock: 0 };
    const s = strategy(st, async (ms) => { if (ms === APPROVER_INIT_WAIT_MS) await w.init; });
    const order: string[] = [];
    const first = (s as any).ensureApproverSession('ist--w').then((ok: boolean) => order.push(`first ${ok}`));
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(w.live.has('ist--sbot-w-approver')).toBe(true); // exists, but still starting
    const second = (s as any).ensureApproverSession('ist--w').then((ok: boolean) => order.push(`second ${ok}`));
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual([]); // the second did not go ahead into a starting approver
    w.finishInit();
    await Promise.all([first, second]);
    expect(order).toEqual(['first true', 'second true']);
    expect(w.starts()).toBe(1);
  });

  it('two judgments on a cold approver: one start, the first paste only after the init wait, one paste at a time', async () => {
    const w = starting();
    const st = world();
    let initDone = false;
    const s = strategy(st, async (ms) => {
      if (ms === APPROVER_INIT_WAIT_MS) { await w.init; initDone = true; }
      st.clock += ms;
    });
    const both = Promise.all([s.decide(ctx()), s.decide(ctx())]);
    await new Promise((r) => setTimeout(r, 0));
    expect(st.pastes).toHaveLength(0);
    w.finishInit();
    const [a, b] = await both;
    expect(initDone).toBe(true);
    expect(a.decision).toBe('approve');
    expect(b.decision).toBe('approve');
    expect(w.starts()).toBe(1);
    expect(st.maxOpen.get('sbot-w-approver')).toBe(1);
  });

  it('a failed start is shared too, and the next call tries again', async () => {
    existsMock.mockImplementation(async () => false);
    spawnMock.mockImplementation(() => ({ status: 1, stderr: 'no isesh', stdout: '' }));
    const s = strategy({ clock: 0 });
    const [a, b] = await Promise.all([(s as any).ensureApproverSession('ist--w'), (s as any).ensureApproverSession('ist--w')]);
    expect([a, b]).toEqual([false, false]);
    expect(spawnMock.mock.calls.filter((c: any[]) => c[0] === 'isesh' && c[1][0] === 'start')).toHaveLength(1);
    await (s as any).ensureApproverSession('ist--w');
    expect(spawnMock.mock.calls.filter((c: any[]) => c[0] === 'isesh' && c[1][0] === 'start')).toHaveLength(2);
  });
});
