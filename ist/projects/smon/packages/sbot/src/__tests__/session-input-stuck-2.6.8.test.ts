import { describe, it, expect, vi, beforeEach } from 'vitest';

// Drives SessionStrategy without real tmux/isesh (2.6.8: one input-box check
// after the request's Enter and after /clear).
vi.mock('child_process', () => ({
  spawnSync: vi.fn(() => ({ status: 0, stderr: '' })),
}));
vi.mock('../tmux.js', () => ({
  sessionExists: vi.fn(async () => true),
  capturePane: vi.fn(async () => ''),
}));
vi.mock('@ist/basic-messenger', () => ({
  send: vi.fn(async () => ({ success: true })),
}));

import { capturePane } from '../tmux.js';
import { spawnSync } from 'child_process';
// tmux-dip executor injection: backend tmux argv → the spawnSync mock (as before the migration).
import { setTerminalExecutor } from '../terminal.js';
setTerminalExecutor({ async runArgv(file: string, args: string[]) { const r = (spawnSync as any)(file, args); if (r?.status) throw new Error(`exit ${r.status}`); return { stdout: '', stderr: '' }; } });
import { send } from '@ist/basic-messenger';
import {
  SessionStrategy,
  APPROVER_INIT_WAIT_MS,
  SUBMIT_CHECK_DELAY_MS,
} from '../strategies/session.js';
import { approverInputText, approverInputHoldsRequest } from '../approverScreen.js';

const paneMock = capturePane as unknown as ReturnType<typeof vi.fn>;
const sendMock = send as unknown as ReturnType<typeof vi.fn>;
const spawnMock = spawnSync as unknown as ReturnType<typeof vi.fn>;

const RULE = '─'.repeat(60);
/** A Claude Code screen: scrollback above, input box between two rules, footer. */
const screen = (above: string[], box: string[]) =>
  [...above, '', RULE, ...box, RULE, '  ? for shortcuts', ''].join('\n');

const IDLE = screen(['✻ Welcome to Claude Code'], ['❯ ']);
const STUCK_PLACEHOLDER = screen(['✻ Welcome to Claude Code'], ['❯ [Pasted text #1 +41 lines]']);
const stuckFull = (nonce: string) =>
  screen([], ['❯ [PERMISSION REQUEST]', `[SBOT_REQ] ${nonce}`, 'Session: ist--w', '  selectThenText 2 | ...']);
// Submitted: the request is echoed in scrollback, the box is empty again.
const submitted = (nonce: string) =>
  screen(['> [PERMISSION REQUEST]', `  [SBOT_REQ] ${nonce}`, '', '✻ Thinking…'], ['❯ ']);

const ctx = {
  targetSession: 'ist--w',
  content: 'ctx',
  request: { type: 'bash', action: 'execute', target: 'ls', fullMatch: '', isQuestion: true },
} as any;

function newStrategy() {
  // 2.7.0: /clear is opt-in (default false) — these tests cover the opt-in path.
  const s = new SessionStrategy({ pollInterval: 1, clearAfterDecision: true });
  vi.spyOn(s as any, 'sleep').mockResolvedValue(undefined);
  return s;
}

const enterCalls = () =>
  spawnMock.mock.calls.filter((c) => c[0] === 'tmux' && (c[1] as string[]).at(-1) === 'Enter');
const clearCalls = () =>
  spawnMock.mock.calls.filter((c) => c[0] === 'tmux' && (c[1] as string[]).includes('/clear'));

describe('approverInputText / approverInputHoldsRequest (pure)', () => {
  it('empty box → not stuck', () => {
    expect(approverInputText(IDLE)).toBe('');
    expect(approverInputHoldsRequest(IDLE)).toBe(false);
  });
  it('paste placeholder in the box → stuck', () => {
    expect(approverInputHoldsRequest(STUCK_PLACEHOLDER)).toBe(true);
  });
  it('full request text (nonce) in the box → stuck', () => {
    expect(approverInputHoldsRequest(stuckFull('req-a-1'), 'req-a-1')).toBe(true);
  });
  it('request echoed in scrollback, empty box → not stuck', () => {
    expect(approverInputHoldsRequest(submitted('req-a-1'), 'req-a-1')).toBe(false);
  });
  it('rounded box sides are stripped', () => {
    const s = ['╭' + '─'.repeat(40) + '╮', '│ > [Pasted text #1 +3 lines] │', '╰' + '─'.repeat(40) + '╯'].join('\n');
    expect(approverInputText(s)).toBe('[Pasted text #1 +3 lines]');
    expect(approverInputHoldsRequest(s)).toBe(true);
  });
  it('blank / null screen → not stuck', () => {
    expect(approverInputHoldsRequest('')).toBe(false);
    expect(approverInputHoldsRequest(null)).toBe(false);
  });
});

describe('decide: one submit check after Enter (2.6.8)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    paneMock.mockReset();
    sendMock.mockReset();
  });

  it('request left in the input box through every extra Enter → escalate approver-input-stuck, no resend, no /clear (see session-input-recovery-b5)', async () => {
    const s = newStrategy();
    const sleep = (s as any).sleep as ReturnType<typeof vi.fn>;
    let sent = false;
    sendMock.mockImplementation(async () => { sent = true; return { success: true }; });
    paneMock.mockImplementation(async (sess: string) =>
      sess === 'ist--w' ? 'ctx' : sent ? STUCK_PLACEHOLDER : IDLE);

    const r = await s.decide(ctx);

    expect(r.decision).toBe('escalate');
    expect(r.reason).toMatch(/^approver-input-stuck: request still in the approver input box after Enter — Enter pressed 2 more time\(s\), still in the box, not resent; input box NOT cleared/);
    expect(r.reason).toContain('ist--sbot-w-approver');
    expect(enterCalls()).toHaveLength(3); // backup Enter + 2 extra Enters, no resend
    expect(clearCalls()).toHaveLength(0);
    expect(sleep).toHaveBeenCalledWith(SUBMIT_CHECK_DELAY_MS);
  });

  it('request submitted normally → waits for the decision and approves', async () => {
    const s = newStrategy();
    let nonce = '';
    sendMock.mockImplementation(async (_s: string, m: string) => {
      nonce = m.match(/\[SBOT_REQ\]\s+(\S+)/)![1];
      return { success: true };
    });
    paneMock.mockImplementation(async (sess: string) => {
      if (sess === 'ist--w') return 'ctx';
      if (!nonce) return IDLE;
      return submitted(nonce).replace('✻ Thinking…', `[SBOT_DECISION] ${nonce} approve`);
    });

    const r = await s.decide(ctx);

    expect(r.decision).toBe('approve');
    expect(enterCalls().length).toBeGreaterThanOrEqual(1);
  });

  it('earlier request still in the box before send → escalate, nothing sent', async () => {
    const s = newStrategy();
    paneMock.mockImplementation(async (sess: string) => (sess === 'ist--w' ? 'ctx' : STUCK_PLACEHOLDER));

    const r = await s.decide(ctx);

    expect(r.decision).toBe('escalate');
    expect(r.reason).toMatch(/^approver-input-stuck: an earlier sbot request/);
    expect(sendMock).not.toHaveBeenCalled();
    expect(enterCalls()).toHaveLength(0);
  });

  it('init wait stays a fixed 10s constant', () => {
    expect(APPROVER_INIT_WAIT_MS).toBe(10_000);
  });
});

describe('clearApproverContext: one check after /clear (log only)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    paneMock.mockReset();
  });

  it('box empty after /clear → true, no warning', async () => {
    const s = newStrategy();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    paneMock.mockResolvedValue(IDLE);
    expect(await (s as any).clearApproverContext('ist--w')).toBe(true);
    expect(clearCalls()).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('/clear left in the box → false, logged, no keys resent', async () => {
    const s = newStrategy();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    paneMock.mockResolvedValue(screen([], ['❯ [Pasted text #1 +41 lines]/clear']));
    expect(await (s as any).clearApproverContext('ist--w')).toBe(false);
    expect(clearCalls()).toHaveLength(1);
    expect(enterCalls()).toHaveLength(1); // the /clear's own Enter only
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/\/clear left text in the approver input box/));
    warn.mockRestore();
  });

  it('clearAfterDecision=false → no keys, no check', async () => {
    const s = new SessionStrategy({ clearAfterDecision: false });
    expect(await (s as any).clearApproverContext('ist--w')).toBe(true);
    expect(spawnMock).not.toHaveBeenCalled();
    expect(paneMock).not.toHaveBeenCalled();
  });
});
