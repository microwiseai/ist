/**
 * SSOT constants: the lockfile version, the enumerated value arrays for each
 * union (single source consumed by type guards + validators), and the fixed
 * npmjs registry URL used by the npmjs-public invariant.
 *
 * Two-way drift protection:
 *   - `satisfies readonly Known…[]` catches an array value that is NOT a valid
 *     KNOWN union member (array -> type direction).
 *   - the `_Assert*` exhaustiveness checks below catch a KNOWN union member that
 *     is MISSING from the array (type -> array direction); without them a new
 *     known member would silently make its guard return false for a valid value.
 *
 * v0.2.0: opened unions (Installer / ResolvedFrom / DependencySource / Ecosystem)
 * are `Known | (string & {})`. Drift protection is asserted against the CLOSED
 * `Known…` half — the open `(string & {})` tail is intentionally NOT covered by
 * a finite array (that is what "extensible" means). Closed axes (AccessTier /
 * InstallTarget) keep full exhaustiveness against their own union.
 */
import type {
  KnownInstaller,
  KnownResolvedFrom,
  KnownDependencySource,
  KnownEcosystem,
  InstallTarget,
  AccessTier,
  LockfileV2,
  DistkitManifest,
} from './types.js';

/**
 * Current lockfile schema version. ★ FROZEN at 2 (C2) — the v0.2.0 model
 * opening deliberately does NOT touch the lock format. Bump only for a genuine
 * breaking lock-format change (none in v0.2.0).
 */
export const LOCKFILE_VERSION = 2 as const satisfies LockfileV2['lockfileVersion'];

/**
 * Current authored-manifest schema version (ADR 0002). Literal `1` — the FIRST
 * version of the neutral `distkit.manifest.json` authoring layer. Independent
 * of {@link LOCKFILE_VERSION}: this versions the authored manifest, not the
 * generated lock (which stays 2, C2).
 */
export const DISTKIT_MANIFEST_VERSION = 1 as const satisfies DistkitManifest['manifestVersion'];

/** Canonical npmjs registry URL (npmjs-public invariant target). */
export const NPMJS_PUBLIC_REGISTRY_URL = 'https://registry.npmjs.org/' as const;

/**
 * Canonical PyPI simple-index URL (pypi-public invariant target). The pypi
 * analogue of {@link NPMJS_PUBLIC_REGISTRY_URL}: when a package is resolved from
 * `pypi-public` its `group` is N/A (null) and its `url` is this value (0.2.2,
 * M2). See guards/helpers for the enforced invariant.
 */
export const PYPI_PUBLIC_REGISTRY_URL = 'https://pypi.org/simple/' as const;

/**
 * First-class ecosystems (drift-protected known set). `generic` (0.5.2) is the
 * ecosystem-neutral archetype for raw artifact/download routing (no native
 * package manager); it routes by origin+tier and installs via `glpkg`.
 */
export const ECOSYSTEMS = ['npm', 'pypi', 'generic'] as const satisfies readonly KnownEcosystem[];

export const INSTALLERS = [
  'npm',
  'glpkg',
  'skit',
  'pip',
] as const satisfies readonly KnownInstaller[];

/**
 * Known install-origins.
 *
 * W3 (origin ⟂ ecosystem, 0.3.0): `gitlab-registry` is the single,
 * ecosystem-ORTHOGONAL GitLab registry origin. Which ecosystem a
 * `gitlab-registry` package belongs to is carried by the SEPARATE `ecosystem`
 * axis (RegistryEntry.ecosystem / PackageOrigin.ecosystem / ResolveFromFn's
 * ecosystem param / the routing model) and by the entry's `installer` — NOT by
 * forking the origin name per ecosystem. A new gitlab-hosted ecosystem
 * (java / c# / …) therefore needs NO new origin value: `gitlab-registry` + the
 * ecosystem axis covers it (and the open `(string & {})` tail still allows an
 * adapter to register a truly new origin without a code edit).
 *
 * `gitlab-direct` and `gitlab-pypi` are @deprecated (superseded by
 * `gitlab-registry` + ecosystem) but RETAINED as known values so existing
 * lockfiles / consumers do NOT regress — `isResolvedFrom` keeps returning true
 * for them (C1/C2 no-regression). New producers should emit `gitlab-registry`.
 *
 * ★ DESIGN-NOTE (distkit-mgr REVIEW FLAG, W3 follow-up — NOT implemented here):
 * `npmjs-public` / `pypi-public` are kept as distinct per-ecosystem origins this
 * round because each is a canonical-URL-bound native PUBLIC registry with a hard
 * fixed-url invariant (see {@link PUBLIC_ORIGIN_URL}). They COULD be further
 * orthogonalized into a single `native-public` origin + `ecosystem` (mirroring
 * the gitlab-registry move), deriving the canonical URL from (origin,ecosystem).
 * Deferred intentionally to avoid touching the C1 hard public-url invariant in
 * the same additive round; flagged for distkit-mgr decision.
 */
export const RESOLVED_FROMS = [
  'npmjs-public',
  'our-proxy',
  'gitlab-direct', // @deprecated (W3) — use 'gitlab-registry' + ecosystem
  'pypi-public',
  'gitlab-pypi', // @deprecated (W3) — use 'gitlab-registry' + ecosystem
  'gitlab-registry', // W3: ecosystem-orthogonal GitLab registry origin
] as const satisfies readonly KnownResolvedFrom[];

/**
 * Consumer-side dependency-source intents (routing MECHANISM fed to a
 * ResolveFromFn; never stored on a LockEntry).
 *
 * W7 (native label neutralization, 0.3.0): `native` is the ecosystem-neutral
 * archetype meaning "the ecosystem's native public registry" (npm=npmjs,
 * pypi=PyPI, java=Maven Central, …). `npm` is @deprecated — an alias of `native`
 * retained for v0.1.0/0.2.x backward compatibility (the open union tolerates it
 * and `isDependencySource('npm')` stays true). New code should request `native`.
 */
export const DEPENDENCY_SOURCES = [
  'npm', // @deprecated (W7) — alias of 'native'
  'proxy',
  'gitlab',
  'native', // W7: ecosystem-neutral archetype for the native registry
] as const satisfies readonly KnownDependencySource[];

/**
 * @deprecated since 0.2.0 — renamed to {@link DEPENDENCY_SOURCES}. Identical
 * array, kept for backward compatibility with v0.1.0 consumers.
 */
export const NPM_DEPENDENCY_SOURCES = DEPENDENCY_SOURCES;

export const INSTALL_TARGETS = [
  'cli-global',
  'project-local',
] as const satisfies readonly InstallTarget[];

export const ACCESS_TIERS = [
  'public',
  'authenticated',
  'licensed',
  'restricted',
] as const satisfies readonly AccessTier[];

/**
 * Install-origins that serve TOKEN-FREE public/anonymous installs (C1 SSOT).
 * Enumerated here so consumers agree on which origins require no credentials —
 * the anonymous public-install path must never regress. `npmjs-public` carries
 * the additional hard url/group invariant (see guards/helpers); `pypi-public`
 * is the pypi analogue and now carries the SAME hard invariant (group=null ∧
 * pypi url), landed symmetrically in 0.2.2 (M2).
 */
export const PUBLIC_RESOLVED_FROMS = [
  'npmjs-public',
  'pypi-public',
] as const satisfies readonly KnownResolvedFrom[];

/**
 * Canonical registry URL for each TOKEN-FREE public origin (C1 SSOT, W5 / M1).
 *
 * This is the SINGLE table that drives the public-origin HARD invariant on both
 * the production side ({@link resolveGroupAndUrl}) and the guard side
 * ({@link isLockEntry}), replacing the former per-origin `if` branches. Every
 * public origin is treated EQUALLY and a new one is added by a single map entry
 * — no code fork, no per-origin special-casing.
 *
 * The `Record<(typeof PUBLIC_RESOLVED_FROMS)[number], string>` shape makes it a
 * COMPILE-TIME error to add a member to {@link PUBLIC_RESOLVED_FROMS} without
 * also pinning its canonical url here, so the C1 invariant (token-free ⇒
 * group=null ∧ canonical url) can never drift out of sync with the public-origin
 * set.
 */
export const PUBLIC_ORIGIN_URL = {
  'npmjs-public': NPMJS_PUBLIC_REGISTRY_URL,
  'pypi-public': PYPI_PUBLIC_REGISTRY_URL,
} as const satisfies Record<(typeof PUBLIC_RESOLVED_FROMS)[number], string>;

// ---------------------------------------------------------------------------
// Compile-time exhaustiveness: assert each array covers its ENTIRE KNOWN union.
// If a KNOWN union gains a member not present in the array, `extends` fails and
// the `true` assignment becomes a type error. Complements `satisfies` (other
// dir). For opened unions this is asserted against the CLOSED `Known…` half;
// the open `(string & {})` tail is not (and cannot be) covered by a finite set.
// ---------------------------------------------------------------------------
type _AssertCovers<Union, Arr extends readonly Union[]> = [Union] extends [Arr[number]]
  ? true
  : never;

const _assertEcosystems: _AssertCovers<KnownEcosystem, typeof ECOSYSTEMS> = true;
const _assertInstallers: _AssertCovers<KnownInstaller, typeof INSTALLERS> = true;
const _assertResolvedFroms: _AssertCovers<KnownResolvedFrom, typeof RESOLVED_FROMS> = true;
const _assertDependencySources: _AssertCovers<
  KnownDependencySource,
  typeof DEPENDENCY_SOURCES
> = true;
const _assertInstallTargets: _AssertCovers<InstallTarget, typeof INSTALL_TARGETS> = true;
const _assertAccessTiers: _AssertCovers<AccessTier, typeof ACCESS_TIERS> = true;

// Reference the assertions so noUnusedLocals (if enabled) stays satisfied and
// their sole purpose (type-checking) is preserved.
void _assertEcosystems;
void _assertInstallers;
void _assertResolvedFroms;
void _assertDependencySources;
void _assertInstallTargets;
void _assertAccessTiers;
