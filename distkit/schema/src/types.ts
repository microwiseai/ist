/**
 * distkit shared type SSOT — manifest/lock schema v2.
 *
 * Baseline: architecture/decisions/0001-unified-distribution-release-lock.md
 * ("공유 스키마 v2 = CONFIRMED"). This module is the single source of truth
 * imported by snapshot, skit, distkit-core, and third-party authors.
 *
 * v0.2.0 — "model opening" (ADR agreed): the ecosystem axis is opened and the
 * routing model is decentralized WITHOUT touching the lockfile format.
 *   - Core-known unions gain a `(string & {})` tail so adapters can extend them
 *     (Installer / ResolvedFrom / DependencySource / Ecosystem). Existing values
 *     are preserved (additive); the lockfile is never re-versioned.
 *   - AccessTier and InstallTarget stay CLOSED (policy / fixed axes).
 *   - The lock types (LockEntry / LockfileV2) reference NONE of the new opening
 *     types beyond widened value-spaces of existing fields — the on-disk JSON
 *     shape and `lockfileVersion: 2` are unchanged (C2).
 *
 * ★ Naming invariant (do not violate): the ambiguous name `source` is banned.
 *   - install-origin (where a package was resolved FROM) => `resolvedFrom`
 *   - declaration-provenance (who requested it)          => `requestedBy[]`
 *   The only legitimate `source`-family name is `DependencySource`, which is
 *   the *consumer's* (skit's) per-dep input axis fed INTO a ResolveFromFn — it
 *   is never stored on a LockEntry.
 */

// ---------------------------------------------------------------------------
// Extensible-union pattern.
//
// Each opened axis is expressed as `Known | (string & {})`:
//   - the `Known…` union is the closed set of first-class values this SSOT
//     ships (drift-protected by constants.ts `_AssertCovers`),
//   - the `(string & {})` tail lets ecosystem adapters introduce their own
//     values WITHOUT a breaking schema bump, while still preserving literal
//     autocomplete for the known set.
// Runtime guards (guards.ts) validate membership of the KNOWN set only — an
// unknown adapter value is "not a core-known X", which is the correct answer at
// this trust boundary.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Ecosystem axis (opened in v0.2.0).
// ---------------------------------------------------------------------------

/**
 * First-class package ecosystems shipped by this SSOT.
 *
 * `generic` (0.5.2) is the ecosystem-NEUTRAL archetype for a raw
 * artifact/download that belongs to NO native package manager (npm/pypi/…): its
 * routing is driven purely by origin (our-proxy / gitlab-registry) + accessTier,
 * and it installs via the `glpkg` installer (see ECOSYSTEM_INSTALLER seed). It
 * pins no native canonical registry url.
 */
export type KnownEcosystem = 'npm' | 'pypi' | 'generic';

/** Package ecosystem. Core-known values plus adapter-extensible tail. */
export type Ecosystem = KnownEcosystem | (string & {});

// ---------------------------------------------------------------------------
// Registry model (routing only — NOT access. access authority = license-mgr).
// ---------------------------------------------------------------------------

/**
 * A single scope's routing entry. `url` is optional at the manifest layer
 * (legacy skit `registry` entries omit it); consumers fill it during
 * convergence. This carries ROUTING only — access tier is never expressed here.
 *
 * `ecosystem` (v0.2.0, additive/optional) tags the ecosystem this scope routes
 * into; when omitted it defaults to `'npm'` (C4). Legacy `{ group, url? }`
 * entries remain valid unchanged (C3).
 */
export interface RegistryEntry {
  group: string;
  url?: string;
  /** ecosystem this scope routes into. Omitted => 'npm' (C4, additive). */
  ecosystem?: Ecosystem;
  /**
   * Authored numeric GitLab group id for this SCOPE (group=registry model — the
   * scope→group mapping is the registry unit and may carry the group's offline
   * numeric authority). Homomorphic with {@link PackageOrigin.gitlabGroupId} but
   * at the scope-map (registry-unit) granularity rather than per-package.
   * Surfaced by {@link resolvePackageOriginByIdentity} as the scope-default when
   * no per-package override supplies one.
   *
   * OPTIONAL + additive: absent ⇒ byte-identical serialization (present-key sort
   * contributes zero bytes for an absent field), so existing registries keep the
   * same digest.
   */
  gitlabGroupId?: number;
}

/**
 * scope (e.g. "@ist") -> routing entry.
 *
 * This is the SINGLE-OWNER, default-only routing map: one group per scope. It is
 * unchanged from v0.1.0 and remains fully valid (C3). Per-package origin
 * overrides (decentralization) are expressed out-of-band via `PackageOrigin[]`
 * and resolved by {@link resolvePackageOrigin}; when no override matches, this
 * scope map is the default.
 */
export type RegistryModel = Record<string, RegistryEntry>;

/**
 * Per-package origin override (decentralization, v0.2.0; ecosystem-neutral
 * identity, 0.4.0 / ADR 0003).
 *
 * ★ Identity authority key = **(group, name)** — ecosystem-neutral. `scope` is
 * an npm-only PROJECTION (the `@scope/name` prefix + `.npmrc` registry key), not
 * a core identity axis, so pypi/go/unscoped-npm packages carry no scope. Use
 * {@link packageOriginKey} to derive the canonical (group, name) dedupe/sort key.
 * When a `PackageOrigin` matches a package it takes PRIORITY over the scope-map
 * default; otherwise the scope-map default applies (see
 * {@link resolvePackageOriginByIdentity}).
 *
 * Note on ownership (C5): this SSOT ships the VOCABULARY (this type + the
 * resolver helpers). The actual manifest sidecar file/field that carries a
 * `PackageOrigin[]` and its parsing is owned & wired by the consumer (skit),
 * aligned with skit-mgr. {@link resolvePackageOriginByIdentity} (and the
 * `@deprecated` {@link resolvePackageOrigin}) are the stable contract that
 * sidecar wiring targets.
 */
export interface PackageOrigin {
  /** owning group (routing + identity). ★AUTHORITY axis (ecosystem-neutral). */
  group: string;
  /** unscoped package name, e.g. "beta". ★AUTHORITY axis (ecosystem-neutral). */
  name: string;
  /**
   * npm scope, e.g. "@ist" (matches the RegistryModel key space). ★OPTIONAL —
   * an npm-only projection (0.4.0 / ADR 0003). npm packages may carry it for the
   * scope→registry projection and `(scope, name)` back-compat matching;
   * pypi/go/unscoped-npm packages OMIT it and are identified by (group, name).
   */
  scope?: string;
  /** explicit registry url. Falls back to the scope-map url when omitted. */
  url?: string;
  /** ecosystem for this package. Omitted => scope default, else 'npm' (C4). */
  ecosystem?: Ecosystem;
  /**
   * Authored install-origin INTENT for this package (ADR 0002 §D3, additive).
   *
   * The publisher-authored routing MECHANISM (`native` | `proxy` | `gitlab`,
   * a {@link DependencySource}) fixed at manifest-authoring time — "install
   * this from where". It is resolved to a canonical {@link ResolvedFrom} later
   * by a {@link ResolveFromFn} + routing-matrix during `distkit resolve`; it is
   * NEVER stored on a LockEntry (that carries the resolved `resolvedFrom`).
   *
   * OPTIONAL + additive (ADR 0002 nit F3): existing `PackageOrigin` values that
   * predate this field remain valid unchanged — when omitted, the resolver
   * falls back to its default source intent.
   */
  resolvedFromIntent?: DependencySource;
  /**
   * Authored reference to a named proxy config (ADR0005 Phase-2 §A-1/§A-2 —
   * Hybrid form). When present, it is a KEY into the manifest-level
   * {@link DistkitManifest.proxies} map; `distkit resolve` / routing-matrix
   * resolves it into an inline transport-binding (endpoint + opaque token
   * identity ref + explicit group) at resolve time. This carries the WHICH-proxy
   * intent only — never the endpoint URL nor a credential inline (no ambient
   * global proxy). OPTIONAL + additive: absent ⇒ scope/registry routing only,
   * and existing manifests keep the same `computeManifestDigest`.
   */
  proxyRef?: string;
  /**
   * Authored numeric GitLab group id (ADR0005 Phase-2 §A / group-authority,
   * additive). The OFFLINE authority for `group-authority` (whose authority axis
   * is the numeric gitlabGroupId), captured at manifest-authoring time so the
   * numeric authority is not lost offline; when omitted it is resolved by
   * install-time enrich. Homomorphic with {@link LockEntry.gitlabGroupId} — a
   * `(group, name)` PROJECTION distinct from the routing `group` slug; it never
   * replaces or overrides `group`.
   *
   * OPTIONAL + additive: absent ⇒ byte-identical serialization (present-key sort
   * contributes zero bytes for an absent field), so existing manifests keep the
   * same `computeManifestDigest`.
   */
  gitlabGroupId?: number;
}

/**
 * A named proxy transport config (ADR0005 Phase-2 §A-1, minimal form per §E-1).
 *
 * Referenced by {@link PackageOrigin.proxyRef} and registered in the
 * manifest-level {@link DistkitManifest.proxies} map. Carries the concrete
 * transport `endpoint` and an OPAQUE `tokenIdentityRef` — WHICH credential
 * identity to present, never the token itself (routing ↔ access separation).
 * Kept minimal now; richer per-ecosystem fields can be added additively later.
 */
export interface ProxyConfig {
  /** resolved proxy endpoint url. */
  endpoint: string;
  /**
   * OPAQUE credential-identity ref — WHICH identity, never the secret. Optional
   * (a public proxy needs none). Coverage stays opaque to the client.
   */
  tokenIdentityRef?: string;
}

// ---------------------------------------------------------------------------
// Lock axes (v2: installer × resolvedFrom are orthogonal).
// ---------------------------------------------------------------------------

/** First-class installers shipped by this SSOT. */
export type KnownInstaller = 'npm' | 'glpkg' | 'skit' | 'pip';

/**
 * Which tool performs the install. Core-known plus adapter-extensible tail
 * (v0.2.0). `pip` is first-class (pypi ecosystem). Widening the value-space of
 * this field does NOT change the lock format — the JSON is still a string and
 * `lockfileVersion` stays 2 (C2).
 */
export type Installer = KnownInstaller | (string & {});

/**
 * First-class install-origins shipped by this SSOT.
 *
 * W3 (0.3.0): `gitlab-registry` is the single ecosystem-ORTHOGONAL GitLab origin
 * — the ecosystem is carried by the separate `ecosystem` axis (and the entry's
 * `installer`), not forked into the origin name. `gitlab-direct` / `gitlab-pypi`
 * are @deprecated (use `gitlab-registry` + ecosystem) but retained as known
 * values so existing lockfiles/consumers do not regress.
 */
export type KnownResolvedFrom =
  | 'npmjs-public'
  | 'our-proxy'
  | 'gitlab-direct'
  | 'pypi-public'
  | 'gitlab-pypi'
  | 'gitlab-registry';

/**
 * Where a package was resolved FROM (install-origin). Replaces ambiguous
 * `source`. Core-known plus adapter-extensible tail (v0.2.0). `pypi-public` and
 * `gitlab-pypi` are first-class (pypi ecosystem). Widening the value-space does
 * NOT change the lock format (C2).
 */
export type ResolvedFrom = KnownResolvedFrom | (string & {});

/**
 * First-class consumer-side dependency-source intents shipped by this SSOT.
 * W7 (0.3.0): `native` is the ecosystem-neutral archetype; `npm` is a
 * @deprecated alias of `native` (retained for backward compatibility).
 */
export type KnownDependencySource = 'npm' | 'proxy' | 'gitlab' | 'native';

/**
 * Consumer-side per-dependency source axis — the routing MECHANISM the consumer
 * requests, fed as INPUT to a {@link ResolveFromFn}. It is never stored on a
 * LockEntry.
 *
 * The known values are ecosystem-agnostic routing mechanisms:
 *   - `native` => the ecosystem's NATIVE public registry (npm=npmjs, pypi=PyPI,
 *                 java=Maven Central, nuget=nuget.org, …). This is the
 *                 ecosystem-NEUTRAL archetype (W7, 0.3.0) — the canonical name.
 *   - `proxy`  => our access-controlling proxy
 *   - `gitlab` => a GitLab package registry, direct
 *   - `npm`    => @deprecated (W7) alias of `native`. It predates the ecosystem
 *                 opening and privileged npm as the archetype of "native
 *                 registry" (consumers writing a pypi closure had to pass
 *                 `source:'npm'` to mean PyPI — npm-centric and confusing).
 *                 Retained (open union) so existing consumers do not regress;
 *                 read it as `native`. New code should use `native`.
 * Core-known plus an adapter-extensible tail (v0.2.0) so a new ecosystem can
 * introduce its own source intents without a breaking bump.
 */
export type DependencySource = KnownDependencySource | (string & {});

/**
 * @deprecated since 0.2.0 — renamed to {@link DependencySource} (ecosystem
 * neutral). This alias is identical and kept for backward compatibility with
 * v0.1.0 consumers; it will be removed in a future major.
 */
export type NpmDependencySource = DependencySource;

/** Intended install location. `project-local` reserved for a later install model. */
export type InstallTarget = 'cli-global' | 'project-local';

/**
 * Observed access tier at resolution time. This is an OBSERVATION only —
 * the authority for access is license-mgr (server SSOT), never this schema.
 *
 * ★ CLOSED union (v0.2.0 decision, C4): access tier is a fixed policy axis, not
 * an ecosystem axis, so it is intentionally NOT opened. Exhaustiveness stays
 * enforced (constants.ts).
 */
export type AccessTier = 'public' | 'authenticated' | 'licensed' | 'restricted';

// ---------------------------------------------------------------------------
// Lockfile v2.  ★ FORMAT FROZEN (C2): fields below are unchanged from v0.1.0.
// Only the value-spaces of `installer`/`resolvedFrom` widened (still strings).
// ---------------------------------------------------------------------------

/**
 * One resolved package in the closure (direct + transitive).
 *
 * Invariant (see helpers): when `resolvedFrom === 'npmjs-public'`,
 * `group` MUST be null (N/A) and `url` MUST be the npmjs registry.
 */
export interface LockEntry {
  name: string;
  /** exact semver, pinned at resolution time. */
  version: string;
  installer: Installer;
  /** install-origin (see ResolvedFrom). */
  resolvedFrom: ResolvedFrom;
  /** registry scope->group. null when resolvedFrom === 'npmjs-public' (N/A). */
  group: string | null;
  /** registry url. npmjs registry when resolvedFrom === 'npmjs-public'. */
  url: string;
  installTarget: InstallTarget;
  /** observation only; authority = license-mgr. */
  accessTier: AccessTier;
  /** from transitive-resolver's isDirect. */
  isDirect: boolean;
  /** declaration-provenance: parent names (multi-parent), sorted + deduped. */
  requestedBy: string[];
  /**
   * OPTIONAL numeric GitLab group id — a `(group, name)` PROJECTION for
   * warm-path re-resolution (ADR0005 Phase-2 §A / design-note §B-4). This is a
   * re-interpretation aid, DISTINCT from the routing `group` slug (a
   * human-readable group path); it never replaces or overrides `group`.
   * Mirrors the `AccessSyncRequest.groupId?: number` port precedent. Additive +
   * optional: omit ⇒ byte-identical to the v0.1.0 shape (`stableKeyReplacer`
   * sorts only PRESENT keys, so an absent field contributes zero bytes).
   * `lockfileVersion` stays 2 — this is a value-space add, NOT a format bump.
   */
  gitlabGroupId?: number;
}

/** The v2 lockfile artifact. */
export interface LockfileV2 {
  lockfileVersion: 2;
  /** target snapshot/skit + exact version, e.g. "@ist/beta@0.1.4". */
  generatedFor: string;
  /** integrity binding to the source manifest, e.g. "sha256:...". */
  manifestDigest: string;
  packages: LockEntry[];
}

// ---------------------------------------------------------------------------
// Injected resolution strategy.
// ---------------------------------------------------------------------------

/**
 * Maps a consumer-side dependency source to a canonical install-origin.
 * The implementation is INJECTED by the consumer (e.g. skit, which knows its
 * NPMJS_NATIVE_SCOPES). This schema package defines only the contract.
 *
 * v0.2.0 (additive, C4): `ecosystem` is an OPTIONAL third parameter. When
 * omitted the intended semantics are `'npm'`, so existing two-argument
 * implementations and call sites are unchanged (optional-param + fewer-param
 * assignability). Multi-ecosystem consumers pass the ecosystem explicitly.
 */
export type ResolveFromFn = (
  name: string,
  source: DependencySource,
  ecosystem?: Ecosystem,
) => ResolvedFrom;

// ---------------------------------------------------------------------------
// Authored neutral manifest (ADR 0002 — ecosystem-neutral 2-layer model).
//
// The AUTHORED, ecosystem-neutral top layer of the 2-layer model: a human
// writes distribution INTENT here (`distkit.manifest.json`); `distkit resolve`
// joins it with native/consumer dep versions to GENERATE the lock (LockfileV2).
//
// ★ PURELY ADDITIVE (ADR 0002 Migration 1, Phase 1): this container is NEW and
// reuses existing vocabulary (RegistryModel / AccessTier / PackageOrigin). It
// does NOT touch the lock format — `lockfileVersion` stays 2 (C2). It carries
// distribution INTENT only; no resolved/pinned data lives here (that is the
// lock's job — D4).
// ---------------------------------------------------------------------------

/**
 * The authored, ecosystem-neutral distkit manifest (`distkit.manifest.json`).
 *
 * distkit-owned SSOT (ADR 0002 §D1): every consumer (skit / snapshot / glpkg)
 * produces & consumes this ONE format rather than re-embedding routing per
 * consumer. Dependencies are referenced by identity (scope/name) with
 * distribution metadata attached; version specs live in the native/consumer
 * manifests and are joined at resolve time (D3) — they are intentionally absent
 * here.
 */
export interface DistkitManifest {
  /**
   * Manifest schema version. Literal `1` — the FIRST authored-manifest version
   * (ADR 0002). Independent of `lockfileVersion` (which stays 2); this versions
   * the authoring layer only.
   */
  manifestVersion: 1;
  /**
   * The identity this project PUBLISHES, e.g. "@ist/beta" (ADR 0002 sketch).
   * The subject of the publisher's `accessTier` declaration below.
   */
  target: string;
  /**
   * Default ecosystem for scopes/packages that omit their own `ecosystem`.
   * Omitted => `'npm'` (C4 — default, NOT privilege: ADR 0002 "npm은 DEFAULT일
   * 뿐 특권 아님").
   */
  ecosystemDefault?: Ecosystem;
  /** scope -> default routing (reused {@link RegistryModel}). Routing only. */
  registry: RegistryModel;
  /**
   * The publisher's AUTHORITATIVE access-tier DECLARATION of `target`
   * (ADR 0002 §D6). This is the manifest-layer DECLARATION; enforcement is
   * server-side (license-mgr / proxy) and the lock's `accessTier` is an
   * OBSERVATION — a downstream consumer re-declaring here carries no authority
   * (D6 security invariant). Reuses the CLOSED {@link AccessTier} union for
   * consistency. Optional (a target may leave its tier to be derived/registered).
   */
  accessTier?: AccessTier;
  /**
   * Per-package origin overrides (decentralized routing + authored install
   * intent). Reused {@link PackageOrigin}[] (now carrying the additive optional
   * `resolvedFromIntent`). Optional — absent means scope-map routing only.
   */
  packageOrigins?: PackageOrigin[];
  /**
   * Named proxy config registry (ADR0005 Phase-2 §A-1/§A-2). Maps an authored
   * proxy id (referenced by {@link PackageOrigin.proxyRef}) to its
   * {@link ProxyConfig} transport binding. This is the authored SSOT for
   * multi-proxy addressing (many proxies per group/tenant/token — no ambient
   * global singleton). OPTIONAL + additive: absent ⇒ no named proxies, and
   * existing manifests keep the same `computeManifestDigest`.
   */
  proxies?: Record<string, ProxyConfig>;
}
