/**
 * Closure resolver CONTRACT (W4 / H3): the interfaces are usable/type-conformant,
 * and the placeholder walker is FAIL-LOUD (never a silent empty closure).
 */
import { describe, it, expect } from 'vitest';
import {
  resolveClosure,
  ClosureResolverNotImplementedError,
  type EcosystemAdapter,
  type EcosystemAdapterRegistry,
  type ClosureWalker,
  type ClosureRoot,
  type DeclaredDep,
  type ResolvedPackageInput,
} from './index.js';

describe('resolveClosure placeholder (W10/Part-2 pending)', () => {
  it('throws ClosureResolverNotImplementedError (never silently empty)', async () => {
    await expect(resolveClosure([], {})).rejects.toBeInstanceOf(ClosureResolverNotImplementedError);
  });
});

describe('EcosystemAdapter contract is implementable + neutral', () => {
  // Two ecosystems as EQUAL adapters — npm is not special.
  const npm: EcosystemAdapter = {
    ecosystem: 'npm',
    parseDependencies: (m) => (m as { deps?: DeclaredDep[] }).deps ?? [],
    resolveVersion: async (_n, spec) => spec.replace(/^[^0-9]*/, ''),
    fetchDependencies: async () => [],
  };
  const pypi: EcosystemAdapter = {
    ecosystem: 'pypi',
    parseDependencies: () => [],
    resolveVersion: async (_n, spec) => spec,
    fetchDependencies: async () => [],
  };

  it('a registry keys adapters by ecosystem string', () => {
    const registry: EcosystemAdapterRegistry = { npm, pypi };
    expect(registry.npm.ecosystem).toBe('npm');
    expect(registry.pypi.ecosystem).toBe('pypi');
  });

  it('parseDependencies is pure + reads the ecosystem-native manifest', () => {
    const deps = npm.parseDependencies({ deps: [{ name: '@x/y', spec: '^1.0.0' }] });
    expect(deps).toEqual([{ name: '@x/y', spec: '^1.0.0' }]);
  });

  it('resolveVersion turns a spec into an exact version (adapter-defined semantics)', async () => {
    expect(await npm.resolveVersion('@x/y', '^1.2.3')).toBe('1.2.3');
  });
});

describe('ClosureWalker signature is implementable by a consumer', () => {
  it('a custom walker conforming to the type produces ResolvedPackageInput[]', async () => {
    // Proves the exported type is a usable contract (Part-2 will ship the real one).
    const walker: ClosureWalker = async (roots, _adapters) => {
      return roots.map<ResolvedPackageInput>((r: ClosureRoot) => ({
        name: r.name,
        version: r.version,
        installer: r.installer ?? 'npm',
        source: 'proxy',
        installTarget: r.installTarget ?? 'cli-global',
        accessTier: r.accessTier ?? 'public',
        isDirect: true,
        requestedBy: [],
      }));
    };
    const roots: ClosureRoot[] = [{ name: '@x/y', version: '1.0.0', manifest: {} }];
    const out = await walker(roots, {});
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ name: '@x/y', version: '1.0.0' });
  });
});
