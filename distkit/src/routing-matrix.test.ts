/**
 * Routing matrix SSOT — resolveInstallDirective must MATCH every ROUTING_MATRIX
 * row, and enforce the hard invariants (C1 public token-less regardless of tier,
 * O2 our-proxy tier bifurcation, GL always-pat, EC ecosystem consistency,
 * unmodeled origin fail-loud).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { NPMJS_PUBLIC_REGISTRY_URL, PYPI_PUBLIC_REGISTRY_URL } from '@microwiseai/distkit-schema';
import type { AccessTier } from '@microwiseai/distkit-schema';
import {
  ROUTING_MATRIX,
  resolveInstallDirective,
  RoutingMatrixError,
  ECOSYSTEM_INSTALLER,
  registerEcosystemInstaller,
  PUBLIC_ORIGIN,
} from './routing-matrix.js';
import type { RoutingRow, InstallDirective } from './routing-matrix.js';

/** Representative accessTier for a row's tier scope. */
function tierFor(scope: 'any' | 'public' | 'non-public'): AccessTier {
  return scope === 'non-public' ? 'licensed' : 'public';
}

describe('resolveInstallDirective matches ROUTING_MATRIX row-for-row', () => {
  for (const row of ROUTING_MATRIX) {
    it(`row ${row.id}`, () => {
      const d = resolveInstallDirective({
        resolvedFrom: row.resolvedFrom,
        accessTier: tierFor(row.accessTierScope),
        ecosystem: row.ecosystem,
      });
      expect(d.tokenRequirement).toBe(row.tokenRequirement);
      expect(d.urlSource).toBe(row.urlSource);
      expect(d.installer).toBe(row.installer);
    });
  }

  it('covers all fourteen canonical rows', () => {
    // 10 npm/pypi rows (unchanged) + 4 generic rows (0.5.2):
    //   our-proxy±public+generic, gitlab-registry±public+generic.
    expect(ROUTING_MATRIX).toHaveLength(14);
  });
});

describe('[C1] public origins are token-less regardless of accessTier', () => {
  const tiers: AccessTier[] = ['public', 'authenticated', 'licensed', 'restricted'];
  for (const tier of tiers) {
    it(`npmjs-public @${tier} -> none + canonical npmjs url`, () => {
      const d = resolveInstallDirective({ resolvedFrom: 'npmjs-public', accessTier: tier, ecosystem: 'npm' });
      expect(d.tokenRequirement).toBe('none');
      expect(d.canonicalUrl).toBe(NPMJS_PUBLIC_REGISTRY_URL);
    });
    it(`pypi-public @${tier} -> none + canonical pypi url`, () => {
      const d = resolveInstallDirective({ resolvedFrom: 'pypi-public', accessTier: tier, ecosystem: 'pypi' });
      expect(d.tokenRequirement).toBe('none');
      expect(d.canonicalUrl).toBe(PYPI_PUBLIC_REGISTRY_URL);
    });
  }
});

describe('[O2] our-proxy bifurcates on accessTier', () => {
  it('our-proxy + public -> none (anonymous free serving)', () => {
    expect(
      resolveInstallDirective({ resolvedFrom: 'our-proxy', accessTier: 'public', ecosystem: 'npm' })
        .tokenRequirement,
    ).toBe('none');
  });
  for (const tier of ['authenticated', 'licensed', 'restricted'] as AccessTier[]) {
    it(`our-proxy + ${tier} -> entitlement`, () => {
      expect(
        resolveInstallDirective({ resolvedFrom: 'our-proxy', accessTier: tier, ecosystem: 'pypi' })
          .tokenRequirement,
      ).toBe('entitlement');
    });
  }
  it('our-proxy installer follows ecosystem (npm->npm, pypi->pip)', () => {
    expect(resolveInstallDirective({ resolvedFrom: 'our-proxy', accessTier: 'public', ecosystem: 'npm' }).installer).toBe('npm');
    expect(resolveInstallDirective({ resolvedFrom: 'our-proxy', accessTier: 'public', ecosystem: 'pypi' }).installer).toBe('pip');
  });
});

describe('[GL] direct GitLab registries bifurcate on accessTier (group=registry)', () => {
  // PUBLIC tier ⇒ anonymous group registry (NO PAT). group=registry model.
  it('gitlab-direct + public -> none + gitlab-registry (npm, anonymous group registry)', () => {
    const d = resolveInstallDirective({ resolvedFrom: 'gitlab-direct', accessTier: 'public', ecosystem: 'npm' });
    expect(d.tokenRequirement).toBe('none');
    expect(d.urlSource).toBe('gitlab-registry');
    expect(d.installer).toBe('npm');
  });
  it('gitlab-pypi + public -> none + gitlab-registry (pip, anonymous group index)', () => {
    const d = resolveInstallDirective({ resolvedFrom: 'gitlab-pypi', accessTier: 'public', ecosystem: 'pypi' });
    expect(d.tokenRequirement).toBe('none');
    expect(d.installer).toBe('pip');
  });
  // NON-PUBLIC tiers ⇒ a GitLab PAT (unchanged; no regression).
  for (const tier of ['authenticated', 'licensed', 'restricted'] as AccessTier[]) {
    it(`gitlab-direct + ${tier} -> gitlab-pat (npm)`, () => {
      const d = resolveInstallDirective({ resolvedFrom: 'gitlab-direct', accessTier: tier, ecosystem: 'npm' });
      expect(d.tokenRequirement).toBe('gitlab-pat');
      expect(d.urlSource).toBe('gitlab-registry');
    });
    it(`gitlab-pypi + ${tier} -> gitlab-pat (pip)`, () => {
      const d = resolveInstallDirective({ resolvedFrom: 'gitlab-pypi', accessTier: tier, ecosystem: 'pypi' });
      expect(d.tokenRequirement).toBe('gitlab-pat');
      expect(d.installer).toBe('pip');
    });
  }
});

describe('[generic] (0.5.2) ecosystem-neutral raw-artifact routing via glpkg', () => {
  // installer is ALWAYS glpkg (seeded); canonicalUrl is ALWAYS null (generic pins
  // no native registry url). glpkg CONSUMES the directive — synthesizes nothing.
  it('our-proxy + generic + public -> {none, proxy, glpkg}', () => {
    const d = resolveInstallDirective({ resolvedFrom: 'our-proxy', accessTier: 'public', ecosystem: 'generic' });
    expect(d).toEqual({ tokenRequirement: 'none', urlSource: 'proxy', installer: 'glpkg', canonicalUrl: null });
  });
  it('our-proxy + generic + licensed -> {entitlement, proxy, glpkg}', () => {
    const d = resolveInstallDirective({ resolvedFrom: 'our-proxy', accessTier: 'licensed', ecosystem: 'generic' });
    expect(d).toEqual({ tokenRequirement: 'entitlement', urlSource: 'proxy', installer: 'glpkg', canonicalUrl: null });
  });
  it('gitlab-registry + generic + public -> {none, gitlab-registry, glpkg}', () => {
    const d = resolveInstallDirective({ resolvedFrom: 'gitlab-registry', accessTier: 'public', ecosystem: 'generic' });
    expect(d).toEqual({ tokenRequirement: 'none', urlSource: 'gitlab-registry', installer: 'glpkg', canonicalUrl: null });
  });
  for (const tier of ['authenticated', 'licensed', 'restricted'] as AccessTier[]) {
    it(`gitlab-registry + generic + ${tier} -> {gitlab-pat, gitlab-registry, glpkg}`, () => {
      const d = resolveInstallDirective({ resolvedFrom: 'gitlab-registry', accessTier: tier, ecosystem: 'generic' });
      expect(d).toEqual({ tokenRequirement: 'gitlab-pat', urlSource: 'gitlab-registry', installer: 'glpkg', canonicalUrl: null });
    });
  }
  it('gitlab-registry is ecosystem-ORTHOGONAL — routes npm/pypi too (no [EC] pin)', () => {
    // No throw for any ecosystem on gitlab-registry (unlike gitlab-direct/gitlab-pypi which pin).
    expect(resolveInstallDirective({ resolvedFrom: 'gitlab-registry', accessTier: 'public', ecosystem: 'npm' }).installer).toBe('npm');
    expect(resolveInstallDirective({ resolvedFrom: 'gitlab-registry', accessTier: 'licensed', ecosystem: 'pypi' })).toEqual({
      tokenRequirement: 'gitlab-pat', urlSource: 'gitlab-registry', installer: 'pip', canonicalUrl: null,
    });
  });
});

describe('[EC] ecosystem consistency + unmodeled origins fail loud', () => {
  it('npmjs-public with ecosystem=pypi -> throws', () => {
    expect(() =>
      resolveInstallDirective({ resolvedFrom: 'npmjs-public', accessTier: 'public', ecosystem: 'pypi' }),
    ).toThrow(RoutingMatrixError);
  });
  it('gitlab-pypi with ecosystem=npm -> throws', () => {
    expect(() =>
      resolveInstallDirective({ resolvedFrom: 'gitlab-pypi', accessTier: 'public', ecosystem: 'npm' }),
    ).toThrow(RoutingMatrixError);
  });
  it('an unmodeled resolvedFrom (open tail) -> throws (no guessed policy)', () => {
    expect(() =>
      resolveInstallDirective({ resolvedFrom: 'crates-io', accessTier: 'public', ecosystem: 'npm' }),
    ).toThrow(/unmodeled resolvedFrom/);
  });
  it('our-proxy with an unmodeled ecosystem -> throws', () => {
    expect(() =>
      resolveInstallDirective({ resolvedFrom: 'our-proxy', accessTier: 'public', ecosystem: 'ruby' }),
    ).toThrow(/unmodeled ecosystem/);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// W2 (H2): the matrix is DATA-DRIVEN + ecosystem-OPEN. The seed data (npm+pypi)
// must produce byte-identical directives (non-regression), AND a brand-new
// ecosystem must be routable by adding a DATA entry with no code branch.
// ────────────────────────────────────────────────────────────────────────────

describe('[W2] data-driven seed tables', () => {
  it('ECOSYSTEM_INSTALLER seeds npm->npm, pypi->pip, generic->glpkg', () => {
    expect(ECOSYSTEM_INSTALLER.get('npm')).toBe('npm');
    expect(ECOSYSTEM_INSTALLER.get('pypi')).toBe('pip');
    // 0.5.2: `generic` (ecosystem-neutral raw artifact) installs via glpkg —
    // no NEW installer value minted ('glpkg' already known). Seeded (always
    // available), not registered at wire-up.
    expect(ECOSYSTEM_INSTALLER.get('generic')).toBe('glpkg');
    // seed set is exactly the three ecosystems (no hidden extras leaking policy).
    expect([...ECOSYSTEM_INSTALLER.keys()].sort()).toEqual(['generic', 'npm', 'pypi']);
  });

  it('PUBLIC_ORIGIN seeds the two public origins from the schema SSOT urls', () => {
    expect(Object.keys(PUBLIC_ORIGIN).sort()).toEqual(['npmjs-public', 'pypi-public']);
    expect(PUBLIC_ORIGIN['npmjs-public']).toMatchObject({
      canonicalUrl: NPMJS_PUBLIC_REGISTRY_URL,
      ecosystem: 'npm',
      urlSource: 'canonical-npmjs',
    });
    expect(PUBLIC_ORIGIN['pypi-public']).toMatchObject({
      canonicalUrl: PYPI_PUBLIC_REGISTRY_URL,
      ecosystem: 'pypi',
      urlSource: 'canonical-pypi',
    });
  });
});

describe('[W2] NON-REGRESSION: npm+pypi directives are byte-identical after the refactor', () => {
  // A frozen snapshot of the EXACT directive for all 10 rows. If the data-driven
  // rewrite ever perturbs an output, this fails loud. The gitlab rows are now
  // bifurcated (public⇒none anonymous group registry, non-public⇒gitlab-pat).
  const EXPECTED: Record<string, InstallDirective> = {
    'npmjs-public': { tokenRequirement: 'none', urlSource: 'canonical-npmjs', installer: 'npm', canonicalUrl: NPMJS_PUBLIC_REGISTRY_URL },
    'pypi-public': { tokenRequirement: 'none', urlSource: 'canonical-pypi', installer: 'pip', canonicalUrl: PYPI_PUBLIC_REGISTRY_URL },
    'our-proxy+public+npm': { tokenRequirement: 'none', urlSource: 'proxy', installer: 'npm', canonicalUrl: null },
    'our-proxy+public+pypi': { tokenRequirement: 'none', urlSource: 'proxy', installer: 'pip', canonicalUrl: null },
    'our-proxy+licensed+npm': { tokenRequirement: 'entitlement', urlSource: 'proxy', installer: 'npm', canonicalUrl: null },
    'our-proxy+licensed+pypi': { tokenRequirement: 'entitlement', urlSource: 'proxy', installer: 'pip', canonicalUrl: null },
    'gitlab-direct+public': { tokenRequirement: 'none', urlSource: 'gitlab-registry', installer: 'npm', canonicalUrl: null },
    'gitlab-direct+private': { tokenRequirement: 'gitlab-pat', urlSource: 'gitlab-registry', installer: 'npm', canonicalUrl: null },
    'gitlab-pypi+public': { tokenRequirement: 'none', urlSource: 'gitlab-registry', installer: 'pip', canonicalUrl: null },
    'gitlab-pypi+private': { tokenRequirement: 'gitlab-pat', urlSource: 'gitlab-registry', installer: 'pip', canonicalUrl: null },
    // generic (0.5.2) — installer=glpkg, canonicalUrl=null; proxy tier-bifurcated, gitlab-registry tier-bifurcated.
    'our-proxy+public+generic': { tokenRequirement: 'none', urlSource: 'proxy', installer: 'glpkg', canonicalUrl: null },
    'our-proxy+non-public+generic': { tokenRequirement: 'entitlement', urlSource: 'proxy', installer: 'glpkg', canonicalUrl: null },
    'gitlab-registry+public+generic': { tokenRequirement: 'none', urlSource: 'gitlab-registry', installer: 'glpkg', canonicalUrl: null },
    'gitlab-registry+private+generic': { tokenRequirement: 'gitlab-pat', urlSource: 'gitlab-registry', installer: 'glpkg', canonicalUrl: null },
  };

  for (const row of ROUTING_MATRIX) {
    it(`row ${row.id} directive is unchanged`, () => {
      const d = resolveInstallDirective({
        resolvedFrom: row.resolvedFrom,
        accessTier: tierFor(row.accessTierScope),
        ecosystem: row.ecosystem,
      });
      expect(d).toEqual(EXPECTED[row.id]);
    });
  }
});

describe('[W2] a NEW ecosystem registers via DATA (no code branch)', () => {
  // Guard non-regression: never leave a test ecosystem in the shared map.
  afterEach(() => {
    ECOSYSTEM_INSTALLER.delete('java');
    ECOSYSTEM_INSTALLER.delete('nuget');
  });

  it('an unregistered ecosystem fails loud BEFORE registration', () => {
    expect(() =>
      resolveInstallDirective({ resolvedFrom: 'our-proxy', accessTier: 'licensed', ecosystem: 'java' }),
    ).toThrow(/unmodeled ecosystem/);
  });

  it('registering java->maven routes a java package through our-proxy — no resolveInstallDirective edit', () => {
    registerEcosystemInstaller('java', 'maven'); // ← DATA registration, not a code branch
    const d = resolveInstallDirective({ resolvedFrom: 'our-proxy', accessTier: 'licensed', ecosystem: 'java' });
    // installer is data-derived; the origin's tier/url policy is reused unchanged.
    expect(d.installer).toBe('maven');
    expect(d.tokenRequirement).toBe('entitlement');
    expect(d.urlSource).toBe('proxy');
    expect(d.canonicalUrl).toBeNull();
    // public tier on the same new ecosystem still bifurcates correctly (data, not branch).
    expect(
      resolveInstallDirective({ resolvedFrom: 'our-proxy', accessTier: 'public', ecosystem: 'java' }).tokenRequirement,
    ).toBe('none');
  });

  it('a RoutingRow for a hypothetical nuget package is expressible (open ecosystem type) and routes', () => {
    registerEcosystemInstaller('nuget', 'nuget');
    // The row TYPE-CHECKS with ecosystem:'nuget' — proof RoutingRow.ecosystem is the open union.
    const row: RoutingRow = {
      id: 'our-proxy+public+nuget',
      resolvedFrom: 'our-proxy',
      accessTierScope: 'public',
      ecosystem: 'nuget',
      tokenRequirement: 'none',
      urlSource: 'proxy',
      installer: 'nuget',
      meaning: 'hypothetical nuget package served via the proxy (first-class equal).',
      invariant: 'O2: our-proxy+public ⇒ no token; installer resolved from ecosystem data.',
      example: 'Some.Nuget.Pkg @public tier via proxy',
    };
    const d = resolveInstallDirective({
      resolvedFrom: row.resolvedFrom,
      accessTier: tierFor(row.accessTierScope),
      ecosystem: row.ecosystem,
    });
    expect(d.installer).toBe(row.installer);
    expect(d.tokenRequirement).toBe(row.tokenRequirement);
    expect(d.urlSource).toBe(row.urlSource);
  });

  it('npm+pypi remain byte-identical WHILE a new ecosystem is registered (isolation)', () => {
    registerEcosystemInstaller('java', 'maven');
    expect(resolveInstallDirective({ resolvedFrom: 'npmjs-public', accessTier: 'public', ecosystem: 'npm' })).toEqual({
      tokenRequirement: 'none',
      urlSource: 'canonical-npmjs',
      installer: 'npm',
      canonicalUrl: NPMJS_PUBLIC_REGISTRY_URL,
    });
    expect(resolveInstallDirective({ resolvedFrom: 'our-proxy', accessTier: 'licensed', ecosystem: 'pypi' }).installer).toBe('pip');
  });
});
