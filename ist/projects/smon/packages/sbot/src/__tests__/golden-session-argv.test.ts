import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * tmux-dip regression gate (1): the tmux ARGV that SessionStrategy emits on the
 * approver session (backup Enter, Esc ×2 input-box clear, menu-closing Escape,
 * `/clear` + Enter). Expected arrays are FIXED (captured from the legacy
 * `spawnSync('tmux', argv)` calls); only the capture harness may change.
 */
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
// Harness (post-migration): backend tmux argv → the spawnSync mock (tmuxCalls() unchanged).
import { setTerminalExecutor } from '../terminal.js';
setTerminalExecutor({ async runArgv(file: string, args: string[]) { const r = (spawnSync as any)(file, args); if (r?.status) throw new Error(`exit ${r.status}`); return { stdout: '', stderr: '' }; } });
import { send } from '@ist/basic-messenger';
import { SessionStrategy } from '../strategies/session.js';

const paneMock = capturePane as unknown as ReturnType<typeof vi.fn>;
const sendMock = send as unknown as ReturnType<typeof vi.fn>;
const spawnMock = spawnSync as unknown as ReturnType<typeof vi.fn>;

/** Every tmux argv, in order. */
const tmuxCalls = (): string[][] =>
  spawnMock.mock.calls.filter((c) => c[0] === 'tmux').map((c) => c[1] as string[]);

const RULE = '─'.repeat(60);
const screen = (above: string[], box: string[], footer = '  ? for shortcuts') => [...above, '', RULE, ...box, RULE, footer, ''].join('\n');
const A = 'ist--sbot-w-approver';
const ctx = { targetSession: 'ist--w', content: 'ctx', request: { type: 'bash', action: 'execute', target: 'ls', fullMatch: '', isQuestion: true } } as any;

function newStrategy(opts: Record<string, unknown> = {}) {
  const s = new SessionStrategy({ pollInterval: 1, ...opts });
  vi.spyOn(s as any, 'sleep').mockResolvedValue(undefined);
  return s;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('golden: SessionStrategy tmux argv', () => {
  it('stale box → C-u, paste, backup Enter, decision, /clear + Enter', async () => {
    let nonce = '';
    let stale = true;
    sendMock.mockImplementation(async (_s: string, m: string) => {
      nonce = m.match(/\[SBOT_REQ\]\s+(\S+)/)![1];
      return { success: true };
    });
    spawnMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === 'tmux' && args.at(-1) === 'C-u') stale = false;
      return { status: 0, stderr: '' };
    });
    paneMock.mockImplementation(async (sess: string) => {
      if (sess === 'ist--w') return 'ctx';
      if (stale) return screen([], ['❯ [Pasted text #1 +60 lines]']);
      if (nonce) return screen([`  [SBOT_REQ] ${nonce}`, `[SBOT_DECISION] ${nonce} approve`], ['❯ ']);
      return screen([], ['❯ ']);
    });

    const r = await newStrategy({ clearAfterDecision: true }).decide(ctx);
    expect(r.decision).toBe('approve');
    expect(tmuxCalls()).toEqual([
      ['send-keys', '-t', A, 'C-u'],
      ['send-keys', '-t', A, 'Enter'],
      ['send-keys', '-t', A, '/clear', 'Enter'],
    ]);
  });

  it('C-u leaves a menu open → one Escape closes it', async () => {
    let menu = false;
    spawnMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === 'tmux' && args.at(-1) === 'C-u') menu = true;
      else if (cmd === 'tmux' && args.at(-1) === 'Escape') menu = false;
      return { status: 0, stderr: '' };
    });
    paneMock.mockImplementation(async () =>
      menu ? screen([], ['❯ '], 'Enter to select · Esc to cancel') : screen([], ['❯ [Pasted text #1 +60 lines]'])
    );
    const s = newStrategy();
    await (s as any).clearInputBox(A);
    expect(tmuxCalls()).toEqual([
      ['send-keys', '-t', A, 'C-u'],
      ['send-keys', '-t', A, 'Escape'],
    ]);
  });
});
