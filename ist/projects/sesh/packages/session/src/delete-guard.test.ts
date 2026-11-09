/**
 * @ist/sesh-session - `isesh delete` refuses running sessions (single + pattern).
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

import { handleDelete, handleDeletePattern } from './commands';
import { deleteSession } from './session';

let out: string[];
let err: string[];
beforeEach(() => {
  vi.clearAllMocks();
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((m: unknown) => { out.push(String(m)); });
  vi.spyOn(console, 'error').mockImplementation((m: unknown) => { err.push(String(m)); });
});

describe('handleDelete running guard', () => {
  it('refuses a running session and never calls deleteSession', async () => {
    expect(await handleDelete('live')).toBe(1);
    expect(err.join('\n')).toMatch(/is running\. Stop it first/);
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it('deletes a stopped session and reports the new artifact kinds', async () => {
    vi.mocked(deleteSession).mockReturnValueOnce({
      success: true,
      data: { ...ok, prompts: true, activeFile: true },
    });
    expect(await handleDelete('dead')).toBe(0);
    expect(out.join('\n')).toContain('Cleaned: config, prompts, active-file');
  });
});

describe('handleDeletePattern running guard', () => {
  it('skips running matches', async () => {
    expect(await handleDeletePattern('job-*')).toBe(0);
    expect(vi.mocked(deleteSession).mock.calls.map((c) => c[0])).toEqual(['job-1']);
    expect(out.join('\n')).toMatch(/job-2: skipped \(running\)/);
    expect(out.join('\n')).toMatch(/1 deleted, 0 failed, 1 skipped \(running\)/);
  });

  it('dry run lists running matches separately', async () => {
    await handleDeletePattern('job-*', { dryRun: true });
    const text = out.join('\n');
    expect(text).toMatch(/matching 'job-\*' \(1\)/);
    expect(text).toMatch(/Skipped \(running, 1\)/);
    expect(deleteSession).not.toHaveBeenCalled();
  });
});
