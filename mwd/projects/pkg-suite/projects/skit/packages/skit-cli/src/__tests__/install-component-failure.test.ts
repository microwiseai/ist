/**
 * Regression: `skit install` must NOT collapse per-component write failures
 * (e.g. EACCES on a root-owned ~/.ist) into a bare `Error: undefined`.
 *
 * The real cause is captured per-component in summary.results[].error. This
 * suite pins BOTH halves of the fix:
 *   (a) lib.installSkit() returns success:false WITH a non-empty rollup `error`
 *       (belt-and-suspenders for programmatic / execSync callers).
 *   (b) the CLI path (installCommand → printSummary) prints the underlying
 *       component error text and NEVER `Error: undefined`.
 *
 * The failure is induced deterministically (works for any uid, incl. root in CI)
 * by pointing install.profiles into a path whose ancestor is a regular FILE, so
 * file-copy's `mkdir(dirname(targetPath), { recursive: true })` throws ENOTDIR —
 * the same "the write could not happen" shape as the reported EACCES case.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { installSkit } from '../lib.js';
import { installCommand } from '../commands/install.js';

const TEST_DIR = join(tmpdir(), 'skit-install-component-failure-test');
const PKG_DIR = join(TEST_DIR, 'pkg'); // local "package" directory with skit.json
const BLOCKER = join(TEST_DIR, 'blocker'); // a regular file used as a bad ancestor

/**
 * Write a local skit package whose single profile component will FAIL to install
 * because its target directory sits under a regular file (ENOTDIR on mkdir).
 */
async function writeFailingPackage(): Promise<void> {
  await mkdir(join(PKG_DIR, 'profiles'), { recursive: true });
  await writeFile(join(PKG_DIR, 'profiles', 'broken.json'), '{"ok":true}');

  // `blocker` is a FILE, so `<blocker>/dest/broken.json` cannot be created.
  await writeFile(BLOCKER, 'not a directory');
  const badTargetDir = join(BLOCKER, 'dest');

  const manifest = {
    name: '@test/failing-kit',
    version: '9.9.9',
    type: 'skit',
    components: {
      profiles: [{ name: 'broken', file: 'profiles/broken.json' }],
    },
    install: {
      profiles: badTargetDir,
    },
  };
  await writeFile(join(PKG_DIR, 'skit.json'), JSON.stringify(manifest, null, 2));
}

describe('component-install failure diagnostics (EACCES/write failure not swallowed)', () => {
  const originalExitCode = process.exitCode;

  beforeEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
    await writeFailingPackage();
  });

  afterEach(async () => {
    await rm(TEST_DIR, { recursive: true, force: true });
    process.exitCode = originalExitCode;
  });

  // (a) lib layer — programmatic / execSync callers.
  it('installSkit returns success:false WITH a non-empty rollup error', async () => {
    const result = await installSkit(PKG_DIR, { skipDependencies: true });

    expect(result.success).toBe(false);

    // Never undefined/empty on a success:false return (the reported bug).
    expect(result.error).toBeTruthy();
    expect(typeof result.error).toBe('string');
    expect(result.error).not.toBe('undefined');
    expect(result.error).toMatch(/component\(s\) failed/i);
    // The rollup names the failed component and carries the real underlying error.
    expect(result.error).toContain('broken');

    // The per-component detail is preserved in the summary too.
    expect(result.summary).toBeDefined();
    expect(result.summary!.failCount).toBe(1);
    const failed = result.summary!.results.find((r) => !r.success);
    expect(failed?.error).toBeTruthy();
    // The rollup must echo the underlying component error verbatim.
    expect(result.error).toContain(failed!.error!);
  });

  // (b) CLI layer — installCommand → printSummary surfaces the real cause.
  it('CLI install surfaces the component error, never prints "Error: undefined"', async () => {
    const logs: string[] = [];
    const errs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...a) => {
      logs.push(a.join(' '));
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...a) => {
      errs.push(a.join(' '));
    });

    try {
      await installCommand(PKG_DIR, { verbose: false });
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }

    const combined = [...logs, ...errs].join('\n');

    // The bug signature must be gone.
    expect(combined).not.toMatch(/Error:\s*undefined/);

    // The summary rendered, listing the failed component and its real error text.
    expect(combined).toMatch(/component\(s\) failed to install/i);
    expect(combined).toContain('broken');
    // The underlying mkdir/write failure text is shown (ENOTDIR for this fixture).
    expect(combined).toMatch(/ENOTDIR|not a directory|permission denied|EACCES/i);

    // Non-zero exit code signals failure to shells / execSync callers.
    expect(process.exitCode).toBe(1);
  });
});
