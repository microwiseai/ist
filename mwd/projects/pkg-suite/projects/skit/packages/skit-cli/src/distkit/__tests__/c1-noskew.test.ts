/**
 * C1 NO-SKEW TRIPWIRE (report 35 ③, mirrors glpkg `test/c1-noskew.test.ts`).
 *
 * skit consumes glpkg's PURE EXECUTOR (`execFetchGeneric` / `resolveGenericTarget`)
 * as a lib and builds the generic `InstallDirective` from the SAME `@microwiseai/
 * distkit` that glpkg bundled. If skit's installed distkit / distkit-schema drifts
 * from the version glpkg pins as an EXACT peer, the directive SHAPE the executor
 * consumes can skew. This gate fails loud the moment that happens.
 *
 * Contract: skit's installed distkit + distkit-schema MUST equal @glpkg/cli's
 * declared `peerDependencies` (both EXACT), which in turn equal what the glpkg
 * executor was bundled against (0.6.2 / 0.5.2).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
// src/distkit/__tests__ -> package root
const PKG_ROOT = join(HERE, '..', '..', '..');

function readPkg(rel: string): {
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
} {
  return JSON.parse(readFileSync(join(PKG_ROOT, rel), 'utf-8'));
}

describe('C1 no-skew — skit ↔ glpkg-bundled distkit version equality', () => {
  const installedDistkit = readPkg('node_modules/@microwiseai/distkit/package.json').version;
  const installedSchema = readPkg('node_modules/@microwiseai/distkit-schema/package.json').version;
  const glpkgPeers = readPkg('node_modules/@glpkg/cli/package.json').peerDependencies ?? {};

  it('installed distkit + distkit-schema equal @glpkg/cli EXACT peerDependencies', () => {
    expect(glpkgPeers['@microwiseai/distkit']).toBe(installedDistkit);
    expect(glpkgPeers['@microwiseai/distkit-schema']).toBe(installedSchema);
  });

  it('skit package.json pins distkit/schema EXACT to the glpkg peer versions', () => {
    // Self-contained bundle model: distkit/schema are esbuild-INLINED, so they no
    // longer live under `dependencies` (which is now empty, zero-runtime-dep).
    // The no-skew pin now lives in TWO places, both of which must equal glpkg's
    // EXACT peer version:
    //   - devDependencies: the copy esbuild actually bundles against (build-time
    //     source of truth — this is what determines the directive shape shipped).
    //   - peerDependencies: the (optional) declaration a GitLab lib-consumer
    //     converges on, mirroring glpkg's own no-skew peer pin.
    const pkg = readPkg('package.json');
    const dev = pkg.devDependencies ?? {};
    const peer = pkg.peerDependencies ?? {};

    // dependencies MUST be empty (zero-runtime-dep invariant).
    expect(pkg.dependencies ?? {}).toEqual({});

    for (const name of ['@microwiseai/distkit', '@microwiseai/distkit-schema']) {
      // devDependency (bundle source) == glpkg peer, EXACT.
      expect(dev[name]).toBe(glpkgPeers[name]);
      expect(dev[name]).not.toMatch(/[\^~]/);
      // peerDependency == glpkg peer, EXACT.
      expect(peer[name]).toBe(glpkgPeers[name]);
      expect(peer[name]).not.toMatch(/[\^~]/);
    }
  });
});
