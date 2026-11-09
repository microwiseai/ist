/**
 * pip/pypi deps are declared-but-unsupported: skit must NOT silently skip them.
 * It emits a LOUD warning (via onProgress) and continues installing — the npm
 * dependency handling is unaffected. Uses dryRun + a local temp manifest so no
 * network access or real installs happen.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let tmpDir: string;

async function writeManifest(dir: string, manifest: unknown): Promise<void> {
  await writeFile(join(dir, 'skit.json'), JSON.stringify(manifest, null, 2), 'utf-8');
}

beforeAll(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'skit-pipwarn-'));
});

afterAll(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('installSkit: declared-but-unsupported pip deps', () => {
  it('warns loudly on pip deps, does not fail, and still handles npm deps', async () => {
    const { installSkit } = await import('../lib.js');

    await writeManifest(tmpDir, {
      name: '@ist/pipwarn-fixture',
      version: '0.0.1',
      type: 'skit',
      dependencies: {
        npm: { 'left-pad': '1.0.0', chalk: '5.0.0', commander: '11.0.0' },
        pip: { requests: '>=2.0.0', pyyaml: '^6.0', numpy: '1.26.0' },
      },
      components: {},
      install: {},
    });

    const messages: string[] = [];
    // dryRun: emit progress messages without performing real installs/network.
    const res = await installSkit(tmpDir, {
      dryRun: true,
      // hermetic + fast: no real `npm root -g` spawn (it timed out under load)
      installedVersionLookup: () => undefined,
      onProgress: (m) => messages.push(m),
    });

    // (a) install did not fail
    expect(res.success).toBe(true);

    // (b) a LOUD pip warning was emitted via onProgress
    const pipWarning = messages.find(
      (m) => m.includes('pip dependencies declared but NOT installed')
    );
    expect(pipWarning).toBeDefined();
    // it names the count and the skipped deps (no silent skip)
    expect(pipWarning).toContain('3 pip dependencies');
    expect(pipWarning).toContain('requests');
    expect(pipWarning).toContain('pyyaml');
    expect(pipWarning).toContain('numpy');

    // (c) npm dep handling is unaffected — its progress line still appears
    expect(messages.some((m) => m.includes('Installing 3 npm dependencies'))).toBe(true);
  });

  it('emits no pip warning when no pip deps are declared', async () => {
    const { installSkit } = await import('../lib.js');

    const dir = await mkdtemp(join(tmpdir(), 'skit-nopip-'));
    try {
      await writeManifest(dir, {
        name: '@ist/nopip-fixture',
        version: '0.0.1',
        type: 'skit',
        dependencies: { npm: { chalk: '5.0.0' } },
        components: {},
        install: {},
      });

      const messages: string[] = [];
      const res = await installSkit(dir, {
        dryRun: true,
        installedVersionLookup: () => undefined,
        onProgress: (m) => messages.push(m),
      });

      expect(res.success).toBe(true);
      expect(messages.some((m) => m.includes('pip dependencies declared'))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
