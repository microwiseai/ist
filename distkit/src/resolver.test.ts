/**
 * Registry resolver tests (P3 spec).
 *
 * Coverage:
 *   (a) scopeOf — scoped / unscoped / "@scope"-no-path.
 *   (b) resolveRegistryEntry — normal resolution from the manifest model.
 *   (c) unresolved scope THROWS with NO owner-group fallback.
 *   (d) url-less entry — returns { url: undefined } vs throws under requireUrl.
 *   (e) deriveRoutingScopes — union · sort · dedup · determinism · unscoped ignored.
 *   (f) resolver returns ROUTING only (no accessTier field).
 *   (g) self-check — no bundled owner group (110834981) / proxy (workers.dev) constant.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, it, expect } from 'vitest';
import type { RegistryModel } from '@microwiseai/distkit-schema';
import {
  scopeOf,
  resolveRegistryEntry,
  resolveRoutingForPackage,
  deriveRoutingScopes,
} from './index.js';
import type { PackageOrigin } from '@microwiseai/distkit-schema';

const MODEL: RegistryModel = {
  '@ist': { group: 'microwiseai', url: 'https://example.test/ist/' },
  '@microwiseai': { group: 'microwiseai', url: 'https://example.test/mwa/' },
  // url-less entry (legacy skit `registry` shape — url optional at manifest layer).
  '@legacy': { group: 'legacygroup' },
};

describe('scopeOf', () => {
  it('extracts the scope of a scoped name', () => {
    expect(scopeOf('@ist/loggable-cli')).toBe('@ist');
    expect(scopeOf('@microwiseai/distkit')).toBe('@microwiseai');
  });

  it('returns null for unscoped names', () => {
    expect(scopeOf('lodash')).toBeNull();
    expect(scopeOf('typescript')).toBeNull();
  });

  it('returns null for "@scope" with no path (not an installable package)', () => {
    expect(scopeOf('@ist')).toBeNull();
    expect(scopeOf('@')).toBeNull();
  });

  it('returns null for "@scope/" with an empty package name (L2)', () => {
    expect(scopeOf('@scope/')).toBeNull();
    expect(scopeOf('@ist/')).toBeNull();
  });

  it('routes a deeper multi-slash name by its scope', () => {
    expect(scopeOf('@scope/a/b')).toBe('@scope');
  });

  it('returns null for a malformed scope portion (whitespace)', () => {
    expect(scopeOf('@a b/x')).toBeNull();
    expect(scopeOf('@a\tb/x')).toBeNull();
  });

  it('compares VERBATIM — no case/Unicode normalization (L1)', () => {
    // Uppercase / Unicode scopes are returned as-is, never lowercased/NFC-folded.
    expect(scopeOf('@IST/Pkg')).toBe('@IST');
    expect(scopeOf('@café/x')).toBe('@café');
  });
});

describe('resolveRegistryEntry', () => {
  it('resolves {group, url} from the manifest model', () => {
    expect(resolveRegistryEntry('@ist/loggable-cli', MODEL)).toEqual({
      scope: '@ist',
      group: 'microwiseai',
      url: 'https://example.test/ist/',
    });
    expect(resolveRegistryEntry('@microwiseai/distkit', MODEL)).toEqual({
      scope: '@microwiseai',
      group: 'microwiseai',
      url: 'https://example.test/mwa/',
    });
  });

  it('THROWS for a scope not declared in the model — no owner-group fallback', () => {
    expect(() => resolveRegistryEntry('@unknown/pkg', MODEL)).toThrow(
      /no registry entry for scope "@unknown"/,
    );
    // The message must point at declaring the manifest entry, and explicitly
    // disclaim a bundled fallback (consumer-contract invariant).
    expect(() => resolveRegistryEntry('@unknown/pkg', MODEL)).toThrow(
      /no bundled owner-group fallback/,
    );
  });

  it('THROWS for an unscoped name (no scope to route)', () => {
    expect(() => resolveRegistryEntry('lodash', MODEL)).toThrow(/unscoped/);
  });

  it('resolution never invents a group for an unknown scope', () => {
    let group: string | undefined;
    try {
      group = resolveRegistryEntry('@unknown/pkg', MODEL).group;
    } catch {
      group = undefined;
    }
    // No fallback group is ever produced.
    expect(group).toBeUndefined();
  });

  describe('url-less entry', () => {
    it('returns { url: undefined } by default (caller decides)', () => {
      expect(resolveRegistryEntry('@legacy/thing', MODEL)).toEqual({
        scope: '@legacy',
        group: 'legacygroup',
        url: undefined,
      });
    });

    it('THROWS when requireUrl is set', () => {
      expect(() =>
        resolveRegistryEntry('@legacy/thing', MODEL, { requireUrl: true }),
      ).toThrow(/has no "url"/);
    });
  });

  describe('untrusted group (M2)', () => {
    it('THROWS for a missing "group" field', () => {
      // Intentionally malformed manifest: RegistryEntry requires group:string.
      const bad = { '@x': { url: 'https://example.test/x/' } } as unknown as RegistryModel;
      expect(() => resolveRegistryEntry('@x/pkg', bad)).toThrow(
        /missing or empty "group"/,
      );
    });

    it('THROWS for an empty "group" string (no owner-default laundering)', () => {
      const bad: RegistryModel = { '@x': { group: '', url: 'https://example.test/x/' } };
      expect(() => resolveRegistryEntry('@x/pkg', bad)).toThrow(
        /missing or empty "group"/,
      );
      // And never returns a blank-group routing target.
      let group: string | undefined;
      try {
        group = resolveRegistryEntry('@x/pkg', bad).group;
      } catch {
        group = undefined;
      }
      expect(group).toBeUndefined();
    });
  });

  it('does not resolve a scope via prototype keys ("__proto__")', () => {
    // scopeOf yields the literal scope; the lookup uses own-property only, so a
    // "@__proto__" scope is NOT silently satisfied by Object.prototype.
    expect(scopeOf('@__proto__/x')).toBe('@__proto__');
    expect(() => resolveRegistryEntry('@__proto__/x', MODEL)).toThrow(
      /no registry entry for scope "@__proto__"/,
    );
  });

  it('returns ROUTING only — no accessTier / tier field', () => {
    const routing = resolveRegistryEntry('@ist/loggable-cli', MODEL);
    expect(Object.keys(routing).sort()).toEqual(['group', 'scope', 'url']);
    expect(routing).not.toHaveProperty('accessTier');
    expect(routing).not.toHaveProperty('tier');
    expect(routing).not.toHaveProperty('access');
  });
});

// ---------------------------------------------------------------------------
// 0.4.0 (ADR 0003) — ecosystem-neutral (group, name) routing.
// ---------------------------------------------------------------------------

describe('resolveRoutingForPackage — ecosystem-neutral identity (0.4.0)', () => {
  it('an npm scoped name still routes via the scope-map (back-compat)', () => {
    expect(resolveRoutingForPackage('@ist/loggable-cli', MODEL)).toEqual({
      scope: '@ist',
      group: 'microwiseai',
      url: 'https://example.test/ist/',
      ecosystem: 'npm',
    });
  });

  it('an UNSCOPED pypi/go name routes via its (group, name) origin — NO throw', () => {
    // The pre-0.4.0 hard-throw on unscoped names is removed: a scope-less origin
    // routes the package by its ecosystem-neutral (group, name) identity.
    const origins: PackageOrigin[] = [
      { name: 'requests', group: 'py-group', ecosystem: 'pypi', url: 'https://gitlab/pypi/' },
      { name: 'github.com/foo/bar', group: 'go-group', ecosystem: 'go' as never },
    ];
    expect(resolveRoutingForPackage('requests', {}, { origins })).toEqual({
      scope: undefined,
      group: 'py-group',
      url: 'https://gitlab/pypi/',
      ecosystem: 'pypi',
    });
    expect(resolveRoutingForPackage('github.com/foo/bar', {}, { origins })).toMatchObject({
      scope: undefined,
      group: 'go-group',
    });
  });

  it('an unscoped name with no matching origin THROWS (no owner-group fallback)', () => {
    expect(() => resolveRoutingForPackage('lodash', MODEL)).toThrow(
      /unscoped package "lodash" has no matching PackageOrigin/,
    );
    expect(() => resolveRoutingForPackage('lodash', MODEL)).toThrow(/no bundled owner-group/);
  });

  it('an AMBIGUOUS unscoped identity (same name, differing groups) FAILS LOUD', () => {
    const origins: PackageOrigin[] = [
      { name: 'requests', group: 'group-a' },
      { name: 'requests', group: 'group-b' },
    ];
    expect(() => resolveRoutingForPackage('requests', {}, { origins })).toThrow(
      /ambiguous origin for ecosystem-neutral package "requests"/,
    );
  });

  it('deprecated resolveRegistryEntry KEEPS the scoped-only throw (contract unchanged)', () => {
    // Even with a matching scope-less origin available, the deprecated wrapper
    // still hard-throws on an unscoped name — its 0.1.x contract is frozen.
    expect(() => resolveRegistryEntry('requests', MODEL)).toThrow(/unscoped/);
  });
});

describe('deriveRoutingScopes', () => {
  it('returns the manifest scopes, sorted', () => {
    expect(deriveRoutingScopes(MODEL)).toEqual(['@ist', '@legacy', '@microwiseai']);
  });

  it('unions the caller overlay, deduped and sorted', () => {
    expect(deriveRoutingScopes(MODEL, ['@extra', '@ist'])).toEqual([
      '@extra',
      '@ist',
      '@legacy',
      '@microwiseai',
    ]);
  });

  it('is deterministic regardless of overlay order', () => {
    const a = deriveRoutingScopes(MODEL, ['@b', '@a', '@ist']);
    const b = deriveRoutingScopes(MODEL, ['@ist', '@a', '@b']);
    expect(a).toEqual(b);
  });

  it('ignores unscoped / malformed overlay tokens', () => {
    expect(deriveRoutingScopes(MODEL, ['lodash', '@', '', '@ok'])).toEqual([
      '@ist',
      '@legacy',
      '@microwiseai',
      '@ok',
    ]);
  });

  it('ignores overlay tokens with "/" or whitespace — no polluted scope (M1)', () => {
    // '@a/b' (a package name, not a scope), '@a b' (whitespace) and multi-slash
    // tokens are shapes scopeOf could never produce, so they must NOT be
    // injected as routing scopes.
    expect(deriveRoutingScopes(MODEL, ['@a/b', '@a b', '@x/y/z', '@ok'])).toEqual([
      '@ist',
      '@legacy',
      '@microwiseai',
      '@ok',
    ]);
    for (const s of deriveRoutingScopes(MODEL, ['@a/b', '@a b', '@x/y/z'])) {
      expect(s).not.toContain('/');
      expect(s).not.toMatch(/\s/);
    }
  });

  it('overlay filtering matches scopeOf exactly (single definition)', () => {
    // Every accepted overlay token round-trips through scopeOf('<token>/pkg').
    const overlay = ['@a/b', '@a b', '@ok', 'lodash', '@Cap', '@café'];
    for (const s of deriveRoutingScopes({}, overlay)) {
      expect(scopeOf(`${s}/pkg`)).toBe(s);
    }
  });

  it('injects no bundled scope on an empty model', () => {
    expect(deriveRoutingScopes({})).toEqual([]);
    expect(deriveRoutingScopes({}, [])).toEqual([]);
  });
});

describe('no bundled owner-only constants (consumer-contract self-check)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const read = (f: string) => readFileSync(join(here, f), 'utf8');

  it('resolver.ts contains no owner group id / proxy host constant', () => {
    const src = read('resolver.ts');
    // The owner-only literals (owner group id + the single owner proxy host)
    // must not appear as values anywhere in the module.
    expect(src).not.toContain('110834981');
    expect(src).not.toContain('workers.dev');
    // Guard against a re-introduced bundled map by asserting there is no
    // string/array/object *literal* naming those constants (a doc comment that
    // references the names by prose is fine; a `const DEFAULT_GROUP =` is not).
    expect(src).not.toMatch(/const\s+DEFAULT_GROUP\b/);
    expect(src).not.toMatch(/const\s+SCOPE_GROUP_MAP\b/);
  });

  it('auth.ts fixes no server / issuer constant', () => {
    const src = read('auth.ts');
    expect(src).not.toContain('110834981');
    expect(src).not.toContain('workers.dev');
  });

  it('index.ts re-exports no owner group id / proxy host constant (regression guard)', () => {
    const src = read('index.ts');
    expect(src).not.toContain('110834981');
    expect(src).not.toContain('workers.dev');
  });
});
