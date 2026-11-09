import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

/**
 * 2026-11-03 'approver-input-stuck' reports (sesh-mgr-beta3, claude-code
 * v2.1.317, sbot 2.6.10 in the running smon). The approver transcript showed
 * that neither "stuck" request was stuck. The TUI applied the queued
 * paste + Enter 5.9 s / 6.8 s after the send:
 *   req-mw0ds6x0-l: escalated as stuck 07:43:19.654Z, reached the approver 07:43:21.958Z
 *   req-mw0e823y-s: escalated as stuck 07:55:40.220Z, reached the approver 07:55:40.573Z
 * 2.6.10 checked the box at ~3 s and then sent Esc ×2. The lagging TUI applied
 * that Esc AFTER the submit, which interrupted the request (never answered) and
 * put it back in the box. So the next request found "an earlier sbot request"
 * there (07:47, 08:00 'before send' escalations), and the box was empty by the
 * time a human looked.
 *
 * The fake pane below queues every key and applies them IN ORDER `lagMs` late
 * (virtual clock driven by the strategy's sleep). Screens are built from the
 * real v2.1.317 approver screen (fixtures/claude-2.1.317).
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
import { setTerminalExecutor } from '../terminal.js';
setTerminalExecutor({ async runArgv(file: string, args: string[]) { const r = (spawnSync as any)(file, args); if (r?.status) throw new Error(`exit ${r.status}`); return { stdout: '', stderr: '' }; } });
import { send } from '@ist/basic-messenger';
import { SessionStrategy } from '../strategies/session.js';
import { approverInputHoldsRequest, approverInputText, approverBusy } from '../approverScreen.js';

const paneMock = capturePane as unknown as ReturnType<typeof vi.fn>;
const sendMock = send as unknown as ReturnType<typeof vi.fn>;
const spawnMock = spawnSync as unknown as ReturnType<typeof vi.fn>;

const IDLE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'claude-2.1.317', 'approver-idle-after-clear.txt'), 'utf-8');
const BYPASS = '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent';
/** The real screen with the box line (`❯`) and the status line replaced. */
function approverScreen(box: string, status: string, above: string[] = []): string {
  const lines = IDLE.replace(/\n$/, '').split('\n');
  const boxAt = lines.lastIndexOf('❯');
  lines[boxAt] = box;
  lines[lines.length - 1] = status;
  lines.splice(boxAt - 1, 0, ...above);
  return lines.join('\n') + '\n';
}

/** Time one approver capture takes (virtual). */
const CAPTURE_MS = 100;

type Key = { at: number; k: string; nonce?: string };

/**
 * Lagging approver TUI (Claude Code semantics). The paste is drawn in the box at
 * once (`[Pasted text #N +M lines]`), but the TUI needs `lagMs` to digest it: every
 * KEY sent meanwhile is applied in order right after that (later keys at once):
 *   Enter  → submits a pasted box (request running; answered `answerMs` later); no-op on an empty box
 *   Escape → interrupts a running, unanswered request: it is never answered and its text goes back into the box
 *   C-u    → empties the box (never interrupts)
 */
function laggingPane(lagMs: number, answerMs = 2_000) {
  const st = { lagMs, busyUntil: 0, clock: 0, queue: [] as Key[], box: null as string | null, running: null as null | { nonce: string; at: number }, answered: [] as string[], interrupted: [] as string[], keys: [] as string[], pastes: 0 };
  const push = (k: string, nonce?: string) => { st.keys.push(k); st.queue.push({ at: st.clock, k, nonce }); };
  function advance() {
    if (st.running && st.clock >= st.running.at + answerMs) { st.answered.push(st.running.nonce); st.running = null; }
    while (st.queue.length && Math.max(st.queue[0].at, st.busyUntil) <= st.clock) {
      const { k, nonce, at } = st.queue.shift()!;
      const t = Math.max(at, st.busyUntil);
      if (st.running && t >= st.running.at + answerMs) { st.answered.push(st.running.nonce); st.running = null; }
      if (k === 'paste') st.box = nonce!;
      else if (k === 'Enter') { if (st.box && !st.running) { st.running = { nonce: st.box, at: t }; st.box = null; } }
      else if (k === 'Escape') { if (st.running) { st.interrupted.push(st.running.nonce); st.box = st.running.nonce; st.running = null; } }
      else if (k === 'C-u') st.box = null;
    }
    if (st.running && st.clock >= st.running.at + answerMs) { st.answered.push(st.running.nonce); st.running = null; }
  }
  sendMock.mockImplementation(async (_s: string, m: string, opts: { submit?: boolean }) => {
    st.pastes++;
    // The paste is drawn at once (the 2.6.10 check saw it in the box at ~3 s); the keys after it lag.
    st.keys.push('paste');
    advance();
    if (!st.running) st.box = m.match(/\[SBOT_REQ\]\s+(\S+)/)![1];
    st.busyUntil = st.clock + st.lagMs; // the TUI digests the paste; keys sent meanwhile apply right after
    if (opts?.submit !== false) push('Enter');
    return { success: true };
  });
  spawnMock.mockImplementation((cmd: string, args: string[]) => {
    if (cmd !== 'tmux' || args[0] !== 'send-keys') return { status: 0, stderr: '' };
    const k = args.at(-1)!;
    if (args.includes('/clear')) { st.keys.push('/clear'); return { status: 0, stderr: '' }; }
    if (k === 'Enter' || k === 'Escape' || k === 'C-u') push(k);
    return { status: 0, stderr: '' };
  });
  paneMock.mockImplementation(async (sess: string) => {
    if (sess === 'ist--w') return 'ctx';
    st.clock += CAPTURE_MS; // a tmux capture takes time
    advance();
    const above = st.answered.map((n) => `● [SBOT_DECISION] ${n} approve`);
    const box = st.box ? '❯ [Pasted text #1 +45 lines]' : '❯';
    const status = st.running ? '  ✻ Germinating… (esc to interrupt)' : (st.box ? '  paste again to expand' : BYPASS);
    return approverScreen(box, status, above);
  });
  return st;
}

const ctx = { targetSession: 'ist--w', content: 'ctx', request: { type: 'bash', action: 'execute', target: 'ls', fullMatch: '', isQuestion: true } } as any;
function newStrategy(st: { clock: number }) {
  const s = new SessionStrategy({ pollInterval: 200, clearAfterDecision: false } as any);
  vi.spyOn(s as any, 'sleep').mockImplementation(async (ms: unknown) => { st.clock += Number(ms); });
  return s;
}

beforeEach(() => {
  vi.clearAllMocks();
  paneMock.mockReset();
  sendMock.mockReset();
  spawnMock.mockReset();
});

describe('real v2.1.317 approver screen (fixture)', () => {
  it('idle after /clear: empty box, not busy; the same box with a pasted request holds it', () => {
    expect(approverInputText(IDLE)).toBe('');
    expect(approverInputHoldsRequest(IDLE)).toBe(false);
    expect(approverBusy(IDLE)).toBe(false);
    const pasted = approverScreen('❯ [Pasted text #1 +45 lines]', '  paste again to expand');
    expect(approverInputHoldsRequest(pasted)).toBe(true);
  });
});

describe('11-03: lagging approver TUI (keys applied in order, late)', () => {
  it('6.8 s lag (req-mw0ds6x0-l): not stuck — submitted within the Enter-retry window, decided, no Escape / C-u', async () => {
    const st = laggingPane(6_800);
    const r = await newStrategy(st).decide(ctx);
    expect(r.decision).toBe('approve');
    expect(st.keys).not.toContain('Escape');
    expect(st.keys).not.toContain('C-u');
    expect(st.interrupted).toEqual([]);
    expect(st.pastes).toBe(1); // nothing resent
  });

  it('5.9 s lag (req-mw0e823y-s): submitted during the first extra Enter round → decided, no Escape', async () => {
    const st = laggingPane(5_900);
    const r = await newStrategy(st).decide(ctx);
    expect(r.decision).toBe('approve');
    expect(r.reason ?? '').not.toMatch(/approver-input-stuck/);
    expect(st.keys).not.toContain('Escape');
  });

  it('submit lands just before retryEnter looks (pane busy with OUR request) → treated as submitted', async () => {
    // backup Enter at 0.5 s, sendRequest's check at ~3.1 s (box still full); lag 3.15 s →
    // retryEnter's first look (~3.2 s) sees the pane busy with OUR request and an empty box.
    // Before 11-03 this escalated 'approver busy, no extra Enter'.
    const st = laggingPane(3_150);
    const r = await newStrategy(st).decide(ctx);
    expect(r.decision).toBe('approve');
    expect(st.keys.filter((k) => k === 'Enter')).toHaveLength(2); // paste's Enter + backup Enter only
  });

  it('lag beyond the window → escalates, but never interrupts the late request and the NEXT request is not blocked (no cascade)', async () => {
    const st = laggingPane(15_000);
    const s = newStrategy(st);
    const r1 = await s.decide(ctx);
    expect(r1.decision).toBe('escalate');
    expect(r1.reason).toMatch(/^approver-input-stuck: request still in the approver input box after Enter/);
    expect(st.keys).not.toContain('Escape');
    st.clock += 30_000; // the late keys play out: the request is submitted, C-u lands on an empty box
    st.lagMs = 0; // the approver has caught up
    const r2 = await s.decide(ctx);
    expect(r2.decision).toBe('approve');
    expect(st.interrupted).toEqual([]);
    expect(st.answered).toHaveLength(2); // the late first request was answered too (nobody waited for it)
    expect(r2.reason ?? '').not.toMatch(/earlier sbot request/);
  });

  it('the 2.6.10 mechanism, for the record: an Escape applied after the late submit interrupts it and refills the box', () => {
    const st = laggingPane(6_800);
    st.box = 'req-x';
    st.busyUntil = 6_800;
    st.queue.push({ at: 0, k: 'Enter' }, { at: 3_500, k: 'Escape' }, { at: 3_500, k: 'Escape' });
    st.clock = 11_000;
    return paneMock('ist--sbot-w-approver').then((screen: string) => {
      expect(st.interrupted).toEqual(['req-x']);
      expect(approverInputHoldsRequest(screen)).toBe(true); // → next request: "an earlier sbot request is still in the box"
    });
  });
});
