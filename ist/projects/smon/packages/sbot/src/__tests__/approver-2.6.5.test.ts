import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

// Approver tests drive SessionStrategy without real tmux/isesh.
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
import { SessionStrategy } from '../strategies/session.js';
import { approverBlocker, approverWorkspace, approverWorkspaceTrusted } from '../approverScreen.js';
import { createSessionJudgeLLM } from '../judge/sessionLlm.js';
import { Judge } from '../judge/judge.js';
import { detectPermissionRequest } from '../patterns.js';
import { detectDialogTitle } from '../dialogTitle.js';

const FX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-2.1.296');
const fx = (n: string) => readFileSync(join(FX, n), 'utf8');
const paneMock = capturePane as unknown as ReturnType<typeof vi.fn>;
const sendMock = send as unknown as ReturnType<typeof vi.fn>;
const spawnMock = spawnSync as unknown as ReturnType<typeof vi.fn>;

// Real capture: `isesh start … -p sbot -w ~/.ist/sbot/workspace -d`, 12 s later
// (Claude Code v2.1.296, folder not yet trusted).
const TRUST = fx('approver-trust-dialog.txt');

describe('approver folder (bug 2026-10-10: approver started in the worker folder)', () => {
  it('fixed neutral folder ~/.ist/sbot/workspace', () => {
    expect(approverWorkspace()).toMatch(/\/\.ist\/sbot\/workspace$/);
  });

  it('isesh start uses the neutral folder, never the caller workspace / cwd', async () => {
    const { sessionExists } = await import('../tmux.js');
    (sessionExists as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(false);
    const s = new SessionStrategy({ workspace: '/worker/repo', pollInterval: 1 });
    vi.spyOn(s as any, 'sleep').mockResolvedValue(undefined);
    sendMock.mockImplementation(async (_s: string, m: string) => {
      const n = m.match(/\[SBOT_REQ\]\s+(\S+)/)![1];
      paneMock.mockImplementation(async (sess: string) => (sess === 'ist--w' ? 'ctx' : `[SBOT_DECISION] ${n} approve`));
      return { success: true };
    });
    await s.decide({ targetSession: 'ist--w', content: 'ctx', request: { type: 'bash', action: 'execute', target: 'ls', fullMatch: '', isQuestion: true } });
    const start = spawnMock.mock.calls.find((c) => c[0] === 'isesh')![1] as string[];
    expect(start[start.indexOf('-w') + 1]).toBe(approverWorkspace());
    expect(start).not.toContain('/worker/repo');
  });

  it('approverWorkspaceTrusted reads Claude state read-only', () => {
    expect([true, false, null]).toContain(approverWorkspaceTrusted());
  });

  it('public API (@ist/sbot) exports the approver folder + trust check for smon-cli', async () => {
    const lib = await import('../lib.js');
    expect(lib.approverWorkspace).toBe(approverWorkspace);
    expect(lib.approverWorkspaceTrusted).toBe(approverWorkspaceTrusted);
    expect(typeof lib.approverBlocker).toBe('function');
    expect(typeof lib.approverBlockedReason).toBe('function');
  });
});

describe('approverBlocker — never type into a dialog', () => {
  it('real trust dialog → "folder trust dialog"', () => {
    expect(approverBlocker(TRUST)).toBe('folder trust dialog');
  });

  it('a permission / other dialog at the bottom → "dialog"', () => {
    const d = ['some output', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend'].join('\n');
    expect(approverBlocker(d)).toBe('dialog');
  });

  it('idle approver (input box) and request text echoed higher up → ready', () => {
    const idle = ['[SBOT_DECISION] req-1 approve', 'Context:', ' Do you want to proceed?', ' ❯ 1. Yes', 'Esc to cancel · Tab to amend',
      ...Array.from({ length: 16 }, (_, i) => `line ${i}`), '─'.repeat(40), '❯ ', '─'.repeat(40), '  ? for shortcuts'].join('\n');
    expect(approverBlocker(idle)).toBeNull();
    expect(approverBlocker('')).toBeNull();
  });
});

describe('SessionStrategy: trust/other dialog on the approver → escalate, no keys sent', () => {
  beforeEach(() => vi.clearAllMocks());

  it('trust dialog → escalate with reason + setup hint; nothing sent, no /clear', async () => {
    paneMock.mockResolvedValue(TRUST);
    const s = new SessionStrategy({ pollInterval: 1 });
    const r = await s.decide({ targetSession: 'ist--w', content: 'x', request: { type: 'bash', action: 'execute', target: 'ls', fullMatch: '', isQuestion: true } });
    expect(r.decision).toBe('escalate');
    expect(r.reason).toMatch(/folder trust dialog — request not sent/);
    expect(r.reason).toMatch(/sbot approver-setup/);
    expect(sendMock).not.toHaveBeenCalled();
    expect(spawnMock.mock.calls.some((c) => c[0] === 'tmux')).toBe(false); // no backup Enter, no /clear
  });
});

describe('judge session adapter: trust dialog → aborted, nothing sent', () => {
  it('returns approver-dialog; Judge escalates with the reason', async () => {
    const sent: string[] = [];
    const llm = createSessionJudgeLLM({ exists: () => true, start: () => true, send: (_s, m) => (sent.push(m), true), capture: () => TRUST, sleep: async () => {} });
    const out = await llm.ask('m', { nonce: 'x', tier: 'judge', model: {} });
    expect(out).toMatchObject({ aborted: 'approver-dialog' });
    expect(sent).toHaveLength(0);
    const req = { pending: 'p1', session: { name: 'w' }, gate: { effect: 'none', reason: '' }, window: { text: 'Do you want to proceed?' } } as never;
    const r = await new Judge({ llm, nonce: () => 'x' }).decide(req);
    expect(r.output.mode).toBe('escalate');
    expect((r.output as { why: string }).why).toMatch(/folder trust dialog.*sbot approver-setup/);
  });
});

describe('WebFetch permission dialog (Claude Code v2.1.296)', () => {
  // Real escalation edu-mgr-r-mcp-20261010-085847-038 ("Unparseable/unknown").
  const FETCH = fx('webfetch-parallel-1of2.txt');

  it('typed as fetch with the URL as target (stale Bash header above is ignored)', () => {
    expect(detectDialogTitle(FETCH)).toMatchObject({ kind: 'fetch', title: 'Fetch', counter: { index: 1, total: 2 }, target: 'https://openai.com/index/chatgpt-plugins/' });
    expect(detectPermissionRequest(FETCH)).toMatchObject({ type: 'fetch', action: 'fetch', target: 'https://openai.com/index/chatgpt-plugins/', isQuestion: true });
  });

  it('a wrapped long URL is joined; no url line → fetch without target', () => {
    const sep = '╌'.repeat(40);
    const base = ['─'.repeat(40), ' Fetch', ' Claude wants to fetch content from example.com', sep];
    const tail = [sep, ' Do you want to allow Claude to fetch this content?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel · Tab to amend'];
    const wrapped = [...base, ' url: https://example.com/a/very/long/path/that/', ' wraps/onto/the/next/line?q=1', ' prompt: summarize it', ...tail].join('\n');
    expect(detectPermissionRequest(wrapped)?.target).toBe('https://example.com/a/very/long/path/that/wraps/onto/the/next/line?q=1');
    const noUrl = [...base, ' prompt: summarize it', ...tail].join('\n');
    const r = detectPermissionRequest(noUrl)!;
    expect(r.type).toBe('fetch');
    expect(r.target).toBeUndefined();
  });
});
