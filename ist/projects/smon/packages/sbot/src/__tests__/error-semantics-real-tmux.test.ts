import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execSync, execFileSync } from 'child_process';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * tmux-dip gate "error behavior identical": every src/tmux.ts helper and the
 * SessionStrategy approver sends, against a REAL tmux, in three failure states:
 *   - no-session : a tmux server is running, the session does not exist
 *   - no-server  : no tmux server at all (empty TMUX_TMPDIR)
 *   - no-tmux    : the tmux binary is missing (PATH without tmux)
 * The LEGACY column runs the exact pre-2.7.0 `execSync('<shell string>')` code
 * (inlined below from commit 8ac6ec4^:src/tmux.ts) in the same environment.
 * Neither side has a timeout (legacy execSync/spawnSync had none either).
 */

import * as tmux from '../tmux.js';
import { SessionStrategy } from '../strategies/session.js';
import { terminal } from '../terminal.js';

/** The one session this test creates (backend createSession → `ist--errsem-other`). */
const OTHER = 'errsem-other';

const hasTmux = (() => { try { execFileSync('which', ['tmux']); return true; } catch { return false; } })();

/** Pre-migration implementation (verbatim command strings + try/catch results). */
const legacy = {
  isTmuxAvailable(): boolean { try { execSync('which tmux', { stdio: 'pipe' }); return true; } catch { return false; } },
  sessionExists(n: string): boolean { try { execSync(`tmux has-session -t "=${tmux.toTmuxSessionName(n)}" 2>/dev/null`, { stdio: 'pipe' }); return true; } catch { return false; } },
  listSessions(): string[] { try { return execSync('tmux list-sessions -F "#{session_name}"', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim().split('\n').filter(Boolean); } catch { return []; } },
  capturePane(n: string, w = 0, p = 0, l = 100): string { try { return execSync(`tmux capture-pane -t "=${tmux.toTmuxSessionName(n)}:${w}.${p}" -p -S -${l}`, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 }); } catch { return ''; } },
  captureVisiblePane(n: string): string { try { return execSync(`tmux capture-pane -t "=${tmux.toTmuxSessionName(n)}:0.0" -p`, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }); } catch { return ''; } },
  sendKeys(n: string, k: string, enter = true): boolean { try { execSync(`tmux send-keys -t "=${tmux.toTmuxSessionName(n)}:0.0" "${k}"${enter ? ' Enter' : ''}`, { stdio: 'pipe' }); return true; } catch { return false; } },
  sendKey(n: string, k: string): boolean { try { execSync(`tmux send-keys -t "=${tmux.toTmuxSessionName(n)}:0.0" "${k}"`, { stdio: 'pipe' }); return true; } catch { return false; } },
  sendApproval(n: string): boolean { try { execSync(`tmux send-keys -t "=${tmux.toTmuxSessionName(n)}:0.0" Enter`, { stdio: 'pipe' }); return true; } catch { return false; } },
  sendEscape(n: string): boolean { try { execSync(`tmux send-keys -t "=${tmux.toTmuxSessionName(n)}:0.0" Escape`, { stdio: 'pipe' }); return true; } catch { return false; } },
  getPaneDimensions(n: string): { width: number; height: number } | null { try { const [width, height] = execSync(`tmux display -t "=${tmux.toTmuxSessionName(n)}:0.0" -p "#{pane_width} #{pane_height}"`, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim().split(' ').map(Number); return { width, height }; } catch { return null; } },
};

const S = 'errsem-missing';

/** Both columns for every helper, in the current environment. */
async function both() {
  return {
    isTmuxAvailable: [legacy.isTmuxAvailable(), await tmux.isTmuxAvailable()],
    sessionExists: [legacy.sessionExists(S), await tmux.sessionExists(S)],
    listSessions: [legacy.listSessions(), await tmux.listSessions()],
    capturePane: [legacy.capturePane(S), await tmux.capturePane(S)],
    captureVisiblePane: [legacy.captureVisiblePane(S), await tmux.captureVisiblePane(S)],
    getLastLines: [legacy.capturePane(S, 0, 0, 50).split('\n').filter(Boolean), await tmux.getLastLines(S)],
    sendKeys: [legacy.sendKeys(S, 'x'), await tmux.sendKeys(S, 'x')],
    sendKey: [legacy.sendKey(S, 'Escape'), await tmux.sendKey(S, 'Escape')],
    sendApproval: [legacy.sendApproval(S), await tmux.sendApproval(S)],
    sendRejection: [legacy.sendKeys(S, 'n'), await tmux.sendRejection(S)],
    sendEscape: [legacy.sendEscape(S), await tmux.sendEscape(S)],
    getPaneDimensions: [legacy.getPaneDimensions(S), await tmux.getPaneDimensions(S)],
  } as Record<string, [unknown, unknown]>;
}

const EXPECTED_FAILURE: Record<string, unknown> = {
  sessionExists: false, capturePane: '', captureVisiblePane: '', getLastLines: [],
  sendKeys: false, sendKey: false, sendApproval: false, sendRejection: false, sendEscape: false,
  getPaneDimensions: null,
};

const saved = { TMUX_TMPDIR: process.env.TMUX_TMPDIR, TMUX: process.env.TMUX, PATH: process.env.PATH };
let dir = '';
const restore = () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
};

describe.skipIf(!hasTmux)('error semantics (real tmux): legacy === migrated', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'sbot-errsem-'));
    process.env.TMUX_TMPDIR = dir; // private, initially empty tmux socket dir
    delete process.env.TMUX;
  });
  afterAll(async () => {
    // Session cleanup only via the backend (no kill-server: the private server
    // exits by itself when its last session ends). Safety net if a test failed early.
    try { await terminal().killSession({ session: OTHER }); } catch { /* already gone */ }
    restore();
    // The mkdtemp dir is left in place (no deletion in tests — owner rule).
    console.log(`[error-semantics] private TMUX_TMPDIR left at ${dir}`);
  });

  it('no-server: identical, and the legacy failure values', async () => {
    const r = await both();
    for (const [k, [before, after]] of Object.entries(r)) expect(after, k).toEqual(before);
    for (const [k, v] of Object.entries(EXPECTED_FAILURE)) expect(r[k][1], k).toEqual(v);
    expect(r.listSessions[1]).toEqual([]);
    expect(r.isTmuxAvailable[1]).toBe(true);
  });

  it('no-session (server running): identical, and the legacy failure values', async () => {
    await terminal().createSession(OTHER, { command: 'sleep 60' });
    // Isolation proof (read-only): the session lives on the private socket inside the mkdtemp dir.
    const sock = join(dir, `tmux-${process.getuid?.() ?? 0}`, 'default');
    expect(execFileSync('tmux', ['-S', sock, 'list-sessions', '-F', '#{session_name}'], { encoding: 'utf-8' }).trim()).toBe('ist--errsem-other');
    let r: Awaited<ReturnType<typeof both>>;
    try {
      r = await both();
    } finally {
      await terminal().killSession({ session: OTHER }); // the server then exits by itself
    }
    for (const [k, [before, after]] of Object.entries(r)) expect(after, k).toEqual(before);
    const { getPaneDimensions: _quirk, ...rest } = EXPECTED_FAILURE;
    for (const [k, v] of Object.entries(rest)) expect(r[k][1], k).toEqual(v);
    // Legacy quirk, kept: `tmux display -t "=missing:0.0" -p …` exits 0 with empty
    // output when a server is running → { width: 0, height: undefined }, not null.
    expect(r.getPaneDimensions[1]).toEqual({ width: 0, height: undefined });
    expect(r.listSessions[1]).toEqual(['ist--errsem-other']);
  });

  it('no-tmux (binary missing): identical, isTmuxAvailable false, list []', async () => {
    process.env.PATH = dir; // no tmux, no which
    try {
      const r = await both();
      for (const [k, [before, after]] of Object.entries(r)) expect(after, k).toEqual(before);
      for (const [k, v] of Object.entries(EXPECTED_FAILURE)) expect(r[k][1], k).toEqual(v);
      expect(r.listSessions[1]).toEqual([]);
      expect(r.isTmuxAvailable[1]).toBe(false);
    } finally {
      process.env.PATH = saved.PATH;
    }
  });

  it('SessionStrategy approver sends never throw (legacy spawnSync never threw) — no-server / no-tmux', async () => {
    const s = new SessionStrategy({ idleStopMs: 0 });
    (s as any).sleep = async () => {};
    // clearInputBox = C-u (+ Escape) sends + captures; clearApproverContext = /clear Enter + capture.
    await expect((s as any).clearInputBox('ist--sbot-errsem-approver')).resolves.toBe(true);
    process.env.PATH = dir;
    try {
      await expect((s as any).clearInputBox('ist--sbot-errsem-approver')).resolves.toBe(true);
      const opt = new SessionStrategy({ idleStopMs: 0, clearAfterDecision: true });
      (opt as any).sleep = async () => {};
      await expect((opt as any).clearApproverContext('ist--errsem')).resolves.toBe(true);
    } finally {
      process.env.PATH = saved.PATH;
    }
  });
});
