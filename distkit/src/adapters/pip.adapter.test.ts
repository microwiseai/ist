/**
 * Pip install adapter — argv construction + failure handling via an INJECTED
 * spawn (no real pip, no network). Credential redaction is asserted. A
 * DISTKIT_E2E=1 real install is defined but skipped by default (network gate).
 */
import type { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { PipInstallAdapter, PipInstallError, redactUrlCredentials } from './pip.js';

type SpawnReturn = ReturnType<typeof spawnSync>;

/** A fake spawn that records each call (command/args/options) + returns a scripted result. */
function fakeSpawn(result: Partial<SpawnReturn>) {
  const calls: Array<{ command: string; args: string[]; options: unknown }> = [];
  const impl = ((command: string, args?: readonly string[], options?: unknown) => {
    calls.push({ command, args: [...((args as string[]) ?? [])], options });
    return { status: 0, stdout: '', stderr: '', pid: 1, output: [], signal: null, ...result } as SpawnReturn;
  }) as unknown as typeof spawnSync;
  return { impl, calls };
}

describe('PipInstallAdapter.buildArgs', () => {
  it('composes install + index-url + extra-index-url + target + extra args', () => {
    const adapter = new PipInstallAdapter({ pipCommand: ['python3', '-m', 'pip'] });
    const { command, args } = adapter.buildArgs({
      requirement: 'requests==2.31.0',
      indexUrl: 'https://proxy.example/simple/',
      extraIndexUrls: ['https://gitlab.example/pypi/simple/'],
      targetDir: '/tmp/site',
      extraArgs: ['--no-deps', '--require-hashes'],
    });
    expect(command).toBe('python3');
    expect(args).toEqual([
      '-m', 'pip', 'install', 'requests==2.31.0',
      '--index-url', 'https://proxy.example/simple/',
      '--extra-index-url', 'https://gitlab.example/pypi/simple/',
      '--target', '/tmp/site',
      '--no-deps', '--require-hashes',
    ]);
  });

  it('omits optional flags when not provided (public default index)', () => {
    const adapter = new PipInstallAdapter();
    const { command, args } = adapter.buildArgs({ requirement: 'flask' });
    expect(command).toBe('python3');
    expect(args).toEqual(['-m', 'pip', 'install', 'flask']);
  });

  it('honors a custom pipCommand (e.g. a venv pip)', () => {
    const adapter = new PipInstallAdapter({ pipCommand: ['/venv/bin/pip'] });
    const { command, args } = adapter.buildArgs({ requirement: 'x' });
    expect(command).toBe('/venv/bin/pip');
    expect(args).toEqual(['install', 'x']);
  });
});

describe('PipInstallAdapter.install (injected spawn — no real pip)', () => {
  it('runs the composed command and passes cwd/env through', () => {
    const { impl, calls } = fakeSpawn({ status: 0 });
    const adapter = new PipInstallAdapter({ cwd: '/work', env: { PIP_NO_INPUT: '1' }, spawnImpl: impl });
    adapter.install({ requirement: 'requests==2.31.0', indexUrl: 'https://pypi.org/simple/' });
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe('python3');
    const opts = calls[0].options as { cwd?: string; env?: Record<string, string> };
    expect(opts.cwd).toBe('/work');
    expect(opts.env).toEqual({ PIP_NO_INPUT: '1' });
  });

  it('throws PipInstallError on a non-zero exit', () => {
    const { impl } = fakeSpawn({ status: 1, stderr: 'Could not find a version' });
    const adapter = new PipInstallAdapter({ spawnImpl: impl });
    const err = (() => {
      try {
        adapter.install({ requirement: 'nope==9.9.9' });
      } catch (e) {
        return e;
      }
    })() as PipInstallError;
    expect(err).toBeInstanceOf(PipInstallError);
    expect(err.exitCode).toBe(1);
    expect(err.stderr).toMatch(/Could not find a version/);
  });

  it('throws PipInstallError when spawn itself errors (pip not found)', () => {
    const { impl } = fakeSpawn({ error: new Error('spawn python3 ENOENT') as SpawnReturn['error'] });
    const adapter = new PipInstallAdapter({ spawnImpl: impl });
    expect(() => adapter.install({ requirement: 'x' })).toThrow(/ENOENT/);
  });

  it('REDACTS credentials embedded in an index url before surfacing in errors', () => {
    const { impl } = fakeSpawn({ status: 1, stderr: 'auth failed' });
    const adapter = new PipInstallAdapter({ spawnImpl: impl });
    let err: PipInstallError | undefined;
    try {
      adapter.install({ requirement: 'x', indexUrl: 'https://oauth2:SECRET-TOKEN@gitlab.example/pypi/simple/' });
    } catch (e) {
      err = e as PipInstallError;
    }
    expect(err).toBeDefined();
    const joined = err!.args.join(' ');
    expect(joined).not.toContain('SECRET-TOKEN');
    expect(joined).toContain('https://***@gitlab.example/pypi/simple/');
  });
});

describe('redactUrlCredentials', () => {
  it('masks scheme://user:pass@host', () => {
    expect(redactUrlCredentials('https://u:p@h/x')).toBe('https://***@h/x');
  });
  it('leaves credential-free urls untouched', () => {
    expect(redactUrlCredentials('https://pypi.org/simple/')).toBe('https://pypi.org/simple/');
  });
});

// ── Real E2E (network gate) — opt-in only, skipped by default. ───────────────
const E2E = process.env.DISTKIT_E2E === '1';
describe.skipIf(!E2E)('pip install REAL e2e (DISTKIT_E2E=1)', () => {
  it('installs a small public package into a temp target dir', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'distkit-pip-'));
    try {
      new PipInstallAdapter().install({ requirement: 'six==1.16.0', targetDir: dir, extraArgs: ['--no-deps'] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
