/**
 * runRelease assembly: mode ladder (plan / dry-run / execute), safety gates, and
 * the L1 "manifest write BEFORE commit" ordering (old version never staged).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runRelease, ReleaseModeGateError, type RunReleaseAdapters } from './runRelease.js';
import { DeterministicTarballAdapter } from './tarball.js';
import { FsManifestWriteAdapter } from './manifest.js';
import { GitPortAdapter } from './git.js';
import { AnonymousAuth } from './auth.js';
import { NoopLicenseAccessPort } from './license.js';
import type { ReleaseInput } from '../publish.js';
import type {
  GenericHeadResult,
  GenericRegistryPort,
  GitPort,
  ManifestWritePort,
  PreflightRegistryPort,
} from '../ports.js';

const enc = new TextEncoder();
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function baseInput(overrides: Partial<ReleaseInput> = {}): ReleaseInput {
  return {
    packageName: '@ist/x',
    currentVersion: '1.0.0',
    bump: { type: 'patch' },
    manifestPath: 'manifest.json',
    declaredSpecs: [],
    closure: [],
    artifactFiles: [{ path: 'manifest.json', content: enc.encode('{"version":"1.0.1"}') }],
    accessTier: 'public',
    accessDeps: [],
    ...overrides,
  };
}

function mockPorts(over: Partial<RunReleaseAdapters> = {}): {
  adapters: RunReleaseAdapters;
  spies: {
    gitCommit: ReturnType<typeof vi.fn>;
    gitTag: ReturnType<typeof vi.fn>;
    gitPush: ReturnType<typeof vi.fn>;
    put: ReturnType<typeof vi.fn>;
    manifestWrite: ReturnType<typeof vi.fn>;
    license: NoopLicenseAccessPort;
  };
} {
  const gitCommit = vi.fn();
  const gitTag = vi.fn();
  const gitPush = vi.fn();
  const put = vi.fn(async () => {});
  const manifestWrite = vi.fn();
  const license = new NoopLicenseAccessPort();

  const git: GitPort = { commit: gitCommit, tag: gitTag, push: gitPush };
  const preflightRegistry: PreflightRegistryPort = { probe: async () => ({ status: 200 }) };
  const genericRegistry: GenericRegistryPort = {
    headGeneric: async (): Promise<GenericHeadResult> => ({ exists: false }),
    putGeneric: put,
  };
  const manifest: ManifestWritePort = { writeVersion: manifestWrite };

  const adapters: RunReleaseAdapters = {
    preflightRegistry,
    genericRegistry,
    tarball: new DeterministicTarballAdapter(),
    git,
    auth: new AnonymousAuth(),
    license,
    manifest,
    ...over,
  };
  return { adapters, spies: { gitCommit, gitTag, gitPush, put, manifestWrite, license } };
}

describe('runRelease — plan mode', () => {
  it('computes the plan with ZERO I/O (no port touched)', async () => {
    const { adapters, spies } = mockPorts();
    const res = await runRelease(baseInput(), adapters, { mode: 'plan' });

    expect(res.nextVersion).toBe('1.0.1');
    expect(res.plan.git.tag.name).toBe('v1.0.1');
    expect(res.release).toBeUndefined();
    for (const spy of [spies.gitCommit, spies.gitTag, spies.gitPush, spies.put, spies.manifestWrite]) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(spies.license.requests).toHaveLength(0);
    expect(res.effects).toEqual({
      manifestWritten: false,
      git: { committed: false, tagged: false, pushed: false },
      uploaded: false,
      accessSynced: false,
    });
  });
});

describe('runRelease — dry-run mode', () => {
  it('runs the full flow with ZERO side effects (no git, no PUT, no manifest, no license)', async () => {
    const { adapters, spies } = mockPorts();
    const res = await runRelease(baseInput(), adapters, { mode: 'dry-run' });

    // Read-only validation ran (result present), but nothing mutated.
    expect(res.release).toBeDefined();
    expect(spies.gitCommit).not.toHaveBeenCalled();
    expect(spies.gitTag).not.toHaveBeenCalled();
    expect(spies.gitPush).not.toHaveBeenCalled();
    expect(spies.put).not.toHaveBeenCalled();
    expect(spies.manifestWrite).not.toHaveBeenCalled();
    expect(spies.license.requests).toHaveLength(0);
    expect(res.effects).toEqual({
      manifestWritten: false,
      git: { committed: false, tagged: false, pushed: false },
      uploaded: false,
      accessSynced: false,
    });
  });
});

describe('runRelease — execute gates (safe by default)', () => {
  it('refuses a real PUT when allowPublish=false (before any commit)', async () => {
    const { adapters, spies } = mockPorts();
    await expect(runRelease(baseInput(), adapters, { mode: 'execute' })).rejects.toBeInstanceOf(
      ReleaseModeGateError,
    );
    // Upload is gated before git — nothing committed/pushed.
    expect(spies.put).not.toHaveBeenCalled();
    expect(spies.gitCommit).not.toHaveBeenCalled();
    expect(spies.gitPush).not.toHaveBeenCalled();
  });

  it('refuses a real push when allowPush=false (upload allowed)', async () => {
    const { adapters, spies } = mockPorts();
    await expect(
      runRelease(baseInput(), adapters, { mode: 'execute', allowPublish: true }),
    ).rejects.toBeInstanceOf(ReleaseModeGateError);
    // Upload + commit/tag happened; only the push is refused.
    expect(spies.put).toHaveBeenCalledTimes(1);
    expect(spies.gitCommit).toHaveBeenCalledTimes(1);
    expect(spies.gitTag).toHaveBeenCalledTimes(1);
    expect(spies.gitPush).not.toHaveBeenCalled();
  });
});

describe('runRelease — L1 ordering (manifest write BEFORE commit)', () => {
  it('writes the manifest before commit (spy call order)', async () => {
    const order: string[] = [];
    const manifestWrite = vi.fn(() => void order.push('manifest'));
    const gitCommit = vi.fn(() => void order.push('commit'));
    const { adapters } = mockPorts({
      manifest: { writeVersion: manifestWrite },
      git: { commit: gitCommit, tag: vi.fn(), push: vi.fn() },
    });

    await runRelease(baseInput(), adapters, {
      mode: 'execute',
      allowPublish: true,
      allowPush: true,
    });
    expect(order).toEqual(['manifest', 'commit']);
  });

  it('integration: the COMMITTED manifest carries the NEW version (old never staged)', async () => {
    // Real repo + real fs-manifest + real git; only registry/license are mocked.
    const root = mkdtempSync(join(tmpdir(), 'distkit-run-'));
    dirs.push(root);
    const work = join(root, 'work');
    const bare = join(root, 'bare.git');
    const g = (args: string[], cwd = work) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
      return r.stdout.trim();
    };
    spawnSync('mkdir', ['-p', work]);
    g(['init', '-q', '-b', 'main']);
    g(['config', 'user.email', 't@e.com']);
    g(['config', 'user.name', 'T']);
    writeFileSync(join(work, 'manifest.json'), '{\n  "name": "@ist/x",\n  "version": "1.0.0"\n}\n');
    g(['add', '-A']);
    g(['commit', '-q', '-m', 'init']);
    g(['init', '-q', '--bare', bare]);
    g(['remote', 'add', 'origin', `file://${bare}`]);

    const { adapters } = mockPorts({
      manifest: new FsManifestWriteAdapter(),
      git: new GitPortAdapter({ cwd: work }),
    });

    const res = await runRelease(
      baseInput({ manifestPath: join(work, 'manifest.json'), planOptions: { branch: 'main' } }),
      adapters,
      { mode: 'execute', allowPublish: true, allowPush: true },
    );

    expect(res.nextVersion).toBe('1.0.1');
    // The blob committed at HEAD must already contain the NEW version.
    const committed = g(['show', 'HEAD:manifest.json']);
    expect(committed).toContain('"version": "1.0.1"');
    expect(committed).not.toContain('1.0.0');
    // Tag + push reached the bare remote.
    expect(g(['rev-parse', 'v1.0.1^{commit}'], bare)).toBe(g(['rev-parse', 'HEAD']));
    expect(res.effects).toEqual({
      manifestWritten: true,
      git: { committed: true, tagged: true, pushed: true },
      uploaded: true,
      accessSynced: true,
    });
  });
});
