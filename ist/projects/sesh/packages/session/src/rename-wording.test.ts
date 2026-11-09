/**
 * @ist/sesh-session - `isesh rename` user-facing wording (no backend-specific 'tmux').
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@ist/loggable-core', () => ({
  AdapterRegistry: { tryGet: vi.fn(), listTypes: () => [] },
  FileSystemRegistry: vi.fn(),
}));
vi.mock('@ist/sesh-core', () => ({}));

const ok = { config: true, prompts: false, logs: false, activeFile: false };
vi.mock('./session', () => ({
  listSessions: vi.fn(() => ['job-1', 'job-2', 'other']),
  getSession: vi.fn(),
  createSession: vi.fn(),
  saveSession: vi.fn(),
  setSessionField: vi.fn(),
  deleteSession: vi.fn(() => ({ success: true, data: ok })),
  archiveSession: vi.fn(),
  sessionExists: vi.fn(),
  renameSession: vi.fn(),
}));
vi.mock('./logsession', () => ({
  startSession: vi.fn(),
  passthrough: vi.fn(),
  getRunningSessionNames: vi.fn(async () => new Set(['job-2'])),
  isTmuxSessionRunning: vi.fn(async (n: string) => n === 'live'),
}));

import { handleRename } from './commands';
import { renameSession } from './session';

let out: string[];
beforeEach(() => {
  vi.clearAllMocks();
  out = [];
  vi.spyOn(console, 'log').mockImplementation((m: unknown) => { out.push(String(m)); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('handleRename output wording', () => {
  it("reports the renamed live terminal session as 'terminal-session' (not 'tmux')", async () => {
    vi.mocked(renameSession).mockResolvedValueOnce({
      success: true,
      data: { config: true, prompts: false, logs: false, activeSession: false, metadata: false, tmux: true },
    } as never);
    expect(await handleRename('a', 'b')).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('Updated: config, terminal-session');
    expect(text).not.toMatch(/tmux/i);
  });
});
