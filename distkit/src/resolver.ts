/**
 * Registry resolver — author-parameterized ROUTING only.
 *
 * ★ Consumer contract (ADR 0001, "Audience / Consumer contract"): the user is
 * *any* author with their own group/proxy/credentials — snapshot·skit·glpkg are
 * merely first adopters, not a privileged tier. Therefore routing (scope ->
 * {group, url}) is resolved EXCLUSIVELY from the manifest's `registry` model
 * (RegistryModel). This module introduces NO bundled owner constants:
 *   - no `DEFAULT_GROUP` / `SCOPE_GROUP_MAP` (owner group) — hardcoding #1
 *   - no single proxy URL constant — hardcoding #2
 * An unresolved package throws explicitly; there is NO owner-group fallback.
 *
 * ★ Ecosystem-neutral identity (0.4.0 / ADR 0003): the authority identity of a
 * package is the ecosystem-neutral (group, name); `scope` is an npm-only
 * projection (the `.npmrc`/`@scope/name` axis). `resolveRoutingForPackage` no
 * longer hard-throws on an UNSCOPED name — pypi/go/unscoped-npm names route via
 * their (group, name) origin (delegated to the schema SSOT
 * {@link resolvePackageOriginByIdentity}); the npm `scope-map` is retained as the
 * npm-local fallback. The deprecated {@link resolveRegistryEntry} keeps its
 * scoped-only contract (still throws on an unscoped name).
 *
 * ★ routing ↔ access separation (ADR 0001, "routing ↔ access 분리 원칙"): this
 * resolver returns ONLY {group, url}. It never expresses or infers an access
 * tier — access authority is the server SSOT (license-mgr), never a client-side
 * routing table. See {@link ./auth} for the auth-agnostic credential seam.
 *
 * ★ These functions are pure (no I/O, no ambient state), so they are the
 * canonical SSOT algorithm that skit's `deriveProxyRoutingScopes` adapts in P5.
 */
import { resolvePackageOriginByIdentity } from '@microwiseai/distkit-schema';
import type {
  RegistryModel,
  PackageOrigin,
  Ecosystem,
} from '@microwiseai/distkit-schema';

/** Options for {@link resolveRegistryEntry}. */
export interface ResolveRegistryOptions {
  /**
   * When true, a matched entry whose `url` is undefined (RegistryEntry.url is
   * optional at the manifest layer — legacy skit `registry` entries omit it) is
   * a hard error instead of a `{ url: undefined }` return. Callers that must
   * route to a concrete registry (e.g. the proxy/gitlab-direct paths) set this;
   * callers that fill the url during convergence leave it false and decide.
   */
  requireUrl?: boolean;
}

/**
 * A scope's resolved routing. ROUTING ONLY — intentionally no access tier.
 * `url` is `undefined` when the manifest entry omits it and `requireUrl` was not
 * set: the caller then decides (fill during convergence, or treat as N/A).
 */
export interface ResolvedRegistryRouting {
  /** the scope this routing was resolved for, e.g. "@ist". */
  scope: string;
  /** registry scope -> group, taken verbatim from the manifest entry. */
  group: string;
  /** registry url, or `undefined` when the manifest entry omits it. */
  url: string | undefined;
}

/** Options for {@link resolveRoutingForPackage}. */
export interface ResolveRoutingOptions {
  /**
   * When true, a resolved routing whose `url` is undefined (RegistryEntry.url is
   * optional at the manifest layer; a per-package origin may also omit it) is a
   * hard error instead of a `{ url: undefined }` return. See
   * {@link ResolveRegistryOptions.requireUrl}.
   */
  requireUrl?: boolean;
  /**
   * Per-package origin overrides (decentralization, v0.2.0; ecosystem-neutral
   * identity, 0.4.0). When an origin matches it takes PRIORITY over the npm
   * scope-map default: for an npm name by `(scope, name)`, for an
   * ecosystem-neutral/unscoped name by the neutral `(group, name)` identity.
   * Omitted => scope-map only (exactly the pre-decentralization behaviour).
   * Consumed via the schema SSOT {@link resolvePackageOriginByIdentity}.
   */
  origins?: readonly PackageOrigin[];
}

/**
 * A package's resolved routing (model level). ROUTING + ecosystem ONLY —
 * intentionally no access tier and no `resolvedFrom` (the install-origin is
 * derived by the consumer's injected ResolveFromFn, never by this router).
 */
export interface PackageRouting {
  /**
   * the npm scope this routing was resolved for, e.g. "@ist". OPTIONAL (0.4.0):
   * `undefined` for an ecosystem-neutral / unscoped name (pypi/go/unscoped-npm),
   * which has no npm scope — its identity is (group, name).
   */
  scope?: string;
  /** owning group — from the per-package origin override or the scope default. */
  group: string;
  /** registry url, or `undefined` when neither origin nor scope entry supplies one. */
  url: string | undefined;
  /**
   * the ecosystem this package routes into. Defaults to `'npm'` when neither the
   * per-package origin nor the scope entry specifies one (C4 additive).
   */
  ecosystem: Ecosystem;
  /**
   * authored numeric GitLab group id (ADR0005 §A / group-authority) — the
   * OFFLINE numeric authority surfaced from a matching per-package origin.
   * A `(group, name)` PROJECTION DISTINCT from the routing `group` slug; it
   * never overrides `group`. Additive + optional: absent ⇒ no §A projection.
   */
  gitlabGroupId?: number;
}

/**
 * A well-formed registry scope: "@" followed by ≥1 char, no "/" and no
 * whitespace. This is the SINGLE definition of "scope shape" — both
 * {@link scopeOf} (extraction) and {@link deriveRoutingScopes} (overlay
 * filtering) validate against it, so no token that `scopeOf` could never
 * produce can be injected as a routing scope.
 *
 * ★ Comparison is VERBATIM: scopes are matched byte-for-byte against manifest
 * keys — no npm-style lowercasing and no Unicode NFC normalization is applied
 * (strict-fail). An author must spell a scope EXACTLY as its manifest
 * `registry` key (the same contract P5's adapter relies on).
 */
const SCOPE_RE = /^@[^/\s]+$/;

/** True iff `token` is a well-formed registry scope (see {@link SCOPE_RE}). */
function isRoutingScope(token: string): boolean {
  return typeof token === 'string' && SCOPE_RE.test(token);
}

/**
 * Extract the scope of a package name (VERBATIM — no case/Unicode
 * normalization; see {@link SCOPE_RE}).
 *   - "@scope/x"     -> "@scope"
 *   - "@scope/a/b"   -> "@scope"   (deeper path still routes by its scope)
 *   - "x" (unscoped) -> null
 *   - "@scope" (no path)     -> null (not an installable package name)
 *   - "@scope/" (empty name) -> null (no package after the slash)
 *   - "@a b/x" / malformed scope -> null (fails the scope shape)
 */
export function scopeOf(pkgName: string): string | null {
  if (typeof pkgName !== 'string' || pkgName.charCodeAt(0) !== 0x40 /* '@' */) {
    return null;
  }
  const slash = pkgName.indexOf('/');
  if (slash < 0) {
    return null; // "@scope" with no path — not an installable package name.
  }
  // A non-empty package name must follow the slash ("@scope/" is not scoped).
  if (slash >= pkgName.length - 1) {
    return null;
  }
  const scope = pkgName.slice(0, slash);
  // The scope portion itself must be well-formed (rejects "@a b", "@", …).
  return isRoutingScope(scope) ? scope : null;
}

/**
 * Resolve the {group, url, ecosystem} routing for a package name (model level).
 * This is the *only* place routing is decided — there is no bundled fallback
 * group and no proxy-url constant.
 *
 * Resolution precedence (decentralization, v0.2.0; ecosystem-neutral identity,
 * 0.4.0 / ADR 0003): a per-package origin (`opts.origins`) takes PRIORITY over
 * the npm scope-map default. Delegated to the schema SSOT
 * {@link resolvePackageOriginByIdentity} so producers agree:
 *   - **npm name** (`scopeOf(name) !== null`): matched by `(scope, name)`; the
 *     scope-map default (`registryModel[scope]`) is the npm-local fallback.
 *   - **ecosystem-neutral / unscoped name** (`scopeOf(name) === null`, e.g.
 *     pypi/go/unscoped-npm): matched by the neutral `(group, name)` identity
 *     (scope-less origin by name). There is NO npm scope-map fallback; an
 *     AMBIGUOUS identity (same name, differing groups) fails loud.
 * When nothing resolves this THROWS (no owner-group fallback).
 *
 * The scope is looked up VERBATIM against `registryModel` keys — no npm-style
 * lowercasing and no Unicode NFC normalization (strict-fail). The author must
 * spell the scope exactly as the manifest `registry` key (the P5 adapter
 * contract). Both `group` and (when required) `url` must be non-empty.
 *
 * `ecosystem` is surfaced (default `'npm'`, C4) so the caller can pick the right
 * installer / ResolveFromFn. ROUTING ONLY — never an access tier, never a
 * `resolvedFrom` (install-origin is derived by the consumer's ResolveFromFn).
 *
 * ★ W9 / C4 note: the `?? 'npm'` ecosystem default is an INTENTIONAL, replaceable
 * DEFAULT — never a privilege (owner principle "npm은 DEFAULT일 뿐 특권 아님").
 * Any entry may set `ecosystem` explicitly (npm/pypi/java/…) to route as a
 * first-class equal; the default only spares npm callers a redundant field. The
 * defaulted value flows into the OPEN `Ecosystem` union with no special-casing
 * downstream (audit L1 — accepted, documented not-a-privilege).
 *
 * @throws if neither a routed identity (npm scope entry / per-package origin, or
 *   an ecosystem-neutral (group, name) origin) resolves the package (no
 *   owner-group fallback — the author must declare it).
 * @throws if an unscoped name matches >1 scope-less origin (ambiguous identity).
 * @throws if the resolved `group` is missing/empty.
 * @throws if the resolved routing omits `url` and `opts.requireUrl` is set.
 */
export function resolveRoutingForPackage(
  name: string,
  registryModel: RegistryModel,
  opts: ResolveRoutingOptions = {},
): PackageRouting {
  const scope = scopeOf(name);
  // Identity name for origin matching: the unscoped part for an npm name, the
  // full name for an ecosystem-neutral / unscoped name (pypi/go/unscoped-npm).
  // scopeOf guarantees a non-empty package part after "<scope>/".
  const identityName = scope === null ? name : name.slice(scope.length + 1);

  // Delegate origin-vs-default precedence to the schema SSOT. When present,
  // `scope` is always "@…"-shaped, so a plain `registryModel[scope]` lookup
  // inside the helper can never collide with an Object.prototype key (no
  // prototype-pollution reach). An ambiguous ecosystem-neutral identity throws
  // (fail-loud) from the helper and propagates here.
  const routing = resolvePackageOriginByIdentity(
    scope ?? undefined,
    identityName,
    registryModel,
    opts.origins,
  );
  if (routing === null) {
    if (scope === null) {
      throw new Error(
        `resolveRoutingForPackage: unscoped package "${name}" has no matching ` +
          `PackageOrigin — declare a (group, name) PackageOrigin for "${name}" ` +
          `or route it as a native-public dependency; no bundled owner-group ` +
          `fallback.`,
      );
    }
    throw new Error(
      `resolveRoutingForPackage: no registry entry for scope "${scope}" and no ` +
        `per-package origin for "${name}" — declare registry["${scope}"] in the ` +
        `manifest or supply a PackageOrigin; no bundled owner-group fallback.`,
    );
  }

  // `group` is a required, non-empty routing target. An untrusted manifest with
  // a missing/empty group must fail loud here — never flow an empty group
  // downstream where it could be mistaken for an owner default (symmetric with
  // the `url`/requireUrl check).
  // Routing source for error messages: the npm scope entry when scoped, else the
  // package's (group, name) origin.
  const routeHint = scope === null ? `the package's origin` : `registry["${scope}"]`;

  if (typeof routing.group !== 'string' || routing.group === '') {
    throw new Error(
      `resolveRoutingForPackage: routing for "${name}" has a missing or empty ` +
        `"group" — set a non-empty group (${routeHint}.group or the package's ` +
        `origin); no bundled owner-group fallback.`,
    );
  }

  if (routing.url === undefined && opts.requireUrl) {
    throw new Error(
      `resolveRoutingForPackage: routing for "${name}" has no "url" but ` +
        `requireUrl was set — add a url (${routeHint}.url or the package's ` +
        `origin); no bundled proxy-url fallback.`,
    );
  }

  return {
    scope: scope ?? undefined,
    group: routing.group,
    url: routing.url,
    ecosystem: routing.ecosystem,
    // ADR0005 §A: propagate the authored numeric group id (offline authority).
    gitlabGroupId: routing.gitlabGroupId,
  };
}

/**
 * @deprecated since core Round2 (schema v0.2.0) — use
 * {@link resolveRoutingForPackage}. Thin backward-compatible wrapper that
 * returns routing WITHOUT the `ecosystem` field and ignores per-package origins
 * (the pre-decentralization scope-map-only behaviour), preserving the exact
 * v0.1.x {@link ResolvedRegistryRouting} shape and throw semantics.
 *
 * ★ 0.4.0 note: this SCOPED-ONLY contract is deliberately UNCHANGED — it still
 * hard-throws on an unscoped name (unlike {@link resolveRoutingForPackage}, whose
 * unscoped-throw was removed for ecosystem-neutral routing). The guard is applied
 * here so the deprecated shape/throw semantics remain byte-for-byte stable.
 */
export function resolveRegistryEntry(
  name: string,
  registryModel: RegistryModel,
  opts: ResolveRegistryOptions = {},
): ResolvedRegistryRouting {
  const scope = scopeOf(name);
  if (scope === null) {
    throw new Error(
      `resolveRegistryEntry: "${name}" is unscoped — only scoped packages have ` +
        `a registry scope to route (expected "@scope/name").`,
    );
  }
  const { group, url } = resolveRoutingForPackage(name, registryModel, {
    requireUrl: opts.requireUrl,
  });
  return { scope, group, url };
}

/**
 * Derive the deterministic set of scopes that participate in routing:
 * the union of the manifest's declared registry scopes and any caller overlay
 * (`extraScopes`). Output is deduped and sorted (stable UTF-16 order) so the
 * same inputs always yield a byte-identical list — the property skit's
 * `deriveProxyRoutingScopes` relies on when adopting this as its SSOT.
 *
 * Overlay tokens are filtered through the SAME scope definition as
 * {@link scopeOf} ({@link SCOPE_RE}): anything containing "/" or whitespace, or
 * otherwise not "@…"-shaped (e.g. "@a/b", "@a b", "lodash"), is IGNORED — a
 * shape `scopeOf` could never produce can never be injected as a routing scope.
 * Comparison is VERBATIM (no case/Unicode normalization). No bundled scope is
 * ever injected.
 *
 * Decentralization (v0.2.0, additive): `origins` contributes each per-package
 * origin's `scope` to the union (same shape-filter). This keeps the routing
 * scope set = registry scopes ∪ overlay ∪ per-package origins — the union skit's
 * `deriveProxyRoutingScopes` relies on to protect un-migrated kits (C1). Omitted
 * `origins` leaves the pre-decentralization behaviour byte-identical (C3).
 */
export function deriveRoutingScopes(
  registryModel: RegistryModel,
  extraScopes: readonly string[] = [],
  origins: readonly PackageOrigin[] = [],
): string[] {
  const scopes = new Set<string>();
  for (const scope of Object.keys(registryModel)) {
    scopes.add(scope);
  }
  for (const scope of extraScopes) {
    // Overlay must satisfy the exact scope shape; malformed tokens are ignored.
    if (isRoutingScope(scope)) {
      scopes.add(scope);
    }
  }
  for (const origin of origins) {
    // Per-package origin scopes pass the SAME shape-filter (no injection of a
    // shape scopeOf could never produce). `scope` is an OPTIONAL npm-only
    // projection (0.4.0): a scope-less (ecosystem-neutral) origin contributes no
    // npm routing scope — the .npmrc projection is npm-local by construction.
    if (origin.scope !== undefined && isRoutingScope(origin.scope)) {
      scopes.add(origin.scope);
    }
  }
  return Array.from(scopes).sort();
}
