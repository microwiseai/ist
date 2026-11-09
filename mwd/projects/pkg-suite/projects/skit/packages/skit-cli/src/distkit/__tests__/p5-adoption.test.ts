/**
 * P5 distkit-adoption seam tests (golden-fixture + determinism + C1).
 *
 * Validates skit's three P5 wirings against a hand-authored golden fixture:
 *   (i)   ResolveFromFn mapping table (representative input -> origin),
 *   (ii)  deriveProxyRoutingScopes sorted output + the resulting .npmrc lines,
 *   (iii) resolveInstallDirective decisions (resolvedFrom x accessTier x ecosystem).
 * Plus: determinism (two runs byte-identical) and C1 (public/none paths emit NO
 * auth line in the temp .npmrc).
 */
import { describe, it, expect } from 'vitest';
import { resolveInstallDirective, PUBLIC_RESOLVED_FROMS } from '@microwiseai/distkit';
import { isResolvedFrom } from '@microwiseai/distkit-schema';
import type { AccessTier, Ecosystem, DependencySource } from '@microwiseai/distkit-schema';
import golden from '../__fixtures__/p5-golden.json' with { type: 'json' };

import { resolveFrom } from '../resolve-from.js';
import { planNpmInstall, NotImplementedError } from '../install-directive.js';
import { deriveProxyRoutingScopes } from '../../lib.js';
import { buildScopedNpmrcContent } from '../../utils/temp-npmrc.js';

const NPMJS = 'https://registry.npmjs.org/';

describe('P5 #1 — ResolveFromFn (resolveFrom) golden mapping', () => {
  for (const row of golden.resolveFromTable) {
    it(`${row.name} src=${row.source} eco=${row.ecosystem ?? '(default)'} => ${row.resolvedFrom}`, () => {
      const got = resolveFrom(
        row.name,
        row.source as DependencySource,
        row.ecosystem as Ecosystem | undefined
      );
      expect(got).toBe(row.resolvedFrom);
      // Every mapped value must be a core-KNOWN ResolvedFrom (self-check guard).
      expect(isResolvedFrom(got)).toBe(true);
    });
  }

  it('C4 — omitting ecosystem behaves identically to passing "npm"', () => {
    expect(resolveFrom('@ist/foo', 'proxy')).toBe(resolveFrom('@ist/foo', 'proxy', 'npm'));
    expect(resolveFrom('@ist/foo', 'npm')).toBe(resolveFrom('@ist/foo', 'npm', 'npm'));
  });

  it('is deterministic (two runs identical for every row)', () => {
    const once = golden.resolveFromTable.map((r) =>
      resolveFrom(r.name, r.source as DependencySource, r.ecosystem as Ecosystem | undefined)
    );
    const twice = golden.resolveFromTable.map((r) =>
      resolveFrom(r.name, r.source as DependencySource, r.ecosystem as Ecosystem | undefined)
    );
    expect(twice).toEqual(once);
  });
});

describe('P5 #2 — deriveProxyRoutingScopes (adapter over core deriveRoutingScopes)', () => {
  it('legacy-only safety net, sorted (golden)', () => {
    const got = deriveProxyRoutingScopes(golden.deriveProxyRoutingScopes.legacyOnly.input);
    expect(got).toEqual(golden.deriveProxyRoutingScopes.legacyOnly.expected);
  });

  it('union of manifest ∪ env-less overlay ∪ legacy ∪ dep scopes, sorted (golden)', () => {
    const got = deriveProxyRoutingScopes(golden.deriveProxyRoutingScopes.union.input);
    expect(got).toEqual(golden.deriveProxyRoutingScopes.union.expected);
  });

  it('★ safety net preserved — legacy scopes always present (no npmjs-404 regression)', () => {
    const got = deriveProxyRoutingScopes({});
    for (const legacy of ['@ist', '@mwd-tools', '@mwd-deps', '@glpkg', '@microwiseai']) {
      expect(got).toContain(legacy);
    }
  });

  it('output is sorted + deduped (determinism property from core)', () => {
    const got = deriveProxyRoutingScopes(golden.deriveProxyRoutingScopes.union.input);
    expect(got).toEqual([...got].sort());
    expect(new Set(got).size).toBe(got.length);
  });

  it('is deterministic (two runs byte-identical)', () => {
    const a = deriveProxyRoutingScopes(golden.deriveProxyRoutingScopes.union.input);
    const b = deriveProxyRoutingScopes(golden.deriveProxyRoutingScopes.union.input);
    expect(b).toEqual(a);
  });
});

describe('P5 — .npmrc projection (@glpkg npmjs override preserved) + C1 no-auth', () => {
  // Reproduce what installNpmDeps does: derive scopes, drop npmjs-native scopes
  // from the proxy set and pin them to npmjs via an override, then render.
  function renderProxyNpmrc(): string {
    const scopes = new Set<string>(deriveProxyRoutingScopes(golden.deriveProxyRoutingScopes.union.input));
    const overrides: Record<string, string> = {};
    // @glpkg is the sole NPMJS_NATIVE scope today.
    scopes.delete('@glpkg');
    overrides['@glpkg'] = NPMJS;
    return buildScopedNpmrcContent([...scopes], golden.npmrc.proxyUrl, overrides);
  }

  it('renders the golden .npmrc lines (override first, then sorted proxy scopes)', () => {
    const content = renderProxyNpmrc();
    const lines = content.trimEnd().split('\n');
    expect(lines).toEqual(golden.npmrc.expectedLines);
  });

  it('★ @glpkg is pinned to npmjs (NOT the proxy) — no @glpkg proxy 401', () => {
    const content = renderProxyNpmrc();
    expect(content).toContain(`@glpkg:registry=${NPMJS}`);
    expect(content).not.toContain(`@glpkg:registry=${golden.npmrc.proxyUrl}`);
  });

  it('★ C1 — the proxy .npmrc carries NO auth line (token-free public path)', () => {
    const content = renderProxyNpmrc();
    for (const line of content.split('\n')) {
      expect(line).not.toMatch(/_auth|authToken|_password|:_/i);
    }
  });
});

describe('P5 #4 — resolveInstallDirective decisions (golden) + skit projection', () => {
  for (const row of golden.installDirectives) {
    it(`${row.resolvedFrom} × ${row.accessTier} × ${row.ecosystem} => ${row.directive.tokenRequirement}`, () => {
      const got = resolveInstallDirective({
        resolvedFrom: row.resolvedFrom,
        accessTier: row.accessTier as AccessTier,
        ecosystem: row.ecosystem as Ecosystem,
      });
      expect(got).toEqual(row.directive);
    });
  }

  it('is deterministic (two runs identical for every row)', () => {
    const run = () =>
      golden.installDirectives.map((r) =>
        resolveInstallDirective({
          resolvedFrom: r.resolvedFrom,
          accessTier: r.accessTier as AccessTier,
          ecosystem: r.ecosystem as Ecosystem,
        })
      );
    expect(run()).toEqual(run());
  });

  it('★ C1 — every PUBLIC origin yields tokenRequirement "none" (never regressed)', () => {
    for (const rf of PUBLIC_RESOLVED_FROMS) {
      const eco: Ecosystem = rf === 'pypi-public' ? 'pypi' : 'npm';
      // tier is irrelevant for public origins — assert across the closed set.
      for (const tier of ['public', 'authenticated', 'licensed', 'restricted'] as AccessTier[]) {
        const d = resolveInstallDirective({ resolvedFrom: rf, accessTier: tier, ecosystem: eco });
        expect(d.tokenRequirement).toBe('none');
      }
    }
  });
});

describe('P5 #4 — planNpmInstall projection (batch + fail-loud stubs)', () => {
  it('source npm => npmjs batch', () => {
    expect(planNpmInstall({ name: '@ist/foo', source: 'npm' }).batch).toBe('npmjs');
  });

  it('source proxy (non-native) => proxy batch, token-free', () => {
    const plan = planNpmInstall({ name: '@ist/foo', source: 'proxy' });
    expect(plan.batch).toBe('proxy');
    expect(plan.directive.tokenRequirement).toBe('none');
  });

  it('npmjs-native scope under source:proxy => npmjs batch (kept out of the proxy 401 batch)', () => {
    expect(planNpmInstall({ name: '@glpkg/cli', source: 'proxy' }).batch).toBe('npmjs');
  });

  it('the npm/proxy plans stay token-free (C1 by construction)', () => {
    for (const src of ['npm', 'proxy'] as const) {
      expect(planNpmInstall({ name: '@ist/foo', source: src }).directive.tokenRequirement).toBe('none');
    }
  });

  it('source gitlab (default public tier) => gitlab batch, token-free directive', () => {
    const plan = planNpmInstall({ name: '@ist/foo', source: 'gitlab' });
    expect(plan.batch).toBe('gitlab');
    // At the default public tier the directive is anonymous (tokenRequirement
    // 'none' + gitlab-registry); the PAT is an install-time enhancement only.
    expect(plan.directive.tokenRequirement).toBe('none');
    expect(plan.directive.urlSource).toBe('gitlab-registry');
  });

  it('source gitlab at a non-public tier => gitlab batch (gitlab-pat, anonymous-tolerant)', () => {
    for (const tier of ['authenticated', 'non-public'] as AccessTier[]) {
      const plan = planNpmInstall({ name: '@ist/foo', source: 'gitlab', accessTier: tier });
      expect(plan.batch).toBe('gitlab');
      expect(plan.directive.tokenRequirement).toBe('gitlab-pat');
      expect(plan.directive.urlSource).toBe('gitlab-registry');
    }
  });

  it('npmjs-native scope under source:gitlab => npmjs batch (carve-out preserved)', () => {
    expect(planNpmInstall({ name: '@glpkg/cli', source: 'gitlab' }).batch).toBe('npmjs');
  });

  it('★ HOLD — our-proxy + non-public tier throws NotImplementedError (entitlement pending)', () => {
    for (const tier of ['authenticated', 'licensed', 'restricted'] as AccessTier[]) {
      expect(() => planNpmInstall({ name: '@ist/foo', source: 'proxy', accessTier: tier })).toThrow(
        NotImplementedError
      );
    }
    expect(() => planNpmInstall({ name: '@ist/foo', source: 'proxy', accessTier: 'licensed' })).toThrow(
      /entitlement injection pending license-mgr contract/
    );
  });

  it('never fabricates or silently attaches a token: the entitlement path has no batch', () => {
    let threw = false;
    try {
      planNpmInstall({ name: '@ist/foo', source: 'proxy', accessTier: 'licensed' });
    } catch (e) {
      threw = true;
      expect(e).toBeInstanceOf(NotImplementedError);
    }
    expect(threw).toBe(true);
  });
});
