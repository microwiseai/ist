/**
 * Runtime type guards. Each union guard is backed by its constants array so the
 * check can never drift from the type definition. Object guards validate the
 * shape enough to safely consume an untrusted lockfile (e.g. after JSON.parse).
 *
 * v0.2.0 note on opened unions: `isInstaller` / `isResolvedFrom` /
 * `isDependencySource` / `isEcosystem` validate membership of the KNOWN set.
 * An adapter-introduced (open-tail) value is "not a core-known X" — the correct
 * answer at this trust boundary. Lock validation therefore accepts only known
 * installers/origins, which is intentional (the lock records first-class values).
 */
import {
  INSTALLERS,
  RESOLVED_FROMS,
  DEPENDENCY_SOURCES,
  ECOSYSTEMS,
  INSTALL_TARGETS,
  ACCESS_TIERS,
  PUBLIC_RESOLVED_FROMS,
  PUBLIC_ORIGIN_URL,
  LOCKFILE_VERSION,
  DISTKIT_MANIFEST_VERSION,
} from './constants.js';
import type {
  Installer,
  ResolvedFrom,
  DependencySource,
  Ecosystem,
  InstallTarget,
  AccessTier,
  RegistryEntry,
  RegistryModel,
  PackageOrigin,
  ProxyConfig,
  LockEntry,
  LockfileV2,
  DistkitManifest,
} from './types.js';

const includes = <T extends string>(arr: readonly T[], v: unknown): v is T =>
  typeof v === 'string' && (arr as readonly string[]).includes(v);

/** True iff `v` is a core-known Installer (adapter-extended values -> false). */
export const isInstaller = (v: unknown): v is Installer => includes(INSTALLERS, v);

/** True iff `v` is a core-known ResolvedFrom (adapter-extended values -> false). */
export const isResolvedFrom = (v: unknown): v is ResolvedFrom => includes(RESOLVED_FROMS, v);

/** True iff `v` is a core-known DependencySource (adapter-extended values -> false). */
export const isDependencySource = (v: unknown): v is DependencySource =>
  includes(DEPENDENCY_SOURCES, v);

/**
 * @deprecated since 0.2.0 — renamed to {@link isDependencySource}. Identical
 * behaviour, kept for backward compatibility with v0.1.0 consumers.
 */
export const isNpmDependencySource = isDependencySource;

/** True iff `v` is a core-known Ecosystem (adapter-extended values -> false). */
export const isEcosystem = (v: unknown): v is Ecosystem => includes(ECOSYSTEMS, v);

export const isInstallTarget = (v: unknown): v is InstallTarget => includes(INSTALL_TARGETS, v);

export const isAccessTier = (v: unknown): v is AccessTier => includes(ACCESS_TIERS, v);

/**
 * True iff `resolvedFrom` is a TOKEN-FREE public/anonymous install origin (C1).
 * Accepts a plain string so it can gate untrusted lock/resolver input directly.
 */
export const isPublicOrigin = (resolvedFrom: string): boolean =>
  (PUBLIC_RESOLVED_FROMS as readonly string[]).includes(resolvedFrom);

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

/**
 * Structural guard for a per-package origin override (decentralization;
 * ecosystem-neutral identity, 0.4.0 / ADR 0003).
 * Validates the AUTHORITY identity (group, name) and the OPTIONAL npm-only
 * `scope` + `url` / `ecosystem` fields. `ecosystem` when present must be a
 * string (open union) — membership of the known set is not required here.
 *
 * ★ 0.4.0 additive relaxation: `scope` is now OPTIONAL (npm-only projection), so
 * a scope-less `{ group, name }` origin (pypi/go/unscoped-npm) is VALID. `group`
 * and `name` remain REQUIRED. This only WIDENS the accepted set — every origin
 * valid pre-0.4.0 stays valid (back-compat).
 */
export function isPackageOrigin(v: unknown): v is PackageOrigin {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.name !== 'string') return false;
  if (typeof o.group !== 'string') return false;
  // scope is an OPTIONAL npm-only projection: absent is valid; when present it
  // must be a string.
  if (!(o.scope === undefined || typeof o.scope === 'string')) return false;
  if (!(o.url === undefined || typeof o.url === 'string')) return false;
  if (!(o.ecosystem === undefined || typeof o.ecosystem === 'string')) return false;
  // ADR 0002 additive: authored install-origin intent. Optional; when present a
  // string (open DependencySource union — known-membership not required here,
  // mirroring the `ecosystem` open-union treatment above). Omitting it keeps
  // pre-0002 PackageOrigin values valid (back-compat).
  if (!(o.resolvedFromIntent === undefined || typeof o.resolvedFromIntent === 'string'))
    return false;
  // ADR0005 Phase-2 §A-1/§A-2 additive: authored proxy-config reference. Optional
  // (a key into manifest.proxies); when present a string. Omitting it keeps every
  // pre-ADR0005 PackageOrigin value valid (back-compat).
  if (!(o.proxyRef === undefined || typeof o.proxyRef === 'string')) return false;
  // ADR0005 Phase-2 §A / group-authority additive tolerance: optional numeric
  // GitLab group id — the offline authority projection (homomorphic with
  // LockEntry.gitlabGroupId). Absent (every pre-existing origin) OR a number is
  // valid; anything else rejects. Only tightens the type of a KNOWN-if-present
  // field without rejecting any pre-existing PackageOrigin (back-compat).
  if (!(o.gitlabGroupId === undefined || typeof o.gitlabGroupId === 'number')) return false;
  return true;
}

/**
 * Structural guard for a named {@link ProxyConfig} transport binding (ADR0005
 * Phase-2 §A-1). Requires a string `endpoint`; the `tokenIdentityRef` is an
 * OPTIONAL opaque string (a public proxy carries none).
 */
export function isProxyConfig(v: unknown): v is ProxyConfig {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as Record<string, unknown>;
  if (typeof p.endpoint !== 'string') return false;
  if (!(p.tokenIdentityRef === undefined || typeof p.tokenIdentityRef === 'string')) return false;
  return true;
}

/**
 * Structural guard for a single {@link RegistryEntry} (scope routing).
 * Validates the required `group` and the optional `url` / `ecosystem`. As with
 * {@link isPackageOrigin}, `ecosystem` is checked as a string only (open union).
 */
export function isRegistryEntry(v: unknown): v is RegistryEntry {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Record<string, unknown>;
  if (typeof e.group !== 'string') return false;
  if (!(e.url === undefined || typeof e.url === 'string')) return false;
  if (!(e.ecosystem === undefined || typeof e.ecosystem === 'string')) return false;
  if (!(e.gitlabGroupId === undefined || typeof e.gitlabGroupId === 'number')) return false;
  return true;
}

/**
 * Structural guard for a {@link RegistryModel} (scope -> {@link RegistryEntry}).
 * An empty map is valid (no scopes routed). Arrays are rejected (a model is a
 * plain object keyed by scope).
 */
export function isRegistryModel(v: unknown): v is RegistryModel {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  return Object.values(v as Record<string, unknown>).every(isRegistryEntry);
}

/**
 * Structural guard for the authored {@link DistkitManifest} (ADR 0002).
 *
 * Validates the required `manifestVersion` literal (1) + `target` string +
 * `registry` shape, and each optional field when present (`ecosystemDefault`
 * string, `accessTier` a known CLOSED tier, `packageOrigins` an array of valid
 * origins). All optional fields are omittable. Reuses {@link isAccessTier} /
 * {@link isPackageOrigin} / {@link isRegistryModel} so this guard can never
 * drift from those definitions.
 */
export function isDistkitManifest(v: unknown): v is DistkitManifest {
  if (typeof v !== 'object' || v === null) return false;
  const m = v as Record<string, unknown>;
  if (m.manifestVersion !== DISTKIT_MANIFEST_VERSION) return false;
  if (typeof m.target !== 'string') return false;
  if (!isRegistryModel(m.registry)) return false;
  if (!(m.ecosystemDefault === undefined || typeof m.ecosystemDefault === 'string')) return false;
  if (!(m.accessTier === undefined || isAccessTier(m.accessTier))) return false;
  if (
    !(
      m.packageOrigins === undefined ||
      (Array.isArray(m.packageOrigins) && m.packageOrigins.every(isPackageOrigin))
    )
  )
    return false;
  // ADR0005 Phase-2 §A-1/§A-2 additive: named proxy-config registry. Optional;
  // when present a plain object (NOT an array) whose every value is a valid
  // ProxyConfig. Omitting it keeps every pre-ADR0005 manifest valid (back-compat)
  // and its computeManifestDigest unchanged.
  if (
    !(
      m.proxies === undefined ||
      (typeof m.proxies === 'object' &&
        m.proxies !== null &&
        !Array.isArray(m.proxies) &&
        Object.values(m.proxies as Record<string, unknown>).every(isProxyConfig))
    )
  )
    return false;
  return true;
}

/**
 * Structural guard for a single lock entry.
 *
 * Scope of validation (intentionally bounded — see LOW-1): this checks
 *   (a) field presence + primitive/union types, and
 *   (b) the npmjs-public invariant (group === null AND url === npmjs registry).
 * It does NOT validate: url *format* for non-npmjs origins, exact-semver of
 * `version` (release-gate concern), or that a non-npmjs `group` is non-null.
 * Those are enforced elsewhere (release gate / resolver), not at this boundary.
 */
export function isLockEntry(v: unknown): v is LockEntry {
  if (typeof v !== 'object' || v === null) return false;
  const e = v as Record<string, unknown>;
  if (typeof e.name !== 'string') return false;
  if (typeof e.version !== 'string') return false;
  if (!isInstaller(e.installer)) return false;
  if (!isResolvedFrom(e.resolvedFrom)) return false;
  if (!(e.group === null || typeof e.group === 'string')) return false;
  if (typeof e.url !== 'string') return false;
  if (!isInstallTarget(e.installTarget)) return false;
  if (!isAccessTier(e.accessTier)) return false;
  if (typeof e.isDirect !== 'boolean') return false;
  if (!isStringArray(e.requestedBy)) return false;
  // ADR0005 Phase-2 §A/§B-4 additive tolerance: optional numeric GitLab group id
  // projection. Absent (every existing lock) OR a number is valid; unknown keys
  // were already ignored, so this only tightens the type of a KNOWN-if-present
  // field without rejecting any pre-existing entry.
  if (!(e.gitlabGroupId === undefined || typeof e.gitlabGroupId === 'number')) return false;
  // Public-origin invariant (full, C1 — W5 table-driven). A TOKEN-FREE public
  // origin has group N/A (null) AND its canonical fixed registry url. Enforcing
  // only half would let a mis-pinned public entry point at a proxy / private url
  // -> 401 at install (trust-boundary hole). Every public origin is enforced
  // identically via PUBLIC_ORIGIN_URL; a new one needs only a map entry, not a
  // new branch here. (Behaviour unchanged for npmjs-public / pypi-public.)
  const canonicalUrl = (PUBLIC_ORIGIN_URL as Record<string, string>)[e.resolvedFrom as string];
  if (canonicalUrl !== undefined) {
    if (e.group !== null) return false;
    if (e.url !== canonicalUrl) return false;
  }
  return true;
}

/** Structural guard for a whole v2 lockfile. */
export function isLockfileV2(v: unknown): v is LockfileV2 {
  if (typeof v !== 'object' || v === null) return false;
  const l = v as Record<string, unknown>;
  if (l.lockfileVersion !== LOCKFILE_VERSION) return false;
  if (typeof l.generatedFor !== 'string') return false;
  if (typeof l.manifestDigest !== 'string') return false;
  if (!Array.isArray(l.packages)) return false;
  return l.packages.every(isLockEntry);
}
