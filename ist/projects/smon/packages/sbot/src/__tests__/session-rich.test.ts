import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock tmux/messenger so we can drive checkForResponse via the pane content.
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
// tmux-dip executor injection: backend tmux argv → the spawnSync mock (as before the migration).
import { spawnSync } from 'child_process';
import { setTerminalExecutor } from '../terminal.js';
setTerminalExecutor({ async runArgv(file: string, args: string[]) { const r = (spawnSync as any)(file, args); if (r?.status) throw new Error(`exit ${r.status}`); return { stdout: '', stderr: '' }; } });
import { SessionStrategy } from '../strategies/session.js';
import { parseSbotDecision } from '../strategies/decisionParser.js';

const paneMock = capturePane as unknown as ReturnType<typeof vi.fn>;

function newStrategy() {
  const s = new SessionStrategy({ workspace: '/ws', timeout: 3000, pollInterval: 10 });
  vi.spyOn(s as any, 'sleep').mockResolvedValue(undefined);
  return s;
}

/** Drive decide(); capture the sent request message + feed back a nonce-matched decision. */
async function drive(
  s: SessionStrategy,
  content: string,
  decisionForNonce: (n: string) => string
) {
  const messenger = await import('@ist/basic-messenger');
  const sendMock = messenger.send as unknown as ReturnType<typeof vi.fn>;
  let sentMessage = '';
  sendMock.mockImplementation(async (_session: string, message: string) => {
    sentMessage = message;
    const m = message.match(/\[SBOT_REQ\]\s+(\S+)/);
    const nonce = m ? m[1] : '';
    paneMock.mockResolvedValue(decisionForNonce(nonce));
    return { success: true };
  });
  const result = await s.decide({
    targetSession: 'ist--worker',
    content,
    request: { type: 'bash', target: 'mytool --run' } as any,
  });
  return { result, sentMessage };
}

describe('WS4 Track2 — SessionStrategy rich responses (additive)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('formatRequest enumerates parsed options + advertises the rich grammar', async () => {
    const s = newStrategy();
    const content = 'Do you want to proceed?\n❯ 1. Yes\n  2. No, and tell Claude what to do differently';
    const { sentMessage } = await drive(s, content, (n) => `[SBOT_DECISION] ${n} approve`);
    expect(sentMessage).toContain('Options');
    expect(sentMessage).toContain('1) Yes');
    expect(sentMessage).toContain('select N');
    expect(sentMessage).toContain('multiSelect');
    expect(sentMessage).toContain('selectThenText');
  });

  it('omits the Options block when nothing parses (legacy request shape preserved)', async () => {
    const s = newStrategy();
    const { sentMessage } = await drive(s, 'just some context, no menu', (n) => `[SBOT_DECISION] ${n} approve`);
    expect(sentMessage).not.toContain('\nOptions');
    // still advertises the grammar + nonce echo
    expect(sentMessage).toContain('[SBOT_REQ]');
    expect(sentMessage).toContain('select N');
  });

  it('rich select response → decision=approve + structured{select,3}', async () => {
    const s = newStrategy();
    const { result } = await drive(
      s,
      '❯ 1. Yes\n  2. No',
      (n) => `[SBOT_DECISION] ${n} select 3\n[SBOT_REASON] third is safest`
    );
    expect(result.decision).toBe('approve');
    expect(result.reason).toBe('third is safest');
    expect((result as any).structured).toEqual({ kind: 'select', index: 3 });
  });

  it('rich multiSelect response → structured indices', async () => {
    const s = newStrategy();
    const { result } = await drive(s, 'menu', (n) => `[SBOT_DECISION] ${n} multiSelect 1,3`);
    expect(result.decision).toBe('approve');
    expect((result as any).structured).toEqual({ kind: 'multiSelect', indices: [1, 3] });
  });

  it('H1 REGRESSION: the real formatRequest instruction cannot self-match as a decision', () => {
    // The exact message the approver session receives must NOT be parseable as an
    // approval — otherwise checkForResponse would false-approve on the prompt echo
    // before the bot ever decides (the H1 safety regression).
    const s = newStrategy();
    const nonce = 'req-h1-echo-1';
    const msg = (s as any).formatRequest(
      {
        targetSession: 'ist--worker',
        content: 'Do you want to proceed?\n❯ 1. Yes\n  2. No',
        request: { type: 'bash', target: 'x' },
      },
      nonce
    ) as string;
    // Sanity: the instruction really does contain the marker + real nonce somewhere.
    expect(msg).toContain('[SBOT_DECISION]');
    expect(msg).toContain(nonce);
    // But it must NOT parse as a decision.
    expect(parseSbotDecision(msg, nonce)).toBeNull();
  });

  it('H1 REGRESSION (e2e): prompt echo in the pane must not approve; bot decision wins', async () => {
    const s = newStrategy();
    // The bot echoes the prompt then answers with a real select on a later line.
    // freshest-wins must pick the bot select, and the echo must never approve.
    const { result } = await drive(
      s,
      '❯ 1. Yes\n  2. No',
      (n) =>
        `[SBOT_DECISION] <nonce> <approve | reject | select N | ...>\n` + // echoed instruction
        `[SBOT_DECISION] ${n} select 2\n[SBOT_REASON] option 2`
    );
    expect(result.decision).toBe('approve');
    expect((result as any).structured).toEqual({ kind: 'select', index: 2 });
    expect(result.reason).toBe('option 2');
  });

  it('LEGACY REGRESSION: plain approve still yields structured{approve} without breaking decision/reason', async () => {
    const s = newStrategy();
    const { result } = await drive(s, 'ctx', (n) => `[SBOT_DECISION] ${n} approve\n[SBOT_REASON] ok`);
    expect(result.decision).toBe('approve');
    expect(result.reason).toBe('ok');
    expect((result as any).structured).toEqual({ kind: 'approve' });
  });
});
