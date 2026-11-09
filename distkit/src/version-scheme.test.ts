/**
 * VersionSchemePort (W1): (1) the default semverScheme reproduces semver.ts, and
 * (2) the port is genuinely INJECTED — a fake scheme changes planVersionBump /
 * assertExactVersions / preflightClosure behavior (proving no hard-wired semver).
 */
import { describe, it, expect } from 'vitest';
import {
  semverScheme,
  planVersionBump,
  assertExactVersions,
  preflightClosure,
  type VersionSchemePort,
  type PreflightEntry,
  type ProbeResult,
  type PreflightRegistryPort,
} from './index.js';

describe('semverScheme (default) reproduces semver.ts', () => {
  it('scheme id + exactness + classify + prerelease', () => {
    expect(semverScheme.scheme).toBe('semver');
    expect(semverScheme.isExact('1.2.3')).toBe(true);
    expect(semverScheme.isExact('^1.2.3')).toBe(false);
    expect(semverScheme.classifySpec('1.2.3')).toBe('exact');
    expect(semverScheme.classifySpec('^1.2')).toBe('range');
    expect(semverScheme.classifySpec('latest')).toBe('tag');
    expect(semverScheme.isPrerelease('1.0.0-rc.1')).toBe(true);
    expect(semverScheme.isPrerelease('1.0.0')).toBe(false);
  });

  it('compare + satisfies + bump', () => {
    expect(semverScheme.compare('1.0.0', '1.0.1')).toBe(-1);
    expect(semverScheme.compare('2.0.0', '2.0.0')).toBe(0);
    expect(semverScheme.satisfies('1.2.3', '^1.0.0')).toBe(true);
    expect(semverScheme.satisfies('2.0.0', '^1.0.0')).toBe(false);
    expect(semverScheme.bump('1.2.3', { type: 'minor' })).toBe('1.3.0');
  });
});

/**
 * A fake non-semver scheme: everything is "exact", nothing is a prerelease,
 * ranges always satisfy, and bump just appends "-next". Lets us prove each
 * consumer routes through the injected port rather than semver.ts.
 */
const fakeScheme: VersionSchemePort = {
  scheme: 'fake',
  isExact: () => true,
  classifySpec: () => 'exact',
  isPrerelease: () => false,
  compare: () => 0,
  satisfies: () => true,
  bump: (v) => `${v}-next`,
};

describe('the port is injected (not hard-wired semver)', () => {
  it('planVersionBump uses the injected scheme.bump', () => {
    const plan = planVersionBump({
      packageName: '@x/y',
      currentVersion: '9.9.9',
      action: { type: 'patch' },
      manifestPath: 'm.json',
      versionScheme: fakeScheme,
    });
    expect(plan.nextVersion).toBe('9.9.9-next'); // fake bump, not semver 9.9.10
  });

  it('assertExactVersions with the fake scheme accepts a spec semver would reject', () => {
    // semver would classify "^1 || latest" as non-exact and throw; fake says exact.
    expect(() =>
      assertExactVersions([{ name: '@x/y', spec: 'anything-goes' }], fakeScheme),
    ).not.toThrow();
    // sanity: the default scheme DOES reject it.
    expect(() => assertExactVersions([{ name: '@x/y', spec: 'anything-goes' }])).toThrow(
      /exact-version/i,
    );
  });

  it('preflightClosure routes range/prerelease checks through the injected scheme', async () => {
    const registry: PreflightRegistryPort = { probe: async (): Promise<ProbeResult> => ({ status: 200 }) };
    const closure: PreflightEntry[] = [
      // requestedSpec is a range that resolved to a "prerelease-looking" version;
      // with the fake scheme (satisfies=>true, isPrerelease=>false) it passes.
      { name: '@x/y', version: '0.0.0-weird', url: 'u', requestedSpec: '^1.0.0' },
    ];
    await expect(
      preflightClosure(closure, registry, { versionScheme: fakeScheme }),
    ).resolves.toBeUndefined();
  });
});
