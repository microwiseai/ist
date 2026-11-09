import { describe, it, expect, vi, beforeEach } from 'vitest';
import { approverWorkspace } from '../approverScreen.js';

// Mock the process spawn + tmux + messenger so ensureApproverSession() runs
// without touching a real session.
vi.mock('child_process', () => ({
  spawnSync: vi.fn(() => ({ status: 0, stderr: '' })),
}));
vi.mock('../tmux.js', () => ({
  sessionExists: vi.fn(async () => false), // force the spawn path
  capturePane: vi.fn(async () => ''),
}));
vi.mock('@ist/basic-messenger', () => ({
  send: vi.fn(async () => ({ success: true })),
}));

import { spawnSync } from 'child_process';
// tmux-dip executor injection: backend tmux argv → the spawnSync mock (as before the migration).
import { setTerminalExecutor } from '../terminal.js';
setTerminalExecutor({ async runArgv(file: string, args: string[]) { const r = (spawnSync as any)(file, args); if (r?.status) throw new Error(`exit ${r.status}`); return { stdout: '', stderr: '' }; } });
import { SessionStrategy } from '../strategies/session.js';

function newStrategy(opts: Record<string, unknown>) {
  const s = new SessionStrategy({ workspace: '/ws', ...opts } as any);
  // `sleep` is awaited for 10s after a successful spawn (session init wait);
  // stub it out so the test does not actually wait. (Was `sleepSync`, a busy-wait,
  // now replaced by an async `sleep`.)
  vi.spyOn(s as any, 'sleep').mockResolvedValue(undefined);
  return s;
}

describe('SessionStrategy approver CLI override (isesh start --cli)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('injects `-p sbot --cli codex` when approverCli is set (profile/bypass preserved)', async () => {
    const s = newStrategy({ profile: 'sbot', approverCli: 'codex' });
    await (s as any).ensureApproverSession('ist--worker');

    expect(spawnSync).toHaveBeenCalledWith(
      'isesh',
      ['start', 'sbot-worker-approver', '-p', 'sbot', '-w', approverWorkspace(), '-d', '--cli', 'codex'],
      expect.any(Object)
    );
    // `-p sbot` is retained → the profile (permissionMode:bypassPermissions +
    // sbot system prompt) still applies; only the CLI binary changes.
    const args = (spawnSync as any).mock.calls[0][1] as string[];
    expect(args).toEqual(expect.arrayContaining(['-p', 'sbot']));
  });

  it('omits `--cli` when approverCli is unset (backward compatible)', async () => {
    const s = newStrategy({ profile: 'sbot' });
    await (s as any).ensureApproverSession('ist--worker');

    const args = (spawnSync as any).mock.calls[0][1] as string[];
    expect(args).toEqual(['start', 'sbot-worker-approver', '-p', 'sbot', '-w', approverWorkspace(), '-d']);
    expect(args).not.toContain('--cli');
  });
});
