/**
 * `isesh list` option wiring against the REAL program in cli.ts (not a re-built copy):
 * running-only is the default, `-a/--all` shows everything, `-r/--running` stays accepted
 * (deprecated) and options are forwarded verbatim to @ist/sesh-session handleList.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

vi.mock('@ist/sesh-session', () => ({ handleList: vi.fn().mockResolvedValue(0) }));
vi.mock('@ist/sesh-prompt', () => ({ handlePrompt: vi.fn().mockReturnValue(0) }));
vi.mock('@ist/loggable-core', () => ({ FileSystemRegistry: vi.fn() }));
vi.mock('./passthrough.js', () => ({ passthrough: vi.fn().mockResolvedValue(0) }));

import * as session from '@ist/sesh-session';

describe('isesh list options', () => {
  const origArgv = process.argv;
  let run: (args: string[]) => Promise<number>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let stdout: string;

  beforeAll(async () => {
    process.argv = ['node', 'isesh', '--version'];
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const w = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    ({ run } = await import('./cli.js'));
    await new Promise((r) => setTimeout(r, 0));
    w.mockRestore();
    process.argv = origArgv;
  });

  afterAll(() => exitSpy.mockRestore());

  beforeEach(() => {
    vi.clearAllMocks();
    stdout = '';
    // Real process.exit never returns: throw so commander stops after printing help.
    exitSpy.mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdout += String(chunk);
      return true;
    });
  });

  const lastOpts = () => vi.mocked(session.handleList).mock.calls.at(-1)?.[0] as Record<string, unknown>;

  it('bare `list` passes no all/running flags (handler defaults to running-only)', async () => {
    await run(['list']);
    expect(session.handleList).toHaveBeenCalledTimes(1);
    expect(lastOpts().all).toBeUndefined();
    expect(lastOpts().running).toBeUndefined();
  });

  it.each([['-a'], ['--all']])('`list %s` forwards all=true', async (flag) => {
    await run(['list', flag]);
    expect(lastOpts().all).toBe(true);
  });

  it('`list -r` (deprecated) is still accepted and forwarded', async () => {
    await run(['list', '-r']);
    expect(lastOpts().running).toBe(true);
  });

  it('`list -a -p x --json` forwards every option', async () => {
    await run(['list', '-a', '-p', 'tda-worker', '--json']);
    expect(lastOpts()).toMatchObject({ all: true, profile: 'tda-worker', json: true });
  });

  it('flushStream resolves immediately when nothing is buffered, else after the write callback', async () => {
    const { flushStream } = await import('./cli.js');
    const idle = { writableLength: 0, destroyed: false, write: vi.fn() } as unknown as NodeJS.WriteStream;
    await flushStream(idle);
    expect(idle.write).not.toHaveBeenCalled();

    let cb: (() => void) | undefined;
    const busy = {
      writableLength: 1024,
      destroyed: false,
      write: vi.fn((_c: string, done: () => void) => { cb = done; return false; }),
    } as unknown as NodeJS.WriteStream;
    let resolved = false;
    const p = flushStream(busy).then(() => { resolved = true; });
    await Promise.resolve();
    expect(resolved).toBe(false);
    cb!();
    await p;
    expect(resolved).toBe(true);
  });

  it('help advertises -a/--all and marks -r deprecated', async () => {
    await run(['list', '--help']);
    expect(stdout).toMatch(/-a, --all\s+Show all sessions/);
    expect(stdout).toMatch(/-r, --running\s+\[deprecated\]/);
  });
});
