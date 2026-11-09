/**
 * Version-bump plan (pure) + plan application via a mock GitPort (P4).
 *
 * Coverage: deterministic plan shape, tag/commit/push refs, file dedup,
 * applyReleasePlan drives the port in fixed order (commit→tag→push) with NO real
 * git, applyManifestVersion is pure (no input mutation).
 */
import { describe, it, expect } from 'vitest';
import {
  planVersionBump,
  applyReleasePlan,
  applyManifestVersion,
} from './index.js';
import type { GitPort, GitCommitPlan, GitTagPlan } from './index.js';

describe('planVersionBump', () => {
  it('produces a deterministic plan (version, tag, commit, push refs)', () => {
    const plan = planVersionBump({
      packageName: '@ist/beta',
      currentVersion: '0.1.3',
      action: { type: 'minor' },
      manifestPath: 'snapshot.json',
      extraFiles: ['distkit.lock.json'],
    });
    expect(plan.nextVersion).toBe('0.2.0');
    expect(plan.previousVersion).toBe('0.1.3');
    expect(plan.manifestUpdate).toEqual({
      path: 'snapshot.json',
      previousVersion: '0.1.3',
      nextVersion: '0.2.0',
    });
    expect(plan.git.commit).toEqual({
      message: 'release: @ist/beta@0.2.0',
      files: ['snapshot.json', 'distkit.lock.json'],
    });
    expect(plan.git.tag).toEqual({ name: 'v0.2.0', message: 'release: @ist/beta@0.2.0' });
    expect(plan.git.pushRefs).toEqual(['HEAD', 'refs/tags/v0.2.0']);
  });

  it('is byte-identical across repeated calls (determinism)', () => {
    const opts = {
      packageName: '@x/y',
      currentVersion: '1.0.0',
      action: { type: 'patch' as const },
      manifestPath: 'skit.json',
    };
    expect(JSON.stringify(planVersionBump(opts))).toBe(JSON.stringify(planVersionBump(opts)));
  });

  it('honors tagPrefix / branch / commit template overrides (author-parameterized)', () => {
    const plan = planVersionBump({
      packageName: '@x/y',
      currentVersion: '1.0.0',
      action: { type: 'patch' },
      manifestPath: 'skit.json',
      tagPrefix: '',
      branch: 'main',
      commitMessageTemplate: 'chore(release): {name} -> {version}',
    });
    expect(plan.git.tag.name).toBe('1.0.1');
    expect(plan.git.commit.message).toBe('chore(release): @x/y -> 1.0.1');
    expect(plan.git.pushRefs).toEqual(['main', 'refs/tags/1.0.1']);
  });

  it('dedupes staged files (manifest also listed in extras)', () => {
    const plan = planVersionBump({
      packageName: '@x/y',
      currentVersion: '1.0.0',
      action: { type: 'patch' },
      manifestPath: 'skit.json',
      extraFiles: ['skit.json', 'lock.json'],
    });
    expect(plan.git.commit.files).toEqual(['skit.json', 'lock.json']);
  });
});

describe('applyReleasePlan (mock GitPort — no real git)', () => {
  it('drives the port in fixed order commit → tag → push', async () => {
    const calls: string[] = [];
    let committed: GitCommitPlan | undefined;
    let tagged: GitTagPlan | undefined;
    let pushed: readonly string[] | undefined;
    const git: GitPort = {
      commit(p) {
        calls.push('commit');
        committed = p;
      },
      tag(p) {
        calls.push('tag');
        tagged = p;
      },
      push(refs) {
        calls.push('push');
        pushed = refs;
      },
    };
    const plan = planVersionBump({
      packageName: '@ist/beta',
      currentVersion: '0.1.3',
      action: { type: 'patch' },
      manifestPath: 'snapshot.json',
    });
    await applyReleasePlan(plan, git);
    expect(calls).toEqual(['commit', 'tag', 'push']);
    expect(committed).toEqual(plan.git.commit);
    expect(tagged).toEqual(plan.git.tag);
    expect(pushed).toEqual(plan.git.pushRefs);
  });
});

describe('applyManifestVersion', () => {
  it('returns a new object with the version replaced (input not mutated)', () => {
    const manifest = { name: '@ist/beta', version: '0.1.3', registry: {} };
    const next = applyManifestVersion(manifest, '0.2.0');
    expect(next.version).toBe('0.2.0');
    expect(manifest.version).toBe('0.1.3'); // untouched
    expect(next).not.toBe(manifest);
  });
});
