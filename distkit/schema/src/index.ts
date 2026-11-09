/**
 * @microwiseai/distkit-schema — shared type SSOT for distkit unified
 * distribution (manifest/lock schema v2).
 *
 * Public surface: types, union constants, type guards, deterministic helpers.
 *
 * v0.2.0 — "model opening" (additive, lock format frozen at v2):
 *   - Ecosystem axis opened (Ecosystem / KnownEcosystem), ResolveFromFn gains an
 *     optional `ecosystem` parameter.
 *   - Installer / ResolvedFrom / DependencySource opened to `Known | (string&{})`.
 *   - Decentralization vocabulary: PackageOrigin + resolvePackageOrigin.
 *   - C1 public-install SSOT: PUBLIC_RESOLVED_FROMS / isPublicOrigin.
 *   - Deprecated aliases retained for v0.1.0 backward compatibility.
 */
export type {
  // registry / decentralization
  RegistryEntry,
  RegistryModel,
  PackageOrigin,
  // proxy addressing (ADR0005 Phase-2 §A-1)
  ProxyConfig,
  // ecosystem axis
  KnownEcosystem,
  Ecosystem,
  // lock axes (opened)
  KnownInstaller,
  Installer,
  KnownResolvedFrom,
  ResolvedFrom,
  KnownDependencySource,
  DependencySource,
  /** @deprecated since 0.2.0 — use DependencySource. */
  NpmDependencySource,
  // closed axes
  InstallTarget,
  AccessTier,
  // lock artifact
  LockEntry,
  LockfileV2,
  // injected strategy
  ResolveFromFn,
  // authored neutral manifest (ADR 0002)
  DistkitManifest,
} from './types.js';

export {
  LOCKFILE_VERSION,
  NPMJS_PUBLIC_REGISTRY_URL,
  PYPI_PUBLIC_REGISTRY_URL,
  ECOSYSTEMS,
  INSTALLERS,
  RESOLVED_FROMS,
  DEPENDENCY_SOURCES,
  /** @deprecated since 0.2.0 — use DEPENDENCY_SOURCES. */
  NPM_DEPENDENCY_SOURCES,
  INSTALL_TARGETS,
  ACCESS_TIERS,
  PUBLIC_RESOLVED_FROMS,
  PUBLIC_ORIGIN_URL,
  DISTKIT_MANIFEST_VERSION,
} from './constants.js';

export {
  isInstaller,
  isResolvedFrom,
  isDependencySource,
  /** @deprecated since 0.2.0 — use isDependencySource. */
  isNpmDependencySource,
  isEcosystem,
  isInstallTarget,
  isAccessTier,
  isPublicOrigin,
  isPackageOrigin,
  isProxyConfig,
  isRegistryEntry,
  isRegistryModel,
  isLockEntry,
  isLockfileV2,
  isDistkitManifest,
} from './guards.js';

export {
  sortLockPackages,
  dedupeRequestedBy,
  resolveGroupAndUrl,
  packageOriginKey,
  resolvePackageOriginByIdentity,
  /** @deprecated since 0.4.0 — use resolvePackageOriginByIdentity. */
  resolvePackageOrigin,
} from './helpers.js';
