import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock tmux/messenger so we can drive checkForResponse via the pane content.
vi.mock('child_process', () => ({
  spawnSync: vi.fn(() => ({ status: 0, stderr: '' })),
}));
vi.mock('../tmux.js', () => ({
  sessionExists: vi.fn(async () => true), // reuse path (no spawn / no sleep)
  capturePane: vi.fn(async () => ''),
}));
vi.mock('@ist/basic-messenger', () => ({
  send: vi.fn(async () => ({ success: true })),
}));

import { capturePane, sessionExists } from '../tmux.js';
// tmux-dip executor injection: backend tmux argv → the spawnSync mock (as before the migration).
import { spawnSync } from 'child_process';
import { setTerminalExecutor } from '../terminal.js';
setTerminalExecutor({ async runArgv(file: string, args: string[]) { const r = (spawnSync as any)(file, args); if (r?.status) throw new Error(`exit ${r.status}`); return { stdout: '', stderr: '' }; } });
import { SessionStrategy, samePendingPrompt } from '../strategies/session.js';

const paneMock = capturePane as unknown as ReturnType<typeof vi.fn>;
const existsMock = sessionExists as unknown as ReturnType<typeof vi.fn>;

/** A Claude Code Bash permission dialog (v2.1.296 layout). */
const SEP = '╌'.repeat(60);
const dialog = (cmd: string) =>
  ['● Bash(' + cmd + ')', '  ⎿  Waiting…', '', '─'.repeat(60), ' Bash command', ' do it', SEP, ' ' + cmd, SEP,
    ' This command requires approval', '', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend'].join('\n');

function newStrategy() {
  const s = new SessionStrategy({ workspace: '/ws', timeout: 3000, pollInterval: 10 });
  vi.spyOn(s as any, 'sleep').mockResolvedValue(undefined);
  return s;
}

/** Read the nonce the strategy embedded into the request it sent. */
async function captureSentNonce(s: SessionStrategy, decisionForNonce: (n: string) => string) {
  // formatRequest is private; drive a full decide() and intercept the sent message
  // to learn the nonce, then feed a matching decision back through capturePane.
  const messenger = await import('@ist/basic-messenger');
  const sendMock = messenger.send as unknown as ReturnType<typeof vi.fn>;

  let sentNonce = '';
  sendMock.mockImplementation(async (_session: string, message: string) => {
    const m = message.match(/\[SBOT_REQ\]\s+(\S+)/);
    sentNonce = m ? m[1] : '';
    // Once we know the nonce, arrange the pane to echo the decision the test wants.
    // The target pane keeps showing the same prompt ('some context').
    const decision = decisionForNonce(sentNonce);
    paneMock.mockImplementation(async (session: string) => (session === 'ist--worker' ? 'some context' : decision));
    return { success: true };
  });

  const result = await s.decide({
    targetSession: 'ist--worker',
    content: 'some context',
    request: { type: 'bash', target: 'mytool --run' } as any,
  });
  return { result, sentNonce };
}

describe('SessionStrategy per-request nonce (stale-decision guard)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('embeds a unique [SBOT_REQ] nonce and matches only that nonce', async () => {
    const s = newStrategy();
    const { result, sentNonce } = await captureSentNonce(
      s,
      (n) => `[SBOT_DECISION] ${n} approve\n[SBOT_REASON] looks safe`
    );
    expect(sentNonce).toMatch(/^req-/);
    expect(result.decision).toBe('approve');
    expect(result.reason).toBe('looks safe');
  });

  it('ignores a STALE decision from a previous round (different nonce)', async () => {
    const s = newStrategy();
    // Pane holds ONLY an old-round decision with a different nonce. The new
    // request nonce is never present → must NOT match; the wait only ends
    // when the approver session disappears (no time limit, 2.6.4).
    let polls = 0;
    existsMock.mockImplementation(async () => ++polls < 5);
    const { result } = await captureSentNonce(
      s,
      (_n) => `[SBOT_DECISION] req-stale-9 escalate\n[SBOT_REASON] old round`
    );
    expect(result.decision).toBe('escalate');
    expect(result.reason).toBe('approver session gone');
    existsMock.mockImplementation(async () => true);
  });

  it('picks the FRESH nonce even when a stale decision is also on screen', async () => {
    const s = newStrategy();
    const { result, sentNonce } = await captureSentNonce(
      s,
      (n) =>
        // Stale escalate from last round + this round's approve. Must pick approve.
        `[SBOT_DECISION] req-stale-9 escalate\n[SBOT_REASON] old\n` +
        `[SBOT_DECISION] ${n} approve\n[SBOT_REASON] fresh ok`
    );
    expect(sentNonce).toMatch(/^req-/);
    expect(result.decision).toBe('approve');
    expect(result.reason).toBe('fresh ok');
  });

  it('generates a different nonce on each decide() call', async () => {
    const s = newStrategy();
    const a = await captureSentNonce(s, (n) => `[SBOT_DECISION] ${n} approve`);
    const b = await captureSentNonce(s, (n) => `[SBOT_DECISION] ${n} approve`);
    expect(a.sentNonce).not.toBe(b.sentNonce);
  });
});

describe('SessionStrategy — no time limit; ends on decision / approver gone / prompt change', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    existsMock.mockImplementation(async () => true);
  });

  /** Approver pane answers after `answerAfter` polls; target pane per `targetAt(poll)`. */
  async function run(answerAfter: number, targetAt: (poll: number) => string, approverAlive = (_p: number) => true) {
    const s = new SessionStrategy({ workspace: '/ws', pollInterval: 1000 });
    let slept = 0;
    vi.spyOn(s as any, 'sleep').mockImplementation(async (ms: unknown) => { slept += ms as number; });
    const messenger = await import('@ist/basic-messenger');
    let nonce = '';
    (messenger.send as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (_s: string, m: string) => {
      nonce = m.match(/\[SBOT_REQ\]\s+(\S+)/)![1];
      return { success: true };
    });
    let polls = 0;
    paneMock.mockImplementation(async (session: string) => {
      if (session.startsWith('ist--sbot-')) {
        polls++;
        return polls > answerAfter ? `[SBOT_DECISION] ${nonce} approve` : 'thinking…';
      }
      return targetAt(polls);
    });
    existsMock.mockImplementation(async (session: string) => (session.startsWith('ist--sbot-') ? approverAlive(polls) : true));
    const screen = dialog('tmux kill-session -t probe');
    const result = await s.decide({
      targetSession: 'ist--worker',
      content: screen,
      request: { type: 'bash', action: 'execute', target: 'tmux kill-session -t probe', fullMatch: '', isQuestion: true },
    });
    return { result, slept };
  }

  it('a slow bot (well past the old 40s) still gets its decision applied', async () => {
    const screen = dialog('tmux kill-session -t probe');
    const { result, slept } = await run(120, () => screen);
    expect(result.decision).toBe('approve');
    expect(result.discarded).toBeUndefined();
    expect(slept).toBeGreaterThan(40000);
  });

  it('approver session gone → escalate "approver session gone"', async () => {
    const screen = dialog('tmux kill-session -t probe');
    const { result } = await run(Infinity, () => screen, (p) => p < 3);
    expect(result).toMatchObject({ decision: 'escalate', reason: 'approver session gone' });
  });

  it('target prompt answered/closed → result discarded', async () => {
    const screen = dialog('tmux kill-session -t probe');
    const { result } = await run(Infinity, (p) => (p < 4 ? screen : '● Bash(tmux kill-session -t probe)\n  ⎿  (No output)\n\n> '));
    expect(result).toMatchObject({ decision: 'escalate', discarded: true });
  });

  it('target prompt replaced by a DIFFERENT prompt → result discarded', async () => {
    const screen = dialog('tmux kill-session -t probe');
    const other = dialog('rm -rf build');
    const { result } = await run(Infinity, (p) => (p < 2 ? screen : other));
    expect(result).toMatchObject({ decision: 'escalate', discarded: true });
  });

  it('request text tells the bot to decide quickly and escalate when unsure', async () => {
    const messenger = await import('@ist/basic-messenger');
    const screen = dialog('tmux kill-session -t probe');
    await run(0, () => screen);
    const msg = (messenger.send as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(msg).toMatch(/do not spend much time/i);
    expect(msg).toMatch(/if you are not sure,\s+answer escalate immediately/);
  });
});

describe('samePendingPrompt', () => {
  const req = (target: string) => ({ type: 'bash' as const, action: 'execute', target, fullMatch: '', isQuestion: true });
  it('same dialog (scrollback differs) → still pending', () => {
    const a = dialog('ls -la');
    expect(samePendingPrompt(a, req('ls -la'), 'old scrollback line\n' + a)).toBe(true);
  });
  it('no prompt / different command → not pending', () => {
    expect(samePendingPrompt(dialog('ls -la'), req('ls -la'), '> ')).toBe(false);
    expect(samePendingPrompt(dialog('ls -la'), req('ls -la'), dialog('ls -la /etc'))).toBe(false);
  });
});
