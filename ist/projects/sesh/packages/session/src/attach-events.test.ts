/**
 * switchboard R6 — `isesh attach` writes attach.start / attach.end to the messenger event log.
 * Uses the REAL @ist/messenger-events writer against a temp IST_MESSENGER_EVENTLOG_DIR;
 * the interactive tmux attach is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const mockAttach = vi.fn();

vi.mock('@ist/loggable-core', () => ({
  LoggableSession: class {
    constructor(public name: string) {}
    async attach() {
      return mockAttach();
    }
  },
  createRegistryFromWorkspace: vi.fn().mockReturnValue({
    loadActiveSession: vi.fn().mockReturnValue(null),
  }),
  tmuxSessionExists: vi.fn().mockResolvedValue(true),
}));

vi.mock('@ist/terminal-display', () => ({
  setProcessTitle: vi.fn(),
  resetTerminalTabTitle: vi.fn(),
}));

import { eventLog } from '@ist/messenger-events';
import { attachSession } from './logsession';
import { tmuxSessionExists } from '@ist/loggable-core';

let dir: string;

function lines(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
    for (const l of readFileSync(join(dir, f), 'utf-8').split('\n')) if (l.trim()) out.push(JSON.parse(l));
  }
  return out;
}

const flush = () => new Promise((r) => setTimeout(r, 10));

describe('attachSession — messenger event log (attach.start / attach.end)', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sesh-attach-evlog-'));
    process.env.IST_MESSENGER_EVENTLOG = '1';
    process.env.IST_MESSENGER_EVENTLOG_DIR = dir;
    mockAttach.mockReset().mockResolvedValue(undefined);
    vi.mocked(tmuxSessionExists).mockResolvedValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env.IST_MESSENGER_EVENTLOG = '0';
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes attach.start before the attach and attach.end after it returns', async () => {
    let linesDuringAttach: Record<string, unknown>[] = [];
    mockAttach.mockImplementation(async () => {
      await flush();
      linesDuringAttach = lines();
    });

    const rc = await attachSession('worker-1');
    await flush();

    expect(rc).toBe(0);
    expect(linesDuringAttach.map((l) => l.event)).toEqual(['attach.start']);

    const all = lines();
    expect(all.map((l) => l.event)).toEqual(['attach.start', 'attach.end']);
    for (const l of all) {
      expect(l).toMatchObject({ v: 1, to: 'worker-1', from: 'human:attach', via: 'cli', caller: 'isesh', ok: true });
      expect(l).not.toHaveProperty('body');
    }
    expect(typeof all[1].durationMs).toBe('number');
    expect(all[1].durationMs as number).toBeGreaterThanOrEqual(0);
  });

  it('records attach.end ok:false when attach fails, return code unchanged', async () => {
    mockAttach.mockRejectedValue(new Error('Cannot attach'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const rc = await attachSession('worker-2');
    await flush();

    expect(rc).toBe(1);
    const end = lines().find((l) => l.event === 'attach.end')!;
    expect(end).toMatchObject({ ok: false, to: 'worker-2' });
    expect(String(end.reason)).toContain('Cannot attach');
  });

  it('does not log when the session is not running (no attach happened)', async () => {
    vi.mocked(tmuxSessionExists).mockResolvedValue(false);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await attachSession('gone')).toBe(1);
    await flush();
    expect(lines()).toEqual([]);
  });

  it('a throwing writer does not change the result or print anything', async () => {
    vi.spyOn(eventLog, 'scope').mockImplementation(() => {
      throw new Error('boom');
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await attachSession('worker-3')).toBe(0);
    expect(mockAttach).toHaveBeenCalledTimes(1);
    expect(err).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('a rejecting writer does not change the result (no unhandled rejection)', async () => {
    vi.spyOn(eventLog, 'scope').mockRejectedValue(new Error('async boom'));

    expect(await attachSession('worker-4')).toBe(0);
    await flush();
  });

  it('an unwritable log dir does not change the result', async () => {
    // A path under a regular file → mkdir/append fail with ENOTDIR.
    writeFileSync(join(dir, 'not-a-dir'), '');
    process.env.IST_MESSENGER_EVENTLOG_DIR = join(dir, 'not-a-dir', 'evlog');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await attachSession('worker-5')).toBe(0);
    await flush();
    expect(console.error).not.toHaveBeenCalled();
  });
});
