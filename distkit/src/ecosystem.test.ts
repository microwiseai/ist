/**
 * Round2 — ecosystem-aware routing + decentralization + open-union default.
 *
 * Coverage:
 *   (1) resolveRoutingForPackage — scope default, ecosystem default 'npm' (C4),
 *       ecosystem from RegistryEntry, per-package origin precedence, fallbacks,
 *       fail-loud throws (unscoped / unresolved / empty group / requireUrl).
 *   (2) resolveRegistryEntry — deprecated wrapper: {scope,group,url} shape,
 *       ecosystem-free, ignores origins (C3 backward compat).
 *   (3) deriveRoutingScopes — origins scope union (additive; omitted => unchanged).
 *   (4) writer open-union default — npmjs-public unchanged; pypi-public now
 *       PRODUCED symmetric to npmjs-public (M2/0.2.2, L2 resolved); unknown
 *       adapter origin requires url / fail-loud (L1).
 */
import { describe, it, expect } from 'vitest';
import { isResolvedFrom } from '@microwiseai/distkit-schema';
import type {
  RegistryModel,
  PackageOrigin,
  ResolveFromFn,
} from '@microwiseai/distkit-schema';
import {
  resolveRoutingForPackage,
  resolveRegistryEntry,
  deriveRoutingScopes,
  writeLock,
  PYPI_PUBLIC_REGISTRY_URL,
} from './index.js';
import type { ResolvedPackageInput, WriteLockOptions } from './index.js';

const MODEL: RegistryModel = {
  '@ist': { group: 'microwiseai', url: 'https://example.test/ist/' },
  '@py': { group: 'pygroup', url: 'https://example.test/py/', ecosystem: 'pypi' },
  '@legacy': { group: 'legacygroup' }, // url-less (legacy shape)
  '@bad': { group: '' }, // empty group
};

// ---------------------------------------------------------------------------
// (1) resolveRoutingForPackage
// ---------------------------------------------------------------------------

describe('resolveRoutingForPackage', () => {
  it('resolves scope default with ecosystem defaulting to npm (C4)', () => {
    expect(resolveRoutingForPackage('@ist/loggable-cli', MODEL)).toEqual({
      scope: '@ist',
      group: 'microwiseai',
      url: 'https://example.test/ist/',
      ecosystem: 'npm',
    });
  });

  it('surfaces RegistryEntry.ecosystem when present', () => {
    expect(resolveRoutingForPackage('@py/tool', MODEL).ecosystem).toBe('pypi');
  });

  it('a per-package origin overrides the scope default group (url/ecosystem fall back)', () => {
    const origins: PackageOrigin[] = [{ scope: '@ist', name: 'special', group: 'partner' }];
    expect(resolveRoutingForPackage('@ist/special', MODEL, { origins })).toEqual({
      scope: '@ist',
      group: 'partner', // overridden
      url: 'https://example.test/ist/', // fell back to scope entry
      ecosystem: 'npm',
    });
  });

  it('an origin only applies to its (scope,name); siblings keep the default', () => {
    const origins: PackageOrigin[] = [{ scope: '@ist', name: 'special', group: 'partner' }];
    expect(resolveRoutingForPackage('@ist/other', MODEL, { origins }).group).toBe('microwiseai');
  });

  it('an origin may carry its own url + ecosystem', () => {
    const origins: PackageOrigin[] = [
      { scope: '@ist', name: 'pytool', group: 'pg', url: 'https://o/', ecosystem: 'pypi' },
    ];
    expect(resolveRoutingForPackage('@ist/pytool', MODEL, { origins })).toEqual({
      scope: '@ist',
      group: 'pg',
      url: 'https://o/',
      ecosystem: 'pypi',
    });
  });

  it('an origin resolves a scope absent from the registry (decentralization)', () => {
    const origins: PackageOrigin[] = [{ scope: '@new', name: 'thing', group: 'ng' }];
    expect(resolveRoutingForPackage('@new/thing', MODEL, { origins })).toEqual({
      scope: '@new',
      group: 'ng',
      url: undefined,
      ecosystem: 'npm',
    });
  });

  it('url-less entry: returns url undefined, or throws under requireUrl', () => {
    expect(resolveRoutingForPackage('@legacy/x', MODEL).url).toBeUndefined();
    expect(() => resolveRoutingForPackage('@legacy/x', MODEL, { requireUrl: true })).toThrow(
      /no "url" but requireUrl/,
    );
  });

  it('fails loud: unscoped / unresolved scope / empty group (C1 no fallback)', () => {
    expect(() => resolveRoutingForPackage('lodash', MODEL)).toThrow(/unscoped/);
    expect(() => resolveRoutingForPackage('@nope/x', MODEL)).toThrow(
      /no registry entry for scope .* no bundled owner-group fallback/,
    );
    expect(() => resolveRoutingForPackage('@bad/x', MODEL)).toThrow(/missing or empty "group"/);
  });
});

// ---------------------------------------------------------------------------
// (2) resolveRegistryEntry — deprecated backward-compatible wrapper
// ---------------------------------------------------------------------------

describe('resolveRegistryEntry (deprecated alias)', () => {
  it('returns the v0.1.x {scope,group,url} shape (no ecosystem field)', () => {
    const r = resolveRegistryEntry('@ist/x', MODEL);
    expect(Object.keys(r).sort()).toEqual(['group', 'scope', 'url']);
    expect(r).toEqual({ scope: '@ist', group: 'microwiseai', url: 'https://example.test/ist/' });
  });

  it('preserves throw semantics (unresolved scope, requireUrl)', () => {
    expect(() => resolveRegistryEntry('@nope/x', MODEL)).toThrow();
    expect(() => resolveRegistryEntry('@legacy/x', MODEL, { requireUrl: true })).toThrow();
    expect(resolveRegistryEntry('@legacy/x', MODEL).url).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// (3) deriveRoutingScopes — origins union (additive)
// ---------------------------------------------------------------------------

describe('deriveRoutingScopes with per-package origins', () => {
  it('unions registry ∪ overlay ∪ origin scopes (deduped, sorted, shape-filtered)', () => {
    const origins: PackageOrigin[] = [
      { scope: '@fromorigin', name: 'a', group: 'g' },
      { scope: 'not-a-scope', name: 'b', group: 'g' }, // ignored (bad shape)
      { scope: '@ist', name: 'c', group: 'g' }, // dup with registry
    ];
    expect(deriveRoutingScopes(MODEL, ['@overlay'], origins)).toEqual([
      '@bad',
      '@fromorigin',
      '@ist',
      '@legacy',
      '@overlay',
      '@py',
    ]);
  });

  it('omitting origins leaves the pre-decentralization behaviour unchanged (C3)', () => {
    expect(deriveRoutingScopes(MODEL)).toEqual(deriveRoutingScopes(MODEL, [], []));
  });
});

// ---------------------------------------------------------------------------
// (4) writer open-union default + M2 gate (L1/L2)
// ---------------------------------------------------------------------------

function input(over: Partial<ResolvedPackageInput> = {}): ResolvedPackageInput {
  return {
    name: '@ist/pkg',
    version: '1.0.0',
    installer: 'npm',
    source: 'proxy',
    group: 'g',
    url: 'https://example.test/',
    installTarget: 'cli-global',
    accessTier: 'public',
    isDirect: true,
    requestedBy: ['@ist/root'],
    ...over,
  };
}
const opts = (resolveFrom: ResolveFromFn): WriteLockOptions => ({
  generatedFor: '@ist/root@1.0.0',
  manifestDigest: 'sha256:deadbeef',
  resolveFrom,
});

describe('writer open-union default (Round2)', () => {
  it('L2 RESOLVED: pypi-public is produced symmetric to npmjs-public (M2/0.2.2)', () => {
    // Previously GATED; now schema 0.2.2 lands the pypi-public url/group invariant
    // so the writer routes it exactly like npmjs-public (forced group=null + url).
    const lock = writeLock([input({ url: undefined, group: undefined })], opts(() => 'pypi-public'));
    const e = lock.packages[0];
    expect(e.resolvedFrom).toBe('pypi-public');
    expect(e.group).toBeNull();
    expect(e.url).toBe(PYPI_PUBLIC_REGISTRY_URL);
  });

  it('L2: pypi-public ignores a caller-supplied group/url (forced canonical)', () => {
    const lock = writeLock(
      [input({ group: 'ignored', url: 'https://ignored.example/' })],
      opts(() => 'pypi-public'),
    );
    expect(lock.packages[0].group).toBeNull();
    expect(lock.packages[0].url).toBe(PYPI_PUBLIC_REGISTRY_URL);
  });

  it('L2: gitlab-pypi (non-public) routes like any real origin — needs a url', () => {
    // with a url -> produced; url preserved (no forced invariant).
    const lock = writeLock([input({ url: 'https://gl/pypi/' })], opts(() => 'gitlab-pypi'));
    expect(lock.packages[0].resolvedFrom).toBe('gitlab-pypi');
    expect(lock.packages[0].url).toBe('https://gl/pypi/');
    // without a url -> fail loud.
    expect(() => writeLock([input({ url: undefined })], opts(() => 'gitlab-pypi'))).toThrow(
      /non-public origin requires a non-empty url/,
    );
  });

  it('L1: an unknown adapter origin (open tail) is url-required, not silently passed', () => {
    const adapter: ResolveFromFn = () => 'crates-io'; // open-union value
    // guard rejects it as not-core-known (closed-guard rejection)
    expect(isResolvedFrom('crates-io')).toBe(false);
    expect(isResolvedFrom('pypi-public')).toBe(true);
    // writer requires a url for it; with one it is produced verbatim.
    expect(() => writeLock([input({ url: '' })], opts(adapter))).toThrow(
      /non-public origin requires a non-empty url/,
    );
    const lock = writeLock([input({ url: 'https://crates/' })], opts(adapter));
    expect(lock.packages[0].resolvedFrom).toBe('crates-io');
    expect(lock.packages[0].url).toBe('https://crates/');
  });

  it('npmjs-public still tolerates an omitted url (unchanged; C2)', () => {
    const lock = writeLock(
      [input({ name: '@glpkg/cli', url: undefined, group: undefined })],
      opts(() => 'npmjs-public'),
    );
    expect(lock.packages[0].group).toBeNull();
    expect(lock.packages[0].resolvedFrom).toBe('npmjs-public');
  });
});
