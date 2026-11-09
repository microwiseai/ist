import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

/**
 * 2026-11-07 (sbot-ssync-mgr-dev4-approver): `[Pasted text #1 +66 lines]` sat in
 * the input box for 400 s+. A slow approver drew the paste after the single check
 * in sendRequest, and waitForResponse never looked at the box again.
 *
 * The screens are the real v2.1.317 approver screen with the box line replaced.
 */
vi.mock('child_process', async (orig) => ({
  ...(await orig<typeof import('child_process')>()),
  spawnSync: vi.fn(() => ({ status: 0, stderr: '' })),
}));
vi.mock('../tmux.js', () => ({
  sessionExists: vi.fn(async () => true),
  capturePane: vi.fn(async () => ''),
}));
vi.mock('@ist/basic-messenger', () => ({ send: vi.fn(async () => ({ success: true })) }));
const submitFake = vi.hoisted(() => ({ fn: undefined as undefined | ((s: string, t: string) => Promise<{ exitCode: number | null; error?: string }>) }));
vi.mock('../approverSubmit.js', async (orig) => {
  const real = await orig<typeof import('../approverSubmit.js')>();
  return {
    ...real,
    runImessengerSubmit: vi.fn((s: string, t: string, ms?: number) => (submitFake.fn ? submitFake.fn(s, t) : real.runImessengerSubmit(s, t, ms))),
  };
});

import { capturePane } from '../tmux.js';
import { spawnSync } from 'child_process';
import { send } from '@ist/basic-messenger';
import { setTerminalExecutor } from '../terminal.js';
setTerminalExecutor({ async runArgv(file: string, args: string[]) { const r = (spawnSync as any)(file, args); if (r?.status) throw new Error(`exit ${r.status}`); return { stdout: '', stderr: '' }; } });
import { runImessengerSubmit } from '../approverSubmit.js';
import { SessionStrategy, SUBMIT_MAX_ATTEMPTS, SUBMIT_RECHECK_INTERVAL_MS } from '../strategies/session.js';

const paneMock = capturePane as unknown as ReturnType<typeof vi.fn>;
const sendMock = send as unknown as ReturnType<typeof vi.fn>;
const spawnMock = spawnSync as unknown as ReturnType<typeof vi.fn>;

const IDLE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-2.1.317', 'approver-idle-after-clear.txt'), 'utf-8');
function screen(box: string, status: string, above: string[] = []): string {
  const lines = IDLE.replace(/\n$/, '').split('\n');
  const at = lines.lastIndexOf('❯');
  lines[at] = box;
  lines[lines.length - 1] = status;
  lines.splice(at - 1, 0, ...above);
  return lines.join('\n') + '\n';
}
const FOLDED = '❯ [Pasted text #1 +66 lines]';
const IDLE_STATUS = '  ⏵⏵ bypass permissions on (shift+tab to cycle)';
const BUSY_STATUS = '  ✻ Germinating… (esc to interrupt)';

/**
 * Approver whose paste shows up `pasteAt` ms after the start, past sendRequest's
 * check. `submit` decides what each submit call does.
 */
function pane(opts: { pasteAt: number; busyUntil?: number; answerAfterSubmitMs?: number; targetClosesAt?: number; submit?: (call: number) => number | null }) {
  const st = {
    clock: 0, message: '', nonce: '', box: false, answered: '' as string, answerAt: Infinity,
    calls: [] as Array<{ at: number; session: string; text: string }>, keys: [] as string[],
  };
  sendMock.mockImplementation(async (_s: string, m: string) => {
    st.message = m;
    st.nonce = m.match(/\[SBOT_REQ\]\s+(\S+)/)![1];
    return { success: true };
  });
  spawnMock.mockImplementation((cmd: string, args: string[]) => {
    if (cmd === 'tmux' && args[0] === 'send-keys') {
      const k = args.at(-1)!;
      st.keys.push(k);
      if (k === 'C-u') st.box = false;
    }
    return { status: 0, stderr: '' };
  });
  submitFake.fn = async (session, text) => {
    st.calls.push({ at: st.clock, session, text });
    const code = opts.submit ? opts.submit(st.calls.length) : 0;
    if (code === 0) {
      st.box = false;
      st.answerAt = st.clock + (opts.answerAfterSubmitMs ?? 2_000);
    }
    return { exitCode: code };
  };
  paneMock.mockImplementation(async (sess: string) => {
    if (sess === 'ist--w') {
      return opts.targetClosesAt !== undefined && st.clock >= opts.targetClosesAt ? '● done\n\n> ' : 'ctx';
    }
    if (st.clock >= opts.pasteAt && !st.answered && !st.box && st.calls.length === 0 && !st.keys.includes('C-u')) st.box = true;
    if (st.clock >= st.answerAt) st.answered = st.nonce;
    const above = st.answered ? [`● [SBOT_DECISION] ${st.nonce} approve`] : [];
    const busy = st.clock < (opts.busyUntil ?? 0);
    return screen(st.box ? FOLDED : '❯', busy ? BUSY_STATUS : IDLE_STATUS, above);
  });
  return st;
}

const ctx = { targetSession: 'ist--w', content: 'ctx', request: { type: 'bash', action: 'execute', target: 'ls', fullMatch: '', isQuestion: true } } as any;
function run(st: { clock: number }, stopAt = 3_600_000) {
  const s = new SessionStrategy({ pollInterval: 1_000, clearAfterDecision: false } as any);
  vi.spyOn(s as any, 'sleep').mockImplementation(async (ms: unknown) => {
    st.clock += Number(ms);
    if (st.clock > stopAt) throw new Error('still waiting');
  });
  return s.decide(ctx);
}

beforeEach(() => {
  vi.clearAllMocks();
  paneMock.mockReset();
  sendMock.mockReset();
  spawnMock.mockReset();
  submitFake.fn = undefined;
});
afterAll(() => { submitFake.fn = undefined; });

describe('a paste drawn after the check in sendRequest', () => {
  it('is submitted with the exact request, once, and the decision is accepted', async () => {
    const st = pane({ pasteAt: 20_000 });
    const r = await run(st);
    expect(r.decision).toBe('approve');
    expect(st.calls).toHaveLength(1);
    expect(st.calls[0].session).toBe(new SessionStrategy({} as any)['getApproverSessionName']('ist--w'));
    expect(st.calls[0].text).toBe(st.message);
    expect(st.calls[0].at).toBeGreaterThanOrEqual(20_000);
    expect(sendMock).toHaveBeenCalledTimes(1); // never pasted again
    expect(st.keys).not.toContain('C-u');
  });

  it('exit 3 is tried again, spaced apart, until it submits', async () => {
    const st = pane({ pasteAt: 10_000, submit: (n) => (n < 3 ? 3 : 0) });
    expect((await run(st)).decision).toBe('approve');
    expect(st.calls).toHaveLength(3);
    expect(st.calls[1].at - st.calls[0].at).toBeGreaterThanOrEqual(SUBMIT_RECHECK_INTERVAL_MS);
    expect(st.calls[2].at - st.calls[1].at).toBeGreaterThanOrEqual(SUBMIT_RECHECK_INTERVAL_MS);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['exit 3 (still in the box)', 3],
    ['exit 9 (other text)', 9],
    ['exit 5 (dialog)', 5],
    ['not installed', null],
  ])('%s every time → approver-input-stuck after the limit, box cleared, not resent', async (_name, code) => {
    const st = pane({ pasteAt: 10_000, submit: () => code });
    const r = await run(st);
    expect(r.decision).toBe('escalate');
    expect(r.reason).toMatch(/^approver-input-stuck: request still in the approver input box after Enter/);
    expect(r.reason).toContain(`tried ${SUBMIT_MAX_ATTEMPTS} time(s), last exit ${code ?? 'none'}`);
    expect(st.calls).toHaveLength(SUBMIT_MAX_ATTEMPTS);
    expect(st.keys).toContain('C-u');
    expect(sendMock).toHaveBeenCalledTimes(1);
  });
});

describe('when submit is not called', () => {
  it('the bot is working: no call while busy, called once it is idle', async () => {
    const st = pane({ pasteAt: 10_000, busyUntil: 60_000 });
    expect((await run(st)).decision).toBe('approve');
    expect(st.calls).toHaveLength(1);
    expect(st.calls[0].at).toBeGreaterThanOrEqual(60_000);
  });

  it('the bot works for a long time: no escalation, no call (no time limit)', async () => {
    const st = pane({ pasteAt: 10_000, busyUntil: Infinity });
    await expect(run(st, 3_600_000)).rejects.toThrow('still waiting');
    expect(st.calls).toEqual([]);
  });

  it('the answer arrived: no call', async () => {
    const st = pane({ pasteAt: Infinity });
    st.answerAt = 4_000;
    expect((await run(st)).decision).toBe('approve');
    expect(st.calls).toEqual([]);
  });

  it('an empty box: no call, no escalation, however long (no time limit)', async () => {
    const st = pane({ pasteAt: Infinity });
    await expect(run(st, 3_600_000)).rejects.toThrow('still waiting');
    expect(st.calls).toEqual([]);
  });

  it('after a submit: no more calls, however long the answer takes (no time limit)', async () => {
    const st = pane({ pasteAt: 10_000, answerAfterSubmitMs: Infinity });
    await expect(run(st, 3_600_000)).rejects.toThrow('still waiting');
    expect(st.calls).toHaveLength(1);
  });

  it('the judged prompt closed: discarded, no call', async () => {
    const st = pane({ pasteAt: 20_000, targetClosesAt: 15_000 });
    const r = await run(st);
    expect(r.discarded).toBe(true);
    expect(st.calls).toEqual([]);
  });
});

describe('another request submitted by mistake (a fold is matched by line count only)', () => {
  it("its decision has another nonce: not accepted, nothing decided for this request", async () => {
    const st = pane({ pasteAt: 10_000 });
    const base = paneMock.getMockImplementation()!;
    paneMock.mockImplementation(async (sess: string) => {
      const s = await base(sess);
      return sess === 'ist--w' ? s : s.replace(`[SBOT_DECISION] ${st.nonce} approve`, '[SBOT_DECISION] req-other-1 approve');
    });
    await expect(run(st, 120_000)).rejects.toThrow('still waiting');
    expect(st.calls).toHaveLength(1);
  });
});

describe('runImessengerSubmit against a stand-in CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sbot-submit-'));
  const bin = join(dir, 'imessenger');
  const out = join(dir, 'seen');
  const script = (body: string) => {
    writeFileSync(bin, `#!/bin/sh\n${body}\n`);
    chmodSync(bin, 0o755);
  };
  const withBin = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = process.env.SMON_IMESSENGER_BIN;
    process.env.SMON_IMESSENGER_BIN = bin;
    try { return await fn(); } finally {
      if (prev === undefined) delete process.env.SMON_IMESSENGER_BIN; else process.env.SMON_IMESSENGER_BIN = prev;
    }
  };

  it('passes the session and the exact text on stdin (no added newline), and the exit code back', async () => {
    script(`printf '%s|%s|%s|%s' "$1" "$2" "$3" "$IST_MESSENGER_CALLER" > ${out}.args; cat > ${out}; echo nope >&2; exit 9`);
    const r = await withBin(() => runImessengerSubmit('appr', 'line one\nline two'));
    expect(r.exitCode).toBe(9);
    expect(r.error).toBe('nope');
    expect(readFileSync(`${out}.args`, 'utf-8')).toBe('submit|appr|--text-stdin|sbot');
    expect(readFileSync(out, 'utf-8')).toBe('line one\nline two');
  });

  it('exit 0', async () => {
    script('cat > /dev/null; exit 0');
    expect((await withBin(() => runImessengerSubmit('appr', 'x'))).exitCode).toBe(0);
  });

  it('a CLI that never reads stdin: no crash', async () => {
    script('exit 3');
    expect((await withBin(() => runImessengerSubmit('appr', 'x'.repeat(200_000)))).exitCode).toBe(3);
  });

  it('a hang is killed at the limit', async () => {
    script('exec sleep 30');
    const r = await withBin(() => runImessengerSubmit('appr', 'x', 100));
    expect(r.exitCode).toBeNull();
    expect(r.error).toContain('timed out');
  });

  it('not installed: no exit code, no throw', async () => {
    const prev = process.env.SMON_IMESSENGER_BIN;
    process.env.SMON_IMESSENGER_BIN = join(dir, 'missing');
    const r = await runImessengerSubmit('appr', 'x');
    if (prev === undefined) delete process.env.SMON_IMESSENGER_BIN; else process.env.SMON_IMESSENGER_BIN = prev;
    expect(r.exitCode).toBeNull();
  });
});
