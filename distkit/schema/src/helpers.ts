/**
 * Deterministic pure helpers — shared as SSOT so snapshot and skit produce
 * byte-identical lockfiles from identical inputs. All functions are pure and
 * return NEW values (no mutation of inputs).
 */
import { PUBLIC_ORIGIN_URL } from './constants.js';
import type {
  LockEntry,
  ResolvedFrom,
  RegistryModel,
  PackageOrigin,
  Ecosystem,
} from './types.js';

/** Total-order string compare (locale-independent, deterministic). */
function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Canonical, field-order-independent string key for a lock entry — used only as
 * a final tie-breaker to guarantee a total order. Fields are emitted in a fixed
 * sequence so two entries with identical content produce identical keys.
 */
function entryKey(e: LockEntry): string {
  return JSON.stringify([
    e.name,
    e.version,
    e.installer,
    e.resolvedFrom,
    e.group,
    e.url,
    e.installTarget,
    e.accessTier,
    e.isDirect,
    dedupeRequestedBy(e.requestedBy),
  ]);
}

/**
 * Stable, deterministic ordering for lock packages: by `name`, then `version`,
 * then a canonical full-entry tie-breaker.
 *
 * The primary key is (name, version). `version` is compared LEXICALLY — this is
 * for DETERMINISM, not semver ordering (semver sort is a resolver concern, not
 * this SSOT's). Because two entries can share (name, version) but differ in
 * other fields (e.g. requestedBy / resolvedFrom), a lexical (name, version)
 * compare alone leaves ties resolved by input order → cross-producer drift.
 * The `entryKey` fallback makes the order total, so the same set always sorts
 * identically regardless of input order. Same input -> same output; the input
 * array is not mutated.
 */
export function sortLockPackages(packages: readonly LockEntry[]): LockEntry[] {
  return [...packages].sort(
    (a, b) =>
      cmp(a.name, b.name) || cmp(a.version, b.version) || cmp(entryKey(a), entryKey(b)),
  );
}

/**
 * Sort + dedupe parent names for `requestedBy`. Preserves all information
 * (no parent dropped except exact duplicates) while enforcing determinism.
 * Returns a new array; input is not mutated.
 */
export function dedupeRequestedBy(requestedBy: readonly string[]): string[] {
  return [...new Set(requestedBy)].sort(cmp);
}

/**
 * Public-origin invariant (rule, immutable — C1). When a package is resolved
 * from a TOKEN-FREE public origin, its `group` is N/A (null) and its `url` is
 * that origin's canonical public-registry url. For any other origin the
 * caller-supplied group/url are kept unchanged.
 *
 * W5 (0.3.0 / M1): driven by the {@link PUBLIC_ORIGIN_URL} table rather than
 * per-origin `if` branches, so EVERY public origin is handled identically and a
 * new one is a single map entry (no code fork). Behaviour is unchanged —
 * `npmjs-public` / `pypi-public` still force group=null and their canonical url.
 *
 * Shared here so every producer applies the rule identically.
 */
export function resolveGroupAndUrl(
  resolvedFrom: ResolvedFrom,
  group: string | null,
  url: string,
): { group: string | null; url: string } {
  const canonicalUrl = (PUBLIC_ORIGIN_URL as Record<string, string>)[resolvedFrom];
  if (canonicalUrl !== undefined) {
    return { group: null, url: canonicalUrl };
  }
  return { group, url };
}

/**
 * Canonical, ecosystem-neutral identity key for a {@link PackageOrigin} —
 * `${group}\0${name}` (0.4.0 / ADR 0003). The authority identity of a package
 * is **(group, name)**; `scope` is an npm-only projection and is NOT part of the
 * key. The NUL (`\0`) separator can never appear in a group or package name, so
 * the key is collision-free. Every consumer dedupes/sorts origins by this key so
 * snapshot and skit agree byte-for-byte.
 */
export function packageOriginKey(o: Pick<PackageOrigin, 'group' | 'name'>): string {
  return `${o.group}\0${o.name}`;
}

/**
 * Resolve the routing origin for a package by its ecosystem-neutral identity
 * (0.4.0 / ADR 0003). This is the neutral SUCCESSOR to {@link resolvePackageOrigin}:
 * the authority identity is **(group, name)**; `scope` is an OPTIONAL npm-only
 * projection.
 *
 * The caller passes the npm `scope` (from `scopeOf(name)`, or `undefined` for an
 * ecosystem-neutral / unscoped name) plus the unscoped/neutral `name`. Matching:
 *
 *   - **npm** (`scope !== undefined`): identity is `(scope, name)`.
 *       1. a matching {@link PackageOrigin} override (`scope` + `name`) wins; its
 *          `group` overrides the scope default, `url`/`ecosystem` fall back to
 *          the scope entry when omitted.
 *       2. otherwise the SINGLE-OWNER scope-map default (`registry[scope]`) — the
 *          npm-local fallback (exactly the v0.1.0 behaviour, so npm consumers
 *          with no per-package overrides are byte-for-byte unchanged).
 *       3. neither present ⇒ `null` (unknown scope).
 *   - **non-npm** (`scope === undefined`, e.g. pypi/go/unscoped-npm): identity is
 *     `(group, name)`. Match scope-less origins by `name` alone. A pypi
 *     PyPI-name / go module-path is ecosystem-globally unique, so exactly ONE
 *     origin should match. NO scope-map fallback exists (scope-map is npm-only).
 *       - 0 matches ⇒ `null` (caller decides native-public).
 *       - 1 match   ⇒ that origin's `(group, url?, ecosystem)`.
 *       - >1 match  ⇒ **THROWS** — a genuine ambiguity (same name, differing
 *         groups); resolving it by guessing would violate C1. Fail loud.
 *
 * `ecosystem` in a non-null result is never undefined: it defaults to `'npm'`
 * (C4, a replaceable default — not a privilege) when unspecified.
 *
 * Pure; inputs are not mutated.
 *
 * @throws if `scope` is undefined and >1 scope-less origin matches `name`
 *   (ambiguous ecosystem-neutral identity).
 */
export function resolvePackageOriginByIdentity(
  scope: string | undefined,
  name: string,
  registry: RegistryModel,
  origins?: readonly PackageOrigin[],
): { group: string; url?: string; ecosystem: Ecosystem; gitlabGroupId?: number } | null {
  if (scope !== undefined) {
    // npm branch: (scope, name) identity — override > scope-map default.
    const def = registry[scope];
    const override = origins?.find((o) => o.scope === scope && o.name === name);
    if (override) {
      // authored numeric authority: prefer the per-package override, else fall
      // back to the SCOPE-map default (group=registry model — RegistryEntry may
      // now carry gitlabGroupId at the registry-unit granularity).
      return {
        group: override.group,
        url: override.url ?? def?.url,
        ecosystem: override.ecosystem ?? def?.ecosystem ?? 'npm',
        gitlabGroupId: override.gitlabGroupId ?? def?.gitlabGroupId,
      };
    }
    if (!def) return null;
    // scope-map default now surfaces its authored gitlabGroupId (registry-unit).
    return {
      group: def.group,
      url: def.url,
      ecosystem: def.ecosystem ?? 'npm',
      gitlabGroupId: def.gitlabGroupId,
    };
  }

  // non-npm branch: ecosystem-neutral (group, name). Match scope-less origins by
  // name alone; there is no npm scope-map fallback.
  const matches = (origins ?? []).filter((o) => o.scope === undefined && o.name === name);
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    const groups = matches.map((m) => m.group).join(', ');
    throw new Error(
      `resolvePackageOriginByIdentity: ambiguous origin for ecosystem-neutral ` +
        `package "${name}" — ${matches.length} scope-less PackageOrigin entries ` +
        `match by name with differing groups (${groups}). An unscoped package must ` +
        `resolve to a single (group, name) identity; disambiguate the manifest ` +
        `packageOrigins (no guessing).`,
    );
  }
  const m = matches[0];
  return { group: m.group, url: m.url, ecosystem: m.ecosystem ?? 'npm', gitlabGroupId: m.gitlabGroupId };
}

/**
 * @deprecated since 0.4.0 (ADR 0003) — use {@link resolvePackageOriginByIdentity},
 * whose authority identity is the ecosystem-neutral (group, name). This scope-first
 * entry point is retained UNCHANGED (signature, return, and null/no-throw
 * semantics) for v0.1.x/skit sidecar back-compat: it simply delegates to the
 * neutral resolver's npm branch (`scope` is always a string here), so behaviour is
 * byte-for-byte identical to the pre-0.4.0 implementation.
 */
export function resolvePackageOrigin(
  scope: string,
  name: string,
  registry: RegistryModel,
  origins?: readonly PackageOrigin[],
): { group: string; url?: string; ecosystem: Ecosystem; gitlabGroupId?: number } | null {
  return resolvePackageOriginByIdentity(scope, name, registry, origins);
}
