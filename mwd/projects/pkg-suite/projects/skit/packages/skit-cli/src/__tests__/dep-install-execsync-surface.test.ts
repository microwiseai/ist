/**
 * Regression: when the underlying install shell command fails, skit must SURFACE
 * the failure (never swallow it). Reproduces empirically-verified sandbox
 * "Test C" (npm E404 surfaced) deterministically by mocking `execSync` to throw,
 * and extends the guarantee to the `components.clis` install path.
 *
 * `node:child_process.execSync` is mocked to throw with a stderr-bearing message
 * (the shape execSync uses under `stdio: 'pipe'`). Both paths must roll that up
 * into `installSkit` → `success: false` with a non-empty, informative `error`.
 *
 * NOTE: the `clis` case uses `source: 'gitlab'` on purpose — that path skips
 * `ensureGlpkgBootstrap` (proxy-only), so this test exercises the CLI *install*
 * command failure WITHOUT touching glpkg-bootstrap behaviour (held out of scope).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const execSyncMock = vi.fn();
vi.mock('node:child_process', () => ({
  execSync: (...args: unknown[]) => execSyncMock(...args),
}));

// Import AFTER vi.mock so lib.ts binds the mocked execSync.
const { installSkit } = await import('../lib.js');

const TEST_DIR = join(tmpdir(), 'skit-dep-install-execsync-surface-test');
const PKG_DIR = join(TEST_DIR, 'pkg');

async function writeKit(manifestExtra: Record<string, unknown>): Promise<void> {
  await rm(TEST_DIR, { recursive: true, force: true });
  await mkdir(PKG_DIR, { recursive: true });
  const manifest = {
    name: '@test/dep-kit',
    version: '1.0.0',
    type: 'skit',
    components: {},
    install: {},
    ...manifestExtra,
  };
  await writeFile(join(PKG_DIR, 'skit.json'), JSON.stringify(manifest, null, 2));
}

describe('install-command failure is surfaced (not swallowed)', () => {
  beforeEach(() => {
    execSyncMock.mockReset();
    // Emulate execSync's non-zero-exit throw under stdio:'pipe' (stderr in message).
    execSyncMock.mockImplementation((cmd: string) => {
      throw new Error(
        `Command failed: ${cmd}\nnpm error code E404\nnpm error 404 Not Found`
      );
    });
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
  });

  it('npm dependency install failure -> success:false with the real error', async () => {
    await writeKit({
      dependencies: { npm: { '@test/nope': { version: '9.9.9', source: 'npm' } } },
    });

    const result = await installSkit(PKG_DIR);

    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.error).toMatch(/Failed to install npm dependencies/i);
    // The underlying command error is preserved, not collapsed to "undefined".
    expect(result.error).toContain('E404');
    expect(execSyncMock).toHaveBeenCalled();
  });

  it('components.clis install failure -> success:false with the real error', async () => {
    await writeKit({
      components: { clis: [{ name: 'faketool', package: '@test/faketool' }] },
    });

    // source:'gitlab' skips proxy glpkg-bootstrap (held out of scope).
    const result = await installSkit(PKG_DIR, { source: 'gitlab' });

    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.error).not.toBe('undefined');
    // The glpkg install command was attempted and its failure surfaced.
    expect(execSyncMock).toHaveBeenCalled();
    expect(result.error).toContain('E404');
  });
});
