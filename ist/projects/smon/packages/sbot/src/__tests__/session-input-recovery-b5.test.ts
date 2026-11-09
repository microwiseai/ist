import { describe, it, expect, vi, beforeEach } from 'vitest';

// Recovery of a request stuck in the approver's input box. Drives
// SessionStrategy against a fake approver pane (no tmux/isesh).
// 2.7.0-beta.3 (intended change): stale box → C-u (Esc ×2 cannot remove the
// `[Pasted text]` placeholder); stuck after Enter → extra Enter only (no clear,
// no resend), still stuck → C-u + escalate.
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
import { SessionStrategy, RETRY_ENTER_DELAYS_MS } from '../strategies/session.js';
import { approverBusy } from '../approverScreen.js';

const paneMock = capturePane as unknown as ReturnType<typeof vi.fn>;
const sendMock = send as unknown as ReturnType<typeof vi.fn>;
const spawnMock = spawnSync as unknown as ReturnType<typeof vi.fn>;

const RULE = '─'.repeat(60);
const screen = (above: string[], box: string[], footer = '  ? for shortcuts') => [...above, '', RULE, ...box, RULE, footer, ''].join('\n');
const APPROVER = 'ist--sbot-w-approver';

/**
 * Fake approver pane.
 *   box      : '' | 'stale' (an earlier paste) | 'paste' (this request, unsubmitted)
 *   ignoreEnters : how many Enters on a pasted request are swallowed (the bug)
 *   escClears    : Esc ×2 empties the box (default false: the placeholder survives Esc, the real bug)
 *   cuClears     : C-u empties the box (default true)
 *   menuOnEmptyEsc: a double Esc on an EMPTY box opens a menu (rewind)
 *   menuAfterClear: the clear leaves a menu open
 *   busy     : status line shows `esc to interrupt`
 */
function fakePane(o: { box?: '' | 'stale' | 'paste'; ignoreEnters?: number; escClears?: boolean; cuClears?: boolean; menuOnEmptyEsc?: boolean; menuAfterClear?: boolean; busy?: boolean } = {}) {
  const st = { box: o.box ?? '', ignore: o.ignoreEnters ?? 0, escClears: o.escClears ?? false, cuClears: o.cuClears ?? true, cu: 0, menu: false, nonce: '', decided: false, escapes: 0, keys: [] as string[] };
  let escRun = 0;
  sendMock.mockImplementation(async (_s: string, m: string, opts: { submit?: boolean }) => {
    st.keys.push(`paste(submit=${opts?.submit !== false})`);
    st.nonce = m.match(/\[SBOT_REQ\]\s+(\S+)/)![1];
    st.box = 'paste';
    if (opts?.submit !== false) enter();
    return { success: true };
  });
  function enter() {
    st.keys.push('Enter');
    escRun = 0;
    if (st.box !== 'paste') return;
    if (st.ignore > 0) { st.ignore--; return; }
    st.box = '';
    st.decided = true;
  }
  spawnMock.mockImplementation((cmd: string, args: string[]) => {
    if (cmd !== 'tmux' || args[0] !== 'send-keys') return { status: 0, stderr: '' };
    const k = args.at(-1)!;
    if (args.includes('/clear')) { st.keys.push('/clear'); return { status: 0, stderr: '' }; }
    if (k === 'Enter') { enter(); return { status: 0, stderr: '' }; }
    if (k === 'C-u') {
      st.keys.push('C-u'); st.cu++;
      if (st.box && st.cuClears) { st.box = ''; if (o.menuAfterClear) st.menu = true; }
      return { status: 0, stderr: '' };
    }
    if (k === 'Escape') {
      st.keys.push('Escape'); st.escapes++;
      if (st.menu) { st.menu = false; escRun = 0; return { status: 0, stderr: '' }; }
      escRun++;
      if (escRun === 2) {
        if (st.box && st.escClears) { st.box = ''; if (o.menuAfterClear) st.menu = true }
        else if (!st.box && o.menuOnEmptyEsc) st.menu = true;
        escRun = 0;
      }
    }
    return { status: 0, stderr: '' };
  });
  paneMock.mockImplementation(async (sess: string) => {
    if (sess === 'ist--w') return 'ctx';
    const status = o.busy ? '  ✻ Thinking… (esc to interrupt)' : '  ? for shortcuts';
    if (st.menu) return screen([], ['❯ '], 'Enter to select · Esc to cancel');
    if (st.decided) return screen(['> [PERMISSION REQUEST]', `  [SBOT_REQ] ${st.nonce}`, `[SBOT_DECISION] ${st.nonce} approve`], ['❯ '], status);
    const box = st.box === 'stale' ? ['❯ [Pasted text #1 +60 lines]'] : st.box === 'paste' ? [`❯ [PERMISSION REQUEST]`, `[SBOT_REQ] ${st.nonce}`] : ['❯ '];
    return screen(['✻ Welcome to Claude Code'], box, status);
  });
  return st;
}

const ctx = { targetSession: 'ist--w', content: 'ctx', request: { type: 'bash', action: 'execute', target: 'ls', fullMatch: '', isQuestion: true } } as any;
function newStrategy(opts: Record<string, unknown> = {}) {
  const s = new SessionStrategy({ pollInterval: 1, ...opts });
  vi.spyOn(s as any, 'sleep').mockResolvedValue(undefined);
  return s;
}

beforeEach(() => {
  vi.clearAllMocks();
  paneMock.mockReset();
  sendMock.mockReset();
  spawnMock.mockReset();
});

describe('stale request in the box before send (C-u)', () => {
  it('C-u clears it, then the request is sent normally and decided', async () => {
    const st = fakePane({ box: 'stale' });
    const r = await newStrategy({ clearAfterDecision: false }).decide(ctx);
    expect(r.decision).toBe('approve');
    expect(st.keys.slice(0, 2)).toEqual(['C-u', 'paste(submit=true)']);
    expect(st.escapes).toBe(0);
  });

  it('C-u does not clear it (3 tries) → escalate (before send), nothing pasted', async () => {
    const st = fakePane({ box: 'stale', cuClears: false });
    const r = await newStrategy().decide(ctx);
    expect(r.decision).toBe('escalate');
    expect(r.reason).toMatch(/^approver-input-stuck: an earlier sbot request .* C-u did not clear it/);
    expect(sendMock).not.toHaveBeenCalled();
    expect(st.keys).toEqual(['C-u', 'C-u', 'C-u']);
  });

  it('busy approver → no keys at all, escalate', async () => {
    const st = fakePane({ box: 'stale', busy: true });
    const r = await newStrategy().decide(ctx);
    expect(r.decision).toBe('escalate');
    expect(r.reason).toContain('approver busy, not cleared');
    expect(st.keys).toEqual([]);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('a menu left open after C-u is closed with one Escape, then the request goes out', async () => {
    const st = fakePane({ box: 'stale', menuAfterClear: true });
    const r = await newStrategy({ clearAfterDecision: false }).decide(ctx);
    expect(st.keys.slice(0, 3)).toEqual(['C-u', 'Escape', 'paste(submit=true)']);
    expect(st.menu).toBe(false);
    expect(r.decision).toBe('approve');
  });
});

describe('request stuck after Enter ([Pasted text] left) → extra Enter only', () => {
  it('first extra Enter submits it → decided; pasted ONCE, no clear', async () => {
    const st = fakePane({ ignoreEnters: 2 }); // send + backup Enter swallowed (paste not processed yet)
    const s = newStrategy({ clearAfterDecision: false });
    const r = await s.decide(ctx);
    expect(r.decision).toBe('approve');
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(st.keys).toEqual(['paste(submit=true)', 'Enter', 'Enter', 'Enter']);
    expect(st.cu).toBe(0);
    expect((s as any).sleep).toHaveBeenCalledWith(RETRY_ENTER_DELAYS_MS[0]);
  });

  it('second extra Enter submits it → decided', async () => {
    const st = fakePane({ ignoreEnters: 3 });
    const r = await newStrategy({ clearAfterDecision: false }).decide(ctx);
    expect(r.decision).toBe('approve');
    expect(st.keys).toEqual(['paste(submit=true)', 'Enter', 'Enter', 'Enter', 'Enter']);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });

  it('never submitted → C-u empties the box, escalate, NOT resent', async () => {
    const st = fakePane({ ignoreEnters: 99 });
    const r = await newStrategy().decide(ctx);
    expect(r.decision).toBe('escalate');
    expect(r.reason).toMatch(/^approver-input-stuck: request still in the approver input box after Enter — Enter pressed 2 more time\(s\), still in the box, not resent; input box cleared \(C-u\)/);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(st.box).toBe('');
    expect(st.keys).toEqual(['paste(submit=true)', 'Enter', 'Enter', 'Enter', 'Enter', 'C-u']);
  });

  it('busy after the stuck paste → no extra keys', async () => {
    const st = fakePane({ ignoreEnters: 99, busy: true });
    const r = await newStrategy().decide(ctx);
    expect(r.decision).toBe('escalate');
    expect(r.reason).toContain('approver busy, no extra Enter');
    expect(st.keys).toEqual(['paste(submit=true)', 'Enter', 'Enter']);
    expect(sendMock).toHaveBeenCalledTimes(1);
  });
});

describe('/clear of the previous decision is awaited before the next paste', () => {
  it('second decide does not look at / paste into the approver until the first /clear finished', async () => {
    fakePane();
    const s = newStrategy();
    let release!: (v: boolean) => void;
    const clearSpy = vi.spyOn(s as any, 'clearApproverContext')
      .mockImplementationOnce(() => new Promise<boolean>((r) => { release = r; }))
      .mockImplementation(async () => true);

    expect((await s.decide(ctx)).decision).toBe('approve');
    expect(clearSpy).toHaveBeenCalledTimes(1);
    const pastesAfterFirst = sendMock.mock.calls.length;

    const second = s.decide(ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(sendMock.mock.calls.length).toBe(pastesAfterFirst); // still waiting for /clear
    release(true);
    expect((await second).decision).toBe('approve');
    expect(sendMock.mock.calls.length).toBe(pastesAfterFirst + 1);
  });
});

describe('approverBusy (pure)', () => {
  it('esc to interrupt on the status line → busy; scrollback mention does not count', () => {
    expect(approverBusy(screen([], ['❯ '], '  ✻ Thinking… (esc to interrupt)'))).toBe(true);
    expect(approverBusy(screen(['user said: press esc to interrupt', ...Array(10).fill('x')], ['❯ ']))).toBe(false);
    expect(approverBusy('')).toBe(false);
  });
});
