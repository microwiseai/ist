import { describe, it, expect } from 'vitest';
import {
  LOCKFILE_VERSION,
  NPMJS_PUBLIC_REGISTRY_URL,
  PYPI_PUBLIC_REGISTRY_URL,
  DEPENDENCY_SOURCES,
  NPM_DEPENDENCY_SOURCES,
  ECOSYSTEMS,
  INSTALLERS,
  RESOLVED_FROMS,
  PUBLIC_RESOLVED_FROMS,
  PUBLIC_ORIGIN_URL,
  isInstaller,
  isResolvedFrom,
  isDependencySource,
  isNpmDependencySource,
  isEcosystem,
  isInstallTarget,
  isAccessTier,
  isPublicOrigin,
  isPackageOrigin,
  isRegistryEntry,
  isProxyConfig,
  isLockEntry,
  isLockfileV2,
  isDistkitManifest,
  DISTKIT_MANIFEST_VERSION,
  sortLockPackages,
  dedupeRequestedBy,
  resolveGroupAndUrl,
  packageOriginKey,
  resolvePackageOriginByIdentity,
  resolvePackageOrigin,
} from './index.js';
import type {
  LockEntry,
  LockfileV2,
  RegistryModel,
  PackageOrigin,
  ProxyConfig,
  DistkitManifest,
  Installer,
  ResolvedFrom,
  DependencySource,
  Ecosystem,
  ResolveFromFn,
} from './index.js';

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

describe('type guards', () => {
  it('isInstaller', () => {
    expect(isInstaller('npm')).toBe(true);
    expect(isInstaller('glpkg')).toBe(true);
    expect(isInstaller('skit')).toBe(true);
    expect(isInstaller('pip')).toBe(true); // v0.2.0: pypi ecosystem, first-class
    expect(isInstaller('yarn')).toBe(false);
    expect(isInstaller(undefined)).toBe(false);
  });

  it('isResolvedFrom', () => {
    expect(isResolvedFrom('npmjs-public')).toBe(true);
    expect(isResolvedFrom('our-proxy')).toBe(true);
    expect(isResolvedFrom('gitlab-direct')).toBe(true);
    expect(isResolvedFrom('pypi-public')).toBe(true); // v0.2.0 first-class
    expect(isResolvedFrom('gitlab-pypi')).toBe(true); // v0.2.0 first-class
    expect(isResolvedFrom('proxy')).toBe(false); // that's a DependencySource
  });

  it('isDependencySource', () => {
    expect(isDependencySource('npm')).toBe(true);
    expect(isDependencySource('proxy')).toBe(true);
    expect(isDependencySource('gitlab')).toBe(true);
    expect(isDependencySource('our-proxy')).toBe(false);
  });

  it('isNpmDependencySource (deprecated alias) behaves identically', () => {
    // C3 backcompat: the v0.1.0 name still resolves and matches the new guard.
    expect(isNpmDependencySource).toBe(isDependencySource);
    expect(isNpmDependencySource('npm')).toBe(true);
    expect(isNpmDependencySource('proxy')).toBe(true);
    expect(isNpmDependencySource('gitlab')).toBe(true);
    expect(isNpmDependencySource('our-proxy')).toBe(false);
  });

  it('isEcosystem accepts known ecosystems only', () => {
    expect(isEcosystem('npm')).toBe(true);
    expect(isEcosystem('pypi')).toBe(true);
    expect(isEcosystem('generic')).toBe(true); // 0.5.2: ecosystem-neutral raw-artifact archetype
    expect(isEcosystem('cargo')).toBe(false); // open-tail value: not core-known
    expect(isEcosystem(undefined)).toBe(false);
  });

  it('isInstallTarget', () => {
    expect(isInstallTarget('cli-global')).toBe(true);
    expect(isInstallTarget('project-local')).toBe(true);
    expect(isInstallTarget('global')).toBe(false);
  });

  it('isAccessTier', () => {
    for (const t of ['public', 'authenticated', 'licensed', 'restricted']) {
      expect(isAccessTier(t)).toBe(true);
    }
    expect(isAccessTier('private')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// dedupeRequestedBy
// ---------------------------------------------------------------------------

describe('dedupeRequestedBy', () => {
  it('sorts and removes duplicates', () => {
    expect(dedupeRequestedBy(['@ist/beta', '@microwiseai/skit', '@ist/beta'])).toEqual([
      '@ist/beta',
      '@microwiseai/skit',
    ]);
  });

  it('is deterministic regardless of input order', () => {
    const a = dedupeRequestedBy(['c', 'a', 'b', 'a']);
    const b = dedupeRequestedBy(['a', 'b', 'c', 'b']);
    expect(a).toEqual(['a', 'b', 'c']);
    expect(a).toEqual(b);
  });

  it('does not mutate its input', () => {
    const input = ['b', 'a'];
    dedupeRequestedBy(input);
    expect(input).toEqual(['b', 'a']);
  });

  it('handles empty', () => {
    expect(dedupeRequestedBy([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// sortLockPackages determinism
// ---------------------------------------------------------------------------

function entry(name: string, version: string): LockEntry {
  return {
    name,
    version,
    installer: 'npm',
    resolvedFrom: 'our-proxy',
    group: 'microwiseai',
    url: 'https://registry-proxy.example/',
    installTarget: 'cli-global',
    accessTier: 'public',
    isDirect: true,
    requestedBy: ['@ist/beta'],
  };
}

describe('sortLockPackages', () => {
  it('orders by name then version', () => {
    const sorted = sortLockPackages([
      entry('@z/pkg', '1.0.0'),
      entry('@a/pkg', '2.0.0'),
      entry('@a/pkg', '1.0.0'),
    ]);
    expect(sorted.map((e) => `${e.name}@${e.version}`)).toEqual([
      '@a/pkg@1.0.0',
      '@a/pkg@2.0.0',
      '@z/pkg@1.0.0',
    ]);
  });

  it('same input -> same output (deterministic)', () => {
    const input = [entry('b', '1.0.0'), entry('a', '1.0.0'), entry('a', '0.9.0')];
    const first = sortLockPackages(input);
    const second = sortLockPackages(input);
    expect(first).toEqual(second);
  });

  it('different input orders converge to the same output', () => {
    const set1 = [entry('b', '1.0.0'), entry('a', '1.0.0')];
    const set2 = [entry('a', '1.0.0'), entry('b', '1.0.0')];
    expect(sortLockPackages(set1)).toEqual(sortLockPackages(set2));
  });

  it('does not mutate its input', () => {
    const input = [entry('b', '1.0.0'), entry('a', '1.0.0')];
    const snapshot = input.map((e) => e.name);
    sortLockPackages(input);
    expect(input.map((e) => e.name)).toEqual(snapshot);
  });

  it('breaks (name,version) ties deterministically regardless of input order (MEDIUM-2)', () => {
    const a: LockEntry = { ...entry('@x/pkg', '1.0.0'), resolvedFrom: 'our-proxy', requestedBy: ['@a'] };
    const b: LockEntry = { ...entry('@x/pkg', '1.0.0'), resolvedFrom: 'gitlab-direct', requestedBy: ['@b'] };
    // Same (name, version) but different other fields.
    const forward = sortLockPackages([a, b]);
    const reversed = sortLockPackages([b, a]);
    expect(forward).toEqual(reversed); // total order: input order must not matter
  });
});

// ---------------------------------------------------------------------------
// npmjs-public invariant
// ---------------------------------------------------------------------------

describe('resolveGroupAndUrl (npmjs-public invariant)', () => {
  it('forces group=null and npmjs url for npmjs-public', () => {
    expect(resolveGroupAndUrl('npmjs-public', 'microwiseai', 'https://whatever/')).toEqual({
      group: null,
      url: NPMJS_PUBLIC_REGISTRY_URL,
    });
  });

  it('keeps group/url for non-npmjs origins', () => {
    expect(resolveGroupAndUrl('our-proxy', 'microwiseai', 'https://proxy/')).toEqual({
      group: 'microwiseai',
      url: 'https://proxy/',
    });
    expect(resolveGroupAndUrl('gitlab-direct', 'microwiseai', 'https://gitlab/')).toEqual({
      group: 'microwiseai',
      url: 'https://gitlab/',
    });
  });
});

// ---------------------------------------------------------------------------
// pypi-public invariant (0.2.2 / M2 — symmetric to npmjs-public)
// ---------------------------------------------------------------------------

describe('resolveGroupAndUrl (pypi-public invariant, M2)', () => {
  it('PYPI_PUBLIC_REGISTRY_URL is the canonical PyPI simple index', () => {
    expect(PYPI_PUBLIC_REGISTRY_URL).toBe('https://pypi.org/simple/');
  });

  it('forces group=null and pypi url for pypi-public (symmetric to npmjs-public)', () => {
    expect(resolveGroupAndUrl('pypi-public', 'microwiseai', 'https://whatever/')).toEqual({
      group: null,
      url: PYPI_PUBLIC_REGISTRY_URL,
    });
  });

  it('keeps group/url for the non-public pypi origin (gitlab-pypi)', () => {
    // gitlab-pypi is token-requiring, NOT a public origin -> group/url preserved.
    expect(
      resolveGroupAndUrl('gitlab-pypi', 'microwiseai', 'https://gitlab/.../pypi/simple/'),
    ).toEqual({
      group: 'microwiseai',
      url: 'https://gitlab/.../pypi/simple/',
    });
  });
});

// ---------------------------------------------------------------------------
// LockfileV2 sample round-trip
// ---------------------------------------------------------------------------

const SAMPLE: LockfileV2 = {
  lockfileVersion: LOCKFILE_VERSION,
  generatedFor: '@ist/beta@0.1.4',
  manifestDigest: 'sha256:deadbeef',
  packages: [
    {
      name: '@ist/loggable-cli',
      version: '0.1.16',
      installer: 'npm',
      resolvedFrom: 'our-proxy',
      group: 'microwiseai',
      url: 'https://registry-proxy.sisung-kim1.workers.dev/',
      installTarget: 'cli-global',
      accessTier: 'public',
      isDirect: true,
      requestedBy: ['@ist/beta'],
    },
    {
      name: '@glpkg/cli',
      version: '1.4.0',
      installer: 'npm',
      resolvedFrom: 'npmjs-public',
      group: null,
      url: NPMJS_PUBLIC_REGISTRY_URL,
      installTarget: 'cli-global',
      accessTier: 'public',
      isDirect: false,
      requestedBy: ['@ist/beta', '@microwiseai/skit'],
    },
  ],
};

describe('LockfileV2 round-trip', () => {
  it('survives JSON.parse(JSON.stringify(...)) identically', () => {
    const roundTripped = JSON.parse(JSON.stringify(SAMPLE));
    expect(roundTripped).toEqual(SAMPLE);
  });

  it('validates via isLockfileV2 after round-trip', () => {
    const roundTripped = JSON.parse(JSON.stringify(SAMPLE));
    expect(isLockfileV2(roundTripped)).toBe(true);
  });

  it('isLockEntry accepts each sample entry', () => {
    for (const e of SAMPLE.packages) {
      expect(isLockEntry(e)).toBe(true);
    }
  });

  it('isLockEntry rejects npmjs-public with a non-null group (invariant)', () => {
    const bad = { ...SAMPLE.packages[1], group: 'microwiseai' };
    expect(isLockEntry(bad)).toBe(false);
  });

  it('isLockEntry rejects npmjs-public pointing at a proxy url (HIGH-1)', () => {
    // group is correctly null, but url is a proxy -> would mis-pin to 401.
    const bad = {
      ...SAMPLE.packages[1],
      group: null,
      url: 'https://registry-proxy.sisung-kim1.workers.dev/',
    };
    expect(isLockEntry(bad)).toBe(false);
  });

  it('isLockEntry accepts npmjs-public with null group AND npmjs url', () => {
    const ok = { ...SAMPLE.packages[1], group: null, url: NPMJS_PUBLIC_REGISTRY_URL };
    expect(isLockEntry(ok)).toBe(true);
  });

  it('isLockfileV2 rejects wrong version', () => {
    expect(isLockfileV2({ ...SAMPLE, lockfileVersion: 1 })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// pypi-public lock invariant (0.2.2 / M2) — isLockEntry, symmetric to
// npmjs-public. These MUST mirror the npmjs-public trust-boundary tests above.
// ---------------------------------------------------------------------------

describe('isLockEntry (pypi-public invariant, M2)', () => {
  // A well-formed pypi-public entry: pip installer, null group, canonical url.
  const pypiPublic: LockEntry = {
    name: 'requests',
    version: '2.32.3',
    installer: 'pip',
    resolvedFrom: 'pypi-public',
    group: null,
    url: PYPI_PUBLIC_REGISTRY_URL,
    installTarget: 'cli-global',
    accessTier: 'public',
    isDirect: true,
    requestedBy: ['@ist/pytool'],
  };

  it('accepts pypi-public with null group AND pypi url', () => {
    expect(isLockEntry(pypiPublic)).toBe(true);
  });

  it('rejects pypi-public with a non-null group (invariant)', () => {
    expect(isLockEntry({ ...pypiPublic, group: 'microwiseai' })).toBe(false);
  });

  it('rejects pypi-public pointing at a non-pypi (private index) url', () => {
    // group is correctly null, but url is a private gitlab index -> would leak
    // a token-requiring route into the anonymous public path.
    const bad = {
      ...pypiPublic,
      group: null,
      url: 'https://gitlab.example/api/v4/projects/1/packages/pypi/simple/',
    };
    expect(isLockEntry(bad)).toBe(false);
  });

  it('rejects pypi-public pointing at the npmjs url (no cross-ecosystem mix-up)', () => {
    expect(isLockEntry({ ...pypiPublic, url: NPMJS_PUBLIC_REGISTRY_URL })).toBe(false);
  });

  it('validates inside a full lockfile (isLockfileV2)', () => {
    const lf: LockfileV2 = {
      lockfileVersion: LOCKFILE_VERSION,
      generatedFor: '@ist/pytool@1.0.0',
      manifestDigest: 'sha256:cafebabe',
      packages: [pypiPublic],
    };
    expect(isLockfileV2(lf)).toBe(true);
    expect(isLockfileV2({ ...lf, packages: [{ ...pypiPublic, group: 'g' }] })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// v0.2.0 — C2: lockfile format frozen (version 2, entry fields unchanged).
// ---------------------------------------------------------------------------

describe('C2 lockfile format frozen', () => {
  it('LOCKFILE_VERSION stays exactly 2', () => {
    expect(LOCKFILE_VERSION).toBe(2);
  });

  it('a lock entry has exactly the v0.1.0 field set (no additions/removals)', () => {
    const EXPECTED_FIELDS = [
      'name',
      'version',
      'installer',
      'resolvedFrom',
      'group',
      'url',
      'installTarget',
      'accessTier',
      'isDirect',
      'requestedBy',
    ].sort();
    for (const e of SAMPLE.packages) {
      expect(Object.keys(e).sort()).toEqual(EXPECTED_FIELDS);
    }
  });

  it('a lockfile has exactly the v0.1.0 top-level field set', () => {
    expect(Object.keys(SAMPLE).sort()).toEqual(
      ['lockfileVersion', 'generatedFor', 'manifestDigest', 'packages'].sort(),
    );
  });
});

// ---------------------------------------------------------------------------
// v0.2.0 — C3: backward compatibility with v0.1.0 shapes.
// ---------------------------------------------------------------------------

describe('C3 backward compatibility', () => {
  it('a v0.1.0 registry ({ group, url }) still typechecks and reads .group', () => {
    // Exactly the shape a 0.1.0 manifest produced — no `ecosystem` field.
    const legacy: RegistryModel = {
      '@ist': { group: 'microwiseai', url: 'https://proxy.example/' },
      '@glpkg': { group: 'glpkg-group' }, // url omitted (legacy allowed)
    };
    expect(legacy['@ist'].group).toBe('microwiseai');
    expect(legacy['@glpkg'].group).toBe('glpkg-group');
    expect(legacy['@glpkg'].url).toBeUndefined();
  });

  it('DEPENDENCY_SOURCES and its deprecated alias are the same values', () => {
    expect(NPM_DEPENDENCY_SOURCES).toBe(DEPENDENCY_SOURCES);
    // W7 (0.3.0): 'native' added as the ecosystem-neutral archetype; 'npm'
    // retained as its deprecated alias (additive — existing values unchanged).
    expect([...DEPENDENCY_SOURCES]).toEqual(['npm', 'proxy', 'gitlab', 'native']);
  });

  it('resolvePackageOrigin with no overrides == v0.1.0 scope-map behaviour', () => {
    const registry: RegistryModel = {
      '@ist': { group: 'microwiseai', url: 'https://proxy.example/' },
    };
    // No origins passed => pure scope-map default; ecosystem defaults to 'npm'.
    expect(resolvePackageOrigin('@ist', 'beta', registry)).toEqual({
      group: 'microwiseai',
      url: 'https://proxy.example/',
      ecosystem: 'npm',
    });
  });
});

// ---------------------------------------------------------------------------
// v0.2.0 — C4: additive (ecosystem defaults, closed policy axes).
// ---------------------------------------------------------------------------

describe('C4 additive defaults', () => {
  it('a two-argument ResolveFromFn is still assignable + callable (ecosystem optional)', () => {
    const legacyResolver: ResolveFromFn = (_name, source) =>
      source === 'npm' ? 'npmjs-public' : 'our-proxy';
    expect(legacyResolver('@ist/beta', 'npm')).toBe('npmjs-public');
    expect(legacyResolver('@ist/beta', 'proxy')).toBe('our-proxy');
  });

  it('a three-argument ResolveFromFn can branch on ecosystem', () => {
    const resolver: ResolveFromFn = (_name, source, ecosystem = 'npm') => {
      if (ecosystem === 'pypi') return source === 'npm' ? 'pypi-public' : 'gitlab-pypi';
      return source === 'npm' ? 'npmjs-public' : 'our-proxy';
    };
    expect(resolver('pkg', 'npm')).toBe('npmjs-public'); // ecosystem omitted => npm
    expect(resolver('pkg', 'npm', 'pypi')).toBe('pypi-public');
    expect(resolver('pkg', 'proxy', 'pypi')).toBe('gitlab-pypi');
  });

  it('ECOSYSTEMS is the known set {npm, pypi, generic}', () => {
    // 0.5.2: `generic` added as the ecosystem-neutral raw-artifact archetype
    // (routes by origin+tier, installs via glpkg). npm/pypi unchanged.
    expect([...ECOSYSTEMS]).toEqual(['npm', 'pypi', 'generic']);
  });
});

// ---------------------------------------------------------------------------
// v0.2.0 — C1: token-free public/anonymous install origins.
// ---------------------------------------------------------------------------

describe('C1 public-origin SSOT', () => {
  it('isPublicOrigin marks npmjs-public and pypi-public as public', () => {
    expect(isPublicOrigin('npmjs-public')).toBe(true);
    expect(isPublicOrigin('pypi-public')).toBe(true);
  });

  it('isPublicOrigin does NOT mark token-requiring origins as public', () => {
    expect(isPublicOrigin('our-proxy')).toBe(false);
    expect(isPublicOrigin('gitlab-direct')).toBe(false);
    expect(isPublicOrigin('gitlab-pypi')).toBe(false);
  });

  it('PUBLIC_RESOLVED_FROMS is exactly the two public origins', () => {
    expect([...PUBLIC_RESOLVED_FROMS]).toEqual(['npmjs-public', 'pypi-public']);
  });

  it('the npmjs-public url/group invariant is unchanged (no-token path intact)', () => {
    expect(resolveGroupAndUrl('npmjs-public', 'microwiseai', 'https://whatever/')).toEqual({
      group: null,
      url: NPMJS_PUBLIC_REGISTRY_URL,
    });
  });

  it('the pypi-public public origin now carries its own hard url/group invariant (M2)', () => {
    // C1 symmetry: every public origin must resolve to group=null + a fixed
    // public url, so no token-free origin can be mis-pinned to a private route.
    expect(resolveGroupAndUrl('pypi-public', 'microwiseai', 'https://whatever/')).toEqual({
      group: null,
      url: PYPI_PUBLIC_REGISTRY_URL,
    });
  });
});

// ---------------------------------------------------------------------------
// v0.2.0 — Scope B: decentralization (per-package origin).
// ---------------------------------------------------------------------------

describe('resolvePackageOrigin (decentralization)', () => {
  const registry: RegistryModel = {
    '@ist': { group: 'microwiseai', url: 'https://proxy.example/', ecosystem: 'npm' },
  };

  it('returns null for an unknown scope with no override', () => {
    expect(resolvePackageOrigin('@unknown', 'x', registry)).toBeNull();
  });

  it('a per-package override wins over the scope default group', () => {
    const origins: PackageOrigin[] = [
      { scope: '@ist', name: 'beta', group: 'partner-group' },
    ];
    expect(resolvePackageOrigin('@ist', 'beta', registry, origins)).toEqual({
      group: 'partner-group', // overridden
      url: 'https://proxy.example/', // fell back to scope entry
      ecosystem: 'npm', // fell back to scope entry
    });
  });

  it('an override only applies to its (scope, name); siblings use the default', () => {
    const origins: PackageOrigin[] = [
      { scope: '@ist', name: 'beta', group: 'partner-group' },
    ];
    expect(resolvePackageOrigin('@ist', 'alpha', registry, origins)).toEqual({
      group: 'microwiseai',
      url: 'https://proxy.example/',
      ecosystem: 'npm',
    });
  });

  it('an override may carry its own url + ecosystem (pypi package under an npm scope)', () => {
    const origins: PackageOrigin[] = [
      {
        scope: '@ist',
        name: 'pytool',
        group: 'py-group',
        url: 'https://gitlab.example/api/v4/.../pypi/simple/',
        ecosystem: 'pypi',
      },
    ];
    expect(resolvePackageOrigin('@ist', 'pytool', registry, origins)).toEqual({
      group: 'py-group',
      url: 'https://gitlab.example/api/v4/.../pypi/simple/',
      ecosystem: 'pypi',
    });
  });

  it('override against an unknown scope still resolves (group required, url/ecosystem default)', () => {
    const origins: PackageOrigin[] = [
      { scope: '@new', name: 'thing', group: 'new-group' },
    ];
    expect(resolvePackageOrigin('@new', 'thing', registry, origins)).toEqual({
      group: 'new-group',
      url: undefined,
      ecosystem: 'npm',
    });
  });
});

// ---------------------------------------------------------------------------
// 0.4.0 (ADR 0003) — ecosystem-neutral (group, name) identity.
// ---------------------------------------------------------------------------

describe('packageOriginKey (0.4.0 neutral identity key)', () => {
  it('is (group, name) NUL-joined — scope-independent', () => {
    expect(packageOriginKey({ group: 'g', name: 'beta' })).toBe('g\0beta');
    // scope does NOT participate in the identity key.
    expect(packageOriginKey({ group: 'g', name: 'beta', scope: '@ist' } as PackageOrigin)).toBe(
      'g\0beta',
    );
  });

  it('is collision-free across group/name boundaries (NUL separator)', () => {
    // "a\0bc" vs "ab\0c" would collide under a naive join; NUL prevents it.
    expect(packageOriginKey({ group: 'a', name: 'bc' })).not.toBe(
      packageOriginKey({ group: 'ab', name: 'c' }),
    );
  });
});

describe('resolvePackageOriginByIdentity (0.4.0 neutral resolver)', () => {
  const registry: RegistryModel = {
    '@ist': { group: 'microwiseai', url: 'https://proxy.example/', ecosystem: 'npm' },
  };

  it('npm branch (scope defined) matches the deprecated resolvePackageOrigin exactly', () => {
    const origins: PackageOrigin[] = [{ scope: '@ist', name: 'beta', group: 'partner-group' }];
    // override wins, url/ecosystem fall back to the scope entry.
    expect(resolvePackageOriginByIdentity('@ist', 'beta', registry, origins)).toEqual({
      group: 'partner-group',
      url: 'https://proxy.example/',
      ecosystem: 'npm',
    });
    // scope-map default for a non-overridden name.
    expect(resolvePackageOriginByIdentity('@ist', 'alpha', registry, origins)).toEqual({
      group: 'microwiseai',
      url: 'https://proxy.example/',
      ecosystem: 'npm',
    });
    // unknown scope, no override => null.
    expect(resolvePackageOriginByIdentity('@unknown', 'x', registry)).toBeNull();
  });

  it('non-npm branch (scope undefined) resolves a scope-less (group, name) origin', () => {
    const origins: PackageOrigin[] = [
      { name: 'requests', group: 'py-group', ecosystem: 'pypi', url: 'https://gitlab/pypi/' },
    ];
    expect(resolvePackageOriginByIdentity(undefined, 'requests', registry, origins)).toEqual({
      group: 'py-group',
      url: 'https://gitlab/pypi/',
      ecosystem: 'pypi',
    });
  });

  it('non-npm branch defaults ecosystem to npm (C4) when the origin omits it', () => {
    const origins: PackageOrigin[] = [{ name: 'toolx', group: 'g' }];
    expect(resolvePackageOriginByIdentity(undefined, 'toolx', registry, origins)).toEqual({
      group: 'g',
      url: undefined,
      ecosystem: 'npm',
    });
  });

  it('non-npm branch: 0 matches => null (no npm scope-map fallback)', () => {
    expect(resolvePackageOriginByIdentity(undefined, 'nope', registry, [])).toBeNull();
    // a scoped (npm) origin does NOT satisfy an unscoped identity query.
    const npmOrigin: PackageOrigin[] = [{ scope: '@ist', name: 'requests', group: 'g' }];
    expect(resolvePackageOriginByIdentity(undefined, 'requests', registry, npmOrigin)).toBeNull();
  });

  it('non-npm branch: ambiguous (same name, differing groups) FAILS LOUD', () => {
    const origins: PackageOrigin[] = [
      { name: 'requests', group: 'group-a' },
      { name: 'requests', group: 'group-b' },
    ];
    expect(() => resolvePackageOriginByIdentity(undefined, 'requests', registry, origins)).toThrow(
      /ambiguous origin for ecosystem-neutral package "requests"/,
    );
  });
});

describe('resolvePackageOriginByIdentity — authored gitlabGroupId surfacing (ADR 0005 P2)', () => {
  const registry: RegistryModel = {
    '@ist': { group: 'microwiseai', url: 'https://proxy.example/', ecosystem: 'npm' },
  };

  it('npm override: surfaces the authored numeric gitlabGroupId when present', () => {
    const origins: PackageOrigin[] = [
      { scope: '@ist', name: 'beta', group: 'partner-group', gitlabGroupId: 4242 },
    ];
    const r = resolvePackageOriginByIdentity('@ist', 'beta', registry, origins);
    expect(r).toEqual({
      group: 'partner-group',
      url: 'https://proxy.example/',
      ecosystem: 'npm',
      gitlabGroupId: 4242,
    });
    expect(r?.gitlabGroupId).toBe(4242);
  });

  it('npm override: no gitlabGroupId authored => field is undefined (enrich resolves it)', () => {
    const origins: PackageOrigin[] = [{ scope: '@ist', name: 'beta', group: 'partner-group' }];
    const r = resolvePackageOriginByIdentity('@ist', 'beta', registry, origins);
    expect(r?.gitlabGroupId).toBeUndefined();
  });

  it('npm def-only (scope-map default, no override): gitlabGroupId is undefined when this entry has none', () => {
    // This registry entry carries no gitlabGroupId, so none is surfaced.
    const r = resolvePackageOriginByIdentity('@ist', 'alpha', registry, []);
    expect(r).toEqual({ group: 'microwiseai', url: 'https://proxy.example/', ecosystem: 'npm' });
    expect(r?.gitlabGroupId).toBeUndefined();
  });

  it('neutral (scope-less) match: surfaces the authored gitlabGroupId when present', () => {
    const origins: PackageOrigin[] = [
      { name: 'requests', group: 'py-group', ecosystem: 'pypi', gitlabGroupId: 77 },
    ];
    const r = resolvePackageOriginByIdentity(undefined, 'requests', registry, origins);
    expect(r?.gitlabGroupId).toBe(77);
  });

  it('neutral (scope-less) match: no gitlabGroupId authored => undefined', () => {
    const origins: PackageOrigin[] = [{ name: 'toolx', group: 'g' }];
    const r = resolvePackageOriginByIdentity(undefined, 'toolx', registry, origins);
    expect(r?.gitlabGroupId).toBeUndefined();
  });
});

describe('resolvePackageOriginByIdentity — scope-map (registry-unit) gitlabGroupId (group=registry)', () => {
  // RegistryEntry may now carry gitlabGroupId at the scope (registry-unit) level.
  const registryWithId: RegistryModel = {
    '@ist': { group: 'microwiseai', url: 'https://proxy.example/', ecosystem: 'npm', gitlabGroupId: 110834981 },
  };

  it('scope-map default (no override): surfaces the scope-map gitlabGroupId', () => {
    const r = resolvePackageOriginByIdentity('@ist', 'alpha', registryWithId, []);
    expect(r).toEqual({
      group: 'microwiseai',
      url: 'https://proxy.example/',
      ecosystem: 'npm',
      gitlabGroupId: 110834981,
    });
    expect(r?.gitlabGroupId).toBe(110834981);
  });

  it('override without its own gitlabGroupId falls back to the scope-map gitlabGroupId', () => {
    const origins: PackageOrigin[] = [{ scope: '@ist', name: 'beta', group: 'partner-group' }];
    const r = resolvePackageOriginByIdentity('@ist', 'beta', registryWithId, origins);
    expect(r?.group).toBe('partner-group'); // override group still wins
    expect(r?.gitlabGroupId).toBe(110834981); // id falls back to scope-map default
  });

  it('override gitlabGroupId wins over the scope-map gitlabGroupId', () => {
    const origins: PackageOrigin[] = [
      { scope: '@ist', name: 'beta', group: 'partner-group', gitlabGroupId: 4242 },
    ];
    const r = resolvePackageOriginByIdentity('@ist', 'beta', registryWithId, origins);
    expect(r?.gitlabGroupId).toBe(4242); // per-package override wins
  });

  it('registry entry WITHOUT gitlabGroupId still yields undefined (backward-compat)', () => {
    const registryNoId: RegistryModel = { '@ist': { group: 'microwiseai' } };
    const r = resolvePackageOriginByIdentity('@ist', 'alpha', registryNoId, []);
    expect(r?.gitlabGroupId).toBeUndefined();
  });
});

describe('isRegistryEntry — gitlabGroupId validation (additive)', () => {
  it('accepts a numeric gitlabGroupId', () => {
    expect(isRegistryEntry({ group: 'g', gitlabGroupId: 123 })).toBe(true);
  });
  it('accepts an absent gitlabGroupId (backward-compat)', () => {
    expect(isRegistryEntry({ group: 'g' })).toBe(true);
    expect(isRegistryEntry({ group: 'g', url: 'https://x/', ecosystem: 'npm' })).toBe(true);
  });
  it('rejects a non-numeric gitlabGroupId', () => {
    expect(isRegistryEntry({ group: 'g', gitlabGroupId: '123' })).toBe(false);
  });
});

describe('resolvePackageOrigin (@deprecated) — signature/behaviour unchanged', () => {
  const registry: RegistryModel = {
    '@ist': { group: 'microwiseai', url: 'https://proxy.example/', ecosystem: 'npm' },
  };

  it('delegates to the npm branch — identical to pre-0.4.0 (scope-map default)', () => {
    expect(resolvePackageOrigin('@ist', 'beta', registry)).toEqual({
      group: 'microwiseai',
      url: 'https://proxy.example/',
      ecosystem: 'npm',
    });
  });

  it('delegates to the npm branch — override + unknown-scope null unchanged', () => {
    const origins: PackageOrigin[] = [{ scope: '@ist', name: 'beta', group: 'partner-group' }];
    expect(resolvePackageOrigin('@ist', 'beta', registry, origins)).toEqual({
      group: 'partner-group',
      url: 'https://proxy.example/',
      ecosystem: 'npm',
    });
    expect(resolvePackageOrigin('@unknown', 'x', registry)).toBeNull();
    // never throws (npm branch) for the deprecated scope-first contract.
    expect(() => resolvePackageOrigin('@ist', 'beta', registry, origins)).not.toThrow();
  });
});

describe('isPackageOrigin', () => {
  it('accepts a minimal valid origin (identity triple only)', () => {
    expect(isPackageOrigin({ scope: '@ist', name: 'beta', group: 'g' })).toBe(true);
  });

  it('accepts optional url + ecosystem', () => {
    expect(
      isPackageOrigin({ scope: '@ist', name: 'beta', group: 'g', url: 'u', ecosystem: 'pypi' }),
    ).toBe(true);
  });

  it('rejects a missing AUTHORITY identity field (group / name)', () => {
    expect(isPackageOrigin({ scope: '@ist', name: 'beta' })).toBe(false); // no group
    expect(isPackageOrigin({ scope: '@ist', group: 'g' })).toBe(false); // no name
    expect(isPackageOrigin(null)).toBe(false);
  });

  it('accepts a scope-less (group, name) origin (0.4.0 ecosystem-neutral identity)', () => {
    // scope is now an OPTIONAL npm-only projection — pypi/go/unscoped-npm origins
    // carry no scope and are identified by (group, name) alone.
    expect(isPackageOrigin({ name: 'requests', group: 'py-group' })).toBe(true);
    expect(
      isPackageOrigin({ name: 'requests', group: 'py-group', ecosystem: 'pypi' }),
    ).toBe(true);
  });

  it('rejects a non-string scope when present (npm projection must be a string)', () => {
    expect(isPackageOrigin({ scope: 5, name: 'beta', group: 'g' })).toBe(false);
  });

  it('rejects a non-string optional field', () => {
    expect(isPackageOrigin({ scope: '@ist', name: 'beta', group: 'g', url: 5 })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// v0.2.0 — Scope A: opened unions accept adapter (open-tail) values at compile
// time. These assignments would NOT compile if the unions were still closed —
// they are the type-level proof of extensibility (runtime assertion is trivial).
// ---------------------------------------------------------------------------

describe('extensible unions (compile-time openness)', () => {
  it('accepts adapter-extended values without a schema change', () => {
    const adapterInstaller: Installer = 'cargo';
    const adapterOrigin: ResolvedFrom = 'crates-io';
    const adapterSource: DependencySource = 'vendored';
    const adapterEcosystem: Ecosystem = 'cargo';
    expect(typeof adapterInstaller).toBe('string');
    expect(typeof adapterOrigin).toBe('string');
    expect(typeof adapterSource).toBe('string');
    expect(typeof adapterEcosystem).toBe('string');
    // Guards still report them as NOT core-known (correct trust-boundary answer).
    expect(isInstaller(adapterInstaller)).toBe(false);
    expect(isResolvedFrom(adapterOrigin)).toBe(false);
    expect(isDependencySource(adapterSource)).toBe(false);
    expect(isEcosystem(adapterEcosystem)).toBe(false);
  });

  it('the known arrays still enumerate the shipped first-class values', () => {
    expect([...INSTALLERS]).toEqual(['npm', 'glpkg', 'skit', 'pip']);
    expect([...RESOLVED_FROMS]).toEqual([
      'npmjs-public',
      'our-proxy',
      'gitlab-direct',
      'pypi-public',
      'gitlab-pypi',
      'gitlab-registry', // W3 (0.3.0): ecosystem-orthogonal GitLab origin
    ]);
  });
});

// ---------------------------------------------------------------------------
// 0.3.0 — W3: origin ⟂ ecosystem orthogonalization (single gitlab-registry).
// ---------------------------------------------------------------------------

describe('W3 origin/ecosystem orthogonalization', () => {
  it('gitlab-registry is a first-class known origin', () => {
    expect(isResolvedFrom('gitlab-registry')).toBe(true);
    expect([...RESOLVED_FROMS]).toContain('gitlab-registry');
  });

  it('deprecated per-ecosystem gitlab origins remain known (no consumer regression)', () => {
    // gitlab-direct / gitlab-pypi are @deprecated but MUST still validate so
    // existing lockfiles/consumers do not regress (C1/C2 no-regression).
    expect(isResolvedFrom('gitlab-direct')).toBe(true);
    expect(isResolvedFrom('gitlab-pypi')).toBe(true);
  });

  it('gitlab-registry is NOT a public origin (token-required; group/url preserved)', () => {
    expect(isPublicOrigin('gitlab-registry')).toBe(false);
    // non-public => caller-supplied group/url kept (ecosystem carried elsewhere).
    expect(
      resolveGroupAndUrl('gitlab-registry', 'partner-group', 'https://gitlab.example/api/v4/'),
    ).toEqual({ group: 'partner-group', url: 'https://gitlab.example/api/v4/' });
  });

  it('a gitlab-registry lock entry validates (ecosystem distinguished by installer, not origin)', () => {
    // The same origin serves npm and pypi packages; the entry disambiguates via
    // `installer` (npm vs pip), not a forked origin name. LockEntry itself has
    // no ecosystem field (C2 frozen v2), so both validate on the same origin.
    const npmEntry: LockEntry = {
      name: '@ist/beta',
      version: '1.0.0',
      installer: 'npm',
      resolvedFrom: 'gitlab-registry',
      group: 'microwiseai',
      url: 'https://gitlab.example/api/v4/projects/1/packages/npm/',
      installTarget: 'cli-global',
      accessTier: 'authenticated',
      isDirect: true,
      requestedBy: ['@ist/beta'],
    };
    const pypiEntry: LockEntry = {
      ...npmEntry,
      name: 'pytool',
      installer: 'pip',
      url: 'https://gitlab.example/api/v4/projects/1/packages/pypi/simple/',
    };
    expect(isLockEntry(npmEntry)).toBe(true);
    expect(isLockEntry(pypiEntry)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 0.3.0 — W5: public-origin invariant table (PUBLIC_ORIGIN_URL).
// ---------------------------------------------------------------------------

describe('W5 public-origin invariant table', () => {
  it('PUBLIC_ORIGIN_URL maps exactly the public origins to their canonical urls', () => {
    expect(PUBLIC_ORIGIN_URL).toEqual({
      'npmjs-public': NPMJS_PUBLIC_REGISTRY_URL,
      'pypi-public': PYPI_PUBLIC_REGISTRY_URL,
    });
  });

  it('every PUBLIC_RESOLVED_FROMS member has a canonical url entry (table completeness)', () => {
    for (const origin of PUBLIC_RESOLVED_FROMS) {
      expect(PUBLIC_ORIGIN_URL[origin]).toBeTypeOf('string');
      expect(PUBLIC_ORIGIN_URL[origin].length).toBeGreaterThan(0);
    }
    // and the table has no keys beyond the public-origin set.
    expect(Object.keys(PUBLIC_ORIGIN_URL).sort()).toEqual([...PUBLIC_RESOLVED_FROMS].sort());
  });

  it('resolveGroupAndUrl is table-driven for ALL public origins (group=null + canonical url)', () => {
    for (const origin of PUBLIC_RESOLVED_FROMS) {
      expect(resolveGroupAndUrl(origin, 'ignored-group', 'https://whatever/')).toEqual({
        group: null,
        url: PUBLIC_ORIGIN_URL[origin],
      });
    }
  });

  it('isLockEntry enforces the table invariant for ALL public origins', () => {
    for (const origin of PUBLIC_RESOLVED_FROMS) {
      const base: LockEntry = {
        name: 'pkg',
        version: '1.0.0',
        installer: origin === 'pypi-public' ? 'pip' : 'npm',
        resolvedFrom: origin,
        group: null,
        url: PUBLIC_ORIGIN_URL[origin],
        installTarget: 'cli-global',
        accessTier: 'public',
        isDirect: true,
        requestedBy: ['root'],
      };
      expect(isLockEntry(base)).toBe(true); // canonical => accepted
      expect(isLockEntry({ ...base, group: 'x' })).toBe(false); // non-null group
      expect(isLockEntry({ ...base, url: 'https://proxy/' })).toBe(false); // wrong url
    }
  });
});

// ---------------------------------------------------------------------------
// 0.3.0 — W7: neutral 'native' DependencySource label.
// ---------------------------------------------------------------------------

describe('W7 native DependencySource label', () => {
  it("'native' is a first-class known DependencySource", () => {
    expect(isDependencySource('native')).toBe(true);
    expect([...DEPENDENCY_SOURCES]).toContain('native');
  });

  it("the deprecated 'npm' label still validates (no consumer regression)", () => {
    expect(isDependencySource('npm')).toBe(true);
  });

  it("the deprecated alias guard/constant also recognise 'native'", () => {
    // NpmDependencySource family is unchanged (same underlying values), so it
    // transparently gains 'native'.
    expect(isNpmDependencySource('native')).toBe(true);
    expect([...NPM_DEPENDENCY_SOURCES]).toContain('native');
  });

  it('a ResolveFromFn can branch on native for any ecosystem', () => {
    const resolver: ResolveFromFn = (_name, source, ecosystem = 'npm') => {
      if (source === 'native') return ecosystem === 'pypi' ? 'pypi-public' : 'npmjs-public';
      return 'gitlab-registry';
    };
    expect(resolver('pkg', 'native')).toBe('npmjs-public'); // ecosystem omitted => npm
    expect(resolver('pkg', 'native', 'pypi')).toBe('pypi-public');
    expect(resolver('pkg', 'gitlab', 'pypi')).toBe('gitlab-registry');
  });
});

// ---------------------------------------------------------------------------
// ADR 0002 (N1) — authored DistkitManifest container + resolvedFromIntent.
// PURELY ADDITIVE: lock format frozen at v2, existing symbols unchanged.
// ---------------------------------------------------------------------------

describe('ADR 0002 DistkitManifest container (N1)', () => {
  const minimal: DistkitManifest = {
    manifestVersion: 1,
    target: '@ist/beta',
    registry: {
      '@ist': { group: 'microwiseai', url: 'https://reg/', ecosystem: 'npm' },
    },
  };

  it('DISTKIT_MANIFEST_VERSION is the literal 1 (first authored-manifest version)', () => {
    expect(DISTKIT_MANIFEST_VERSION).toBe(1);
  });

  it('a minimal valid manifest passes (only required fields)', () => {
    expect(isDistkitManifest(minimal)).toBe(true);
  });

  it('a fully-populated manifest passes (all optional fields present)', () => {
    const full: DistkitManifest = {
      manifestVersion: 1,
      target: '@ist/beta',
      ecosystemDefault: 'npm',
      registry: minimal.registry,
      accessTier: 'public',
      packageOrigins: [
        {
          scope: '@ist',
          name: 'beta',
          group: 'microwiseai',
          ecosystem: 'npm',
          resolvedFromIntent: 'proxy',
        },
      ],
    };
    expect(isDistkitManifest(full)).toBe(true);
  });

  it('all optional fields are omittable (ecosystemDefault/accessTier/packageOrigins)', () => {
    expect(isDistkitManifest({ ...minimal, ecosystemDefault: undefined })).toBe(true);
    expect(isDistkitManifest({ ...minimal, accessTier: undefined })).toBe(true);
    expect(isDistkitManifest({ ...minimal, packageOrigins: undefined })).toBe(true);
    expect(isDistkitManifest({ ...minimal, packageOrigins: [] })).toBe(true);
  });

  it('missing manifestVersion fails', () => {
    const { manifestVersion: _drop, ...noVersion } = minimal;
    expect(isDistkitManifest(noVersion)).toBe(false);
  });

  it('invalid manifestVersion (wrong literal / string) fails', () => {
    expect(isDistkitManifest({ ...minimal, manifestVersion: 2 })).toBe(false);
    expect(isDistkitManifest({ ...minimal, manifestVersion: '1' })).toBe(false);
  });

  it('missing target fails', () => {
    const { target: _drop, ...noTarget } = minimal;
    expect(isDistkitManifest(noTarget)).toBe(false);
  });

  it('non-string target fails', () => {
    expect(isDistkitManifest({ ...minimal, target: 42 })).toBe(false);
  });

  it('missing / malformed registry fails', () => {
    const { registry: _drop, ...noRegistry } = minimal;
    expect(isDistkitManifest(noRegistry)).toBe(false);
    // registry must be an object keyed by scope, not an array
    expect(isDistkitManifest({ ...minimal, registry: [] })).toBe(false);
    // a registry entry missing its required group is rejected
    expect(isDistkitManifest({ ...minimal, registry: { '@ist': { url: 'https://x/' } } })).toBe(
      false,
    );
  });

  it('an invalid accessTier (closed union) fails', () => {
    expect(isDistkitManifest({ ...minimal, accessTier: 'gold' })).toBe(false);
  });

  it('a bad packageOrigins entry fails', () => {
    expect(isDistkitManifest({ ...minimal, packageOrigins: [{ scope: '@ist' }] })).toBe(false);
    expect(isDistkitManifest({ ...minimal, packageOrigins: 'nope' })).toBe(false);
  });

  it('rejects non-objects', () => {
    expect(isDistkitManifest(null)).toBe(false);
    expect(isDistkitManifest(undefined)).toBe(false);
    expect(isDistkitManifest('manifest')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// PackageOrigin.resolvedFromIntent — additive, back-compat preserved.
// ---------------------------------------------------------------------------

describe('PackageOrigin resolvedFromIntent (additive)', () => {
  it('a PackageOrigin WITHOUT resolvedFromIntent still validates (back-compat)', () => {
    const legacy: PackageOrigin = { scope: '@ist', name: 'beta', group: 'microwiseai' };
    expect(isPackageOrigin(legacy)).toBe(true);
  });

  it('a PackageOrigin WITH resolvedFromIntent (native/proxy/gitlab) validates', () => {
    const intents: DependencySource[] = ['native', 'proxy', 'gitlab'];
    for (const resolvedFromIntent of intents) {
      expect(
        isPackageOrigin({ scope: '@ist', name: 'beta', group: 'microwiseai', resolvedFromIntent }),
      ).toBe(true);
    }
  });

  it('a non-string resolvedFromIntent fails', () => {
    expect(
      isPackageOrigin({ scope: '@ist', name: 'beta', group: 'microwiseai', resolvedFromIntent: 7 }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ADR0005 Phase-2 §A / design-note §B-4 — LockEntry.gitlabGroupId (additive).
// A (group,name) projection for warm-path re-resolution; optional + inert.
// ---------------------------------------------------------------------------

describe('ADR0005 §A LockEntry.gitlabGroupId (additive)', () => {
  // A well-formed proxy entry WITHOUT the new field — the v0.1.0 shape.
  const base: LockEntry = {
    name: '@ist/beta',
    version: '0.1.4',
    installer: 'npm',
    resolvedFrom: 'our-proxy',
    group: 'microwiseai',
    url: 'https://proxy.example/',
    installTarget: 'cli-global',
    accessTier: 'public',
    isDirect: true,
    requestedBy: ['@ist/root'],
  };

  it('a LockEntry WITHOUT gitlabGroupId still validates (back-compat)', () => {
    expect(isLockEntry(base)).toBe(true);
    expect('gitlabGroupId' in base).toBe(false);
  });

  it('a LockEntry WITH a numeric gitlabGroupId validates', () => {
    const withId: LockEntry = { ...base, gitlabGroupId: 42 };
    expect(isLockEntry(withId)).toBe(true);
  });

  it('a LockEntry with gitlabGroupId: undefined validates (absent-equivalent)', () => {
    expect(isLockEntry({ ...base, gitlabGroupId: undefined })).toBe(true);
  });

  it('a non-numeric gitlabGroupId is rejected (tolerance line)', () => {
    expect(isLockEntry({ ...base, gitlabGroupId: '42' })).toBe(false);
    expect(isLockEntry({ ...base, gitlabGroupId: null })).toBe(false);
    expect(isLockEntry({ ...base, gitlabGroupId: 1.5 * NaN })).toBe(true); // NaN is a number type
  });

  it('gitlabGroupId does NOT relax the public-origin invariant', () => {
    const publicEntry: LockEntry = {
      name: '@glpkg/cli',
      version: '1.4.0',
      installer: 'npm',
      resolvedFrom: 'npmjs-public',
      group: null,
      url: NPMJS_PUBLIC_REGISTRY_URL,
      installTarget: 'cli-global',
      accessTier: 'public',
      isDirect: false,
      requestedBy: ['@ist/beta'],
      gitlabGroupId: 7,
    };
    // still valid (null group + canonical url); a mis-pinned url still rejected.
    expect(isLockEntry(publicEntry)).toBe(true);
    expect(isLockEntry({ ...publicEntry, group: 'microwiseai' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ★ Golden byte-stability (ADR0005 §C / design-note §0.3, §C verification gate).
// Mirrors core serialize.ts `stableKeyReplacer`: sorts ONLY keys that are
// PRESENT, 2-space indent, trailing newline. An absent/undefined optional field
// contributes ZERO bytes -> an entry without gitlabGroupId serializes
// byte-identical to the frozen v0.1.0 reference (0-diff golden).
// ---------------------------------------------------------------------------

describe('ADR0005 §C golden byte-stability (gitlabGroupId absent = 0-diff)', () => {
  // Local mirror of core/src/serialize.ts stableKeyReplacer (serialize.ts:20-30):
  // sort only present keys of plain objects; primitives/arrays pass through.
  const stableKeyReplacer = (_key: string, value: unknown): unknown => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const src = value as Record<string, unknown>;
      return Object.keys(src)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = src[k];
          return acc;
        }, {});
    }
    return value;
  };
  const serializeEntry = (e: unknown): string => JSON.stringify(e, stableKeyReplacer, 2) + '\n';

  // Frozen pre-ADR0005 (v0.1.0-shape) bytes for `base` below — the golden.
  const GOLDEN_V010_BYTES =
    '{\n' +
    '  "accessTier": "public",\n' +
    '  "group": "microwiseai",\n' +
    '  "installTarget": "cli-global",\n' +
    '  "installer": "npm",\n' +
    '  "isDirect": true,\n' +
    '  "name": "@ist/beta",\n' +
    '  "requestedBy": [\n' +
    '    "@ist/root"\n' +
    '  ],\n' +
    '  "resolvedFrom": "our-proxy",\n' +
    '  "url": "https://proxy.example/",\n' +
    '  "version": "0.1.4"\n' +
    '}\n';

  const base: LockEntry = {
    name: '@ist/beta',
    version: '0.1.4',
    installer: 'npm',
    resolvedFrom: 'our-proxy',
    group: 'microwiseai',
    url: 'https://proxy.example/',
    installTarget: 'cli-global',
    accessTier: 'public',
    isDirect: true,
    requestedBy: ['@ist/root'],
  };

  it('an entry WITHOUT gitlabGroupId is byte-identical to the frozen v0.1.0 golden', () => {
    expect(serializeEntry(base)).toBe(GOLDEN_V010_BYTES);
  });

  it('gitlabGroupId: undefined contributes ZERO bytes (0-diff vs golden)', () => {
    const withUndefined: LockEntry = { ...base, gitlabGroupId: undefined };
    expect(serializeEntry(withUndefined)).toBe(GOLDEN_V010_BYTES);
  });

  it('a present gitlabGroupId adds exactly one sorted key (and only then differs)', () => {
    const withId: LockEntry = { ...base, gitlabGroupId: 99 };
    const out = serializeEntry(withId);
    expect(out).not.toBe(GOLDEN_V010_BYTES);
    // sorted between "group" and "installTarget" (g-i-t-l… < ins…)
    expect(out).toContain('  "gitlabGroupId": 99,\n');
    // removing the new key restores the exact golden bytes.
    const { gitlabGroupId: _drop, ...rest } = withId;
    expect(serializeEntry(rest)).toBe(GOLDEN_V010_BYTES);
  });
});

// ---------------------------------------------------------------------------
// ADR0005 Phase-2 §A-1/§A-2 — PackageOrigin.proxyRef + ProxyConfig +
// DistkitManifest.proxies (all additive/optional; digest-inert).
// ---------------------------------------------------------------------------

describe('ADR0005 §A-1 PackageOrigin.proxyRef (additive)', () => {
  it('a PackageOrigin WITHOUT proxyRef still validates (back-compat)', () => {
    const legacy: PackageOrigin = { scope: '@ist', name: 'beta', group: 'microwiseai' };
    expect(isPackageOrigin(legacy)).toBe(true);
  });

  it('a PackageOrigin WITH a string proxyRef validates', () => {
    const o: PackageOrigin = {
      scope: '@ist',
      name: 'beta',
      group: 'microwiseai',
      proxyRef: 'primary-proxy',
    };
    expect(isPackageOrigin(o)).toBe(true);
  });

  it('a non-string proxyRef fails', () => {
    expect(isPackageOrigin({ name: 'beta', group: 'microwiseai', proxyRef: 7 })).toBe(false);
  });
});

describe('ADR0005 §A-1 isProxyConfig guard', () => {
  it('accepts a minimal config (endpoint only)', () => {
    const p: ProxyConfig = { endpoint: 'https://proxy.example/' };
    expect(isProxyConfig(p)).toBe(true);
  });

  it('accepts a config with an opaque tokenIdentityRef', () => {
    const p: ProxyConfig = {
      endpoint: 'https://proxy.example/',
      tokenIdentityRef: 'identity:ci-reader',
    };
    expect(isProxyConfig(p)).toBe(true);
  });

  it('rejects a missing/non-string endpoint', () => {
    expect(isProxyConfig({})).toBe(false);
    expect(isProxyConfig({ endpoint: 42 })).toBe(false);
  });

  it('rejects a non-string tokenIdentityRef', () => {
    expect(isProxyConfig({ endpoint: 'https://p/', tokenIdentityRef: 9 })).toBe(false);
  });

  it('rejects non-objects', () => {
    expect(isProxyConfig(null)).toBe(false);
    expect(isProxyConfig('proxy')).toBe(false);
  });
});

describe('ADR0005 §A-2 DistkitManifest.proxies (additive)', () => {
  const minimal: DistkitManifest = {
    manifestVersion: 1,
    target: '@ist/beta',
    registry: { '@ist': { group: 'microwiseai', url: 'https://reg/', ecosystem: 'npm' } },
  };

  it('a manifest WITHOUT proxies still validates (back-compat)', () => {
    expect(isDistkitManifest(minimal)).toBe(true);
    expect('proxies' in minimal).toBe(false);
  });

  it('proxies is omittable (undefined) and an empty map is valid', () => {
    expect(isDistkitManifest({ ...minimal, proxies: undefined })).toBe(true);
    expect(isDistkitManifest({ ...minimal, proxies: {} })).toBe(true);
  });

  it('a manifest with a valid proxies map + proxyRef origin validates', () => {
    const full: DistkitManifest = {
      ...minimal,
      packageOrigins: [{ scope: '@ist', name: 'beta', group: 'microwiseai', proxyRef: 'primary' }],
      proxies: {
        primary: { endpoint: 'https://proxy.example/', tokenIdentityRef: 'identity:ci' },
        publicMirror: { endpoint: 'https://mirror.example/' },
      },
    };
    expect(isDistkitManifest(full)).toBe(true);
  });

  it('a proxies map with a bad ProxyConfig value fails', () => {
    expect(isDistkitManifest({ ...minimal, proxies: { p: { endpoint: 7 } } })).toBe(false);
    expect(isDistkitManifest({ ...minimal, proxies: { p: null } })).toBe(false);
  });

  it('proxies must be an object, not an array', () => {
    expect(isDistkitManifest({ ...minimal, proxies: [] })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ADR0005 Phase-2 §A / group-authority — PackageOrigin.gitlabGroupId (additive).
// Offline numeric-authority projection, homomorphic with LockEntry.gitlabGroupId;
// optional + digest-inert (present-key sort contributes zero bytes when absent).
// ---------------------------------------------------------------------------

describe('ADR0005 §A PackageOrigin.gitlabGroupId (additive)', () => {
  const legacy: PackageOrigin = { scope: '@ist', name: 'beta', group: 'microwiseai' };

  it('a PackageOrigin WITHOUT gitlabGroupId still validates (back-compat)', () => {
    expect(isPackageOrigin(legacy)).toBe(true);
    expect('gitlabGroupId' in legacy).toBe(false);
  });

  it('a PackageOrigin WITH a numeric gitlabGroupId validates', () => {
    const o: PackageOrigin = { ...legacy, gitlabGroupId: 42 };
    expect(isPackageOrigin(o)).toBe(true);
  });

  it('a PackageOrigin with gitlabGroupId: undefined validates (absent-equivalent)', () => {
    expect(isPackageOrigin({ ...legacy, gitlabGroupId: undefined })).toBe(true);
  });

  it('a scope-less (ecosystem-neutral) origin may carry gitlabGroupId', () => {
    expect(isPackageOrigin({ name: 'requests', group: 'partner-group', gitlabGroupId: 7 })).toBe(
      true,
    );
  });

  it('a non-numeric gitlabGroupId is rejected (tolerance line)', () => {
    expect(isPackageOrigin({ ...legacy, gitlabGroupId: '42' })).toBe(false);
    expect(isPackageOrigin({ ...legacy, gitlabGroupId: null })).toBe(false);
    expect(isPackageOrigin({ ...legacy, gitlabGroupId: {} })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ★ Digest inertness for PackageOrigin.gitlabGroupId (mirrors core serialize.ts
// stableKeyReplacer — the same present-key-sort semantics behind
// computeManifestDigest). Absent field ⇒ byte-identical to the pre-field golden
// (0-diff); a present value is content-sensitive (changing it changes the bytes).
// ---------------------------------------------------------------------------

describe('ADR0005 §A PackageOrigin.gitlabGroupId digest inertness', () => {
  // Local mirror of core/src/serialize.ts stableKeyReplacer: sort only present
  // keys of plain objects; primitives/arrays pass through.
  const stableKeyReplacer = (_key: string, value: unknown): unknown => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const src = value as Record<string, unknown>;
      return Object.keys(src)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = src[k];
          return acc;
        }, {});
    }
    return value;
  };
  const serialize = (o: unknown): string => JSON.stringify(o, stableKeyReplacer, 2) + '\n';

  const base: PackageOrigin = { scope: '@ist', name: 'beta', group: 'microwiseai' };

  // Frozen pre-field bytes for `base` — the golden (an existing manifest origin).
  const GOLDEN_PRE_FIELD_BYTES =
    '{\n' +
    '  "group": "microwiseai",\n' +
    '  "name": "beta",\n' +
    '  "scope": "@ist"\n' +
    '}\n';

  it('an origin WITHOUT gitlabGroupId is byte-identical to the frozen golden', () => {
    expect(serialize(base)).toBe(GOLDEN_PRE_FIELD_BYTES);
  });

  it('gitlabGroupId: undefined contributes ZERO bytes (existing manifest digest unchanged)', () => {
    expect(serialize({ ...base, gitlabGroupId: undefined })).toBe(GOLDEN_PRE_FIELD_BYTES);
  });

  it('a present gitlabGroupId is content-sensitive (changes the serialized bytes)', () => {
    const out = serialize({ ...base, gitlabGroupId: 99 });
    expect(out).not.toBe(GOLDEN_PRE_FIELD_BYTES);
    // sorted between "group" and "name" (gitlabGroupId < name).
    expect(out).toContain('  "gitlabGroupId": 99,\n');
    // a DIFFERENT value yields DIFFERENT bytes (content-sensitive, not just presence).
    expect(serialize({ ...base, gitlabGroupId: 100 })).not.toBe(out);
    // removing the field restores the exact golden bytes (fully additive/inert).
    const { gitlabGroupId: _drop, ...rest } = { ...base, gitlabGroupId: 99 };
    expect(serialize(rest)).toBe(GOLDEN_PRE_FIELD_BYTES);
  });
});
