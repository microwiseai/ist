/**
 * Regression guard: `isesh state` and `isesh start --state` are REMOVED (state decoupling).
 * isesh registers no `state` command, so it is treated like any other unknown command
 * (handed to the passthrough, which rejects it); `start --state` is an unknown option.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

vi.mock('@ist/sesh-session', () => ({}));
vi.mock('@ist/sesh-prompt', () => ({ handlePrompt: vi.fn().mockReturnValue(0) }));
vi.mock('@ist/loggable-core', () => ({ FileSystemRegistry: vi.fn() }));
vi.mock('./passthrough.js', () => ({ passthrough: vi.fn().mockResolvedValue(0) }));

import { passthrough } from './passthrough.js';

class ExitCalled extends Error {
  constructor(public code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

describe('state removed from isesh', () => {
  const origArgv = process.argv;
  let run: (args: string[]) => Promise<number>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let stdout: string;
  let stderr: string;

  beforeAll(async () => {
    process.argv = ['node', 'isesh', '--version'];
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const logSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    ({ run } = await import('./cli.js'));
    await new Promise((r) => setTimeout(r, 0));
    logSpy.mockRestore();
    process.argv = origArgv;
  });

  afterAll(() => {
    exitSpy.mockRestore();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    stdout = '';
    stderr = '';
    exitSpy.mockImplementation(((code?: number) => {
      throw new ExitCalled(code);
    }) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      stdout += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderr += String(chunk);
      return true;
    });
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      stderr += a.join(' ') + '\n';
    });
  });

  it('`state ...` is not a registered command (goes the unknown-command route)', async () => {
    vi.mocked(passthrough).mockResolvedValueOnce(1);
    const code = await run(['state', 'get', 'k', '--scope', 'global']);
    expect(code).toBe(1);
    expect(passthrough).toHaveBeenCalledWith(['state', 'get', 'k', '--scope', 'global']);
  });

  it('`start --state k=v` is an unknown option', async () => {
    expect(await run(['start', 'w', '--state', 'k=v'])).toBe(1);
    expect(stderr).toMatch(/unknown option '--state'/);
  });

  it('top-level --help and start --help no longer mention state', async () => {
    await run(['--help']).catch(() => undefined);
    expect(stdout).toMatch(/^\s+prompt\b/m);
    expect(stdout).not.toMatch(/^\s+state\b/m);
    stdout = '';
    await run(['start', '--help']).catch(() => undefined);
    expect(stdout).toMatch(/--env-var/);
    expect(stdout).not.toMatch(/--state/);
  });
});
