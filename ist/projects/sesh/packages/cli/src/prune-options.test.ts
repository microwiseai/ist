/**
 * `isesh prune` / `isesh delete` wiring against the REAL program in cli.ts.
 * Owner rule: there is NO flag that lets managers be pruned.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

vi.mock('@ist/sesh-session', () => ({
  handlePrune: vi.fn().mockResolvedValue(0),
  handleDelete: vi.fn().mockResolvedValue(0),
  handleDeletePattern: vi.fn().mockResolvedValue(0),
}));
vi.mock('@ist/sesh-prompt', () => ({ handlePrompt: vi.fn().mockReturnValue(0) }));
vi.mock('@ist/loggable-core', () => ({ FileSystemRegistry: vi.fn() }));
vi.mock('./passthrough.js', () => ({ passthrough: vi.fn().mockResolvedValue(0) }));

import * as session from '@ist/sesh-session';

class ExitCalled extends Error {
  constructor(public code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

describe('isesh prune / delete wiring', () => {
  const origArgv = process.argv;
  let run: (args: string[]) => Promise<number>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let stdout: string;
  let stderr: string;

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
    stderr = '';
    exitSpy.mockImplementation(((code?: number) => {
      throw new ExitCalled(code);
    }) as never);
    vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { stdout += String(c); return true; });
    vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { stderr += String(c); return true; });
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { stderr += a.join(' ') + '\n'; });
  });

  const pruneCall = () => vi.mocked(session.handlePrune).mock.calls.at(-1) as [Record<string, unknown>, string[]];

  it('bare `prune` is a dry run with the 30d default', async () => {
    await run(['prune']);
    const [opts, names] = pruneCall();
    expect(opts.olderThan).toBe('30d');
    expect(opts.yes).toBeUndefined();
    expect(opts.profile).toBeUndefined();
    expect(names).toEqual([]);
  });

  it('forwards --older-than, repeatable -p, --orphans, --yes, -v, -j', async () => {
    await run(['prune', '--older-than', '60d', '-p', 'tda-worker', '-p', 'sbot', '--orphans', '--yes', '-v', '-j']);
    expect(pruneCall()[0]).toMatchObject({
      olderThan: '60d', profile: ['tda-worker', 'sbot'], orphans: true, yes: true, verbose: true, json: true,
    });
  });

  it('--restore without value = list; with batch + names = restore subset', async () => {
    await run(['prune', '--restore']);
    expect(pruneCall()[0].restore).toBe(true);
    await run(['prune', '--restore', 'prune-2026-10-01', 'w1', 'w2']);
    const [opts, names] = pruneCall();
    expect(opts.restore).toBe('prune-2026-10-01');
    expect(names).toEqual(['w1', 'w2']);
  });

  it.each([['--include-managers'], ['--force'], ['--all-profiles']])(
    'there is no manager override: `prune %s` is rejected and never dispatched',
    async (flag) => {
      const code = await run(['prune', flag]);
      expect(code).toBe(1);
      expect(stderr).toMatch(/unknown option/);
      expect(session.handlePrune).not.toHaveBeenCalled();
    },
  );

  it('help documents archive-first + manager protection', async () => {
    await run(['prune', '--help']).catch(() => undefined);
    expect(stdout).toMatch(/Archive-first: nothing is deleted/);
    expect(stdout).toMatch(/managers: profile tda-manager \(profile only — session names are not/);
    expect(stdout).not.toMatch(/-mgr/);
    expect(stdout).not.toMatch(/include-managers/);
  });

  it('delete awaits the (now async) handlers', async () => {
    vi.mocked(session.handleDelete).mockResolvedValueOnce(1);
    await expect(run(['delete', 'x'])).resolves.toBe(1); // ExitCalled(1) caught by run()
    expect(session.handleDelete).toHaveBeenCalledWith('x', expect.any(Object));
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
