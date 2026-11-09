/**
 * @microwiseai/distkit — core (P2: lock v2 reader/writer).
 *
 * Public surface. Shared *types* are re-exported from the SSOT
 * `@microwiseai/distkit-schema`; core adds the deterministic writer, the frozen
 * reader, canonical serialization, and the manifest digest.
 */

// Input contract (core-owned) + option shapes.
export type {
  ResolvedPackageInput,
  WriteLockOptions,
  ManifestInput,
} from './types.js';

// Writer.
export { writeLock } from './writer.js';

// Serialization + digest.
export {
  serializeLock,
  serializeLockfile,
  canonicalStringify,
  computeManifestDigest,
} from './serialize.js';

// Reader (frozen consumption).
export { parseLock, verifyAgainstManifest, readLock } from './reader.js';
export type { FrozenLockfileV2 } from './reader.js';

// Authored-manifest I/O + discovery (ADR 0002 — the authored tier). File model
// mirrors the lock I/O (canonical serialize, fail-loud parse/validate). A
// manifest here is digest-compatible with the lock reader via
// computeManifestDigest / verifyAgainstManifest (manifestDigest binding).
export {
  MANIFEST_FILENAME,
  serializeManifest,
  parseManifest,
  readManifest,
  writeManifest,
  findManifestPath,
  discoverManifest,
} from './manifest.js';
export type { DiscoverOptions } from './manifest.js';

// Re-export the authored-manifest container type from the schema SSOT so
// consumers need only depend on core.
export type { DistkitManifest } from '@microwiseai/distkit-schema';
export { isDistkitManifest } from '@microwiseai/distkit-schema';

// Registry resolver (author-parameterized ROUTING only — no bundled owner
// group / proxy constants; access authority stays server SSOT = license-mgr).
// `resolveRoutingForPackage` is the model-level per-package router (v0.2.0:
// ecosystem-aware + per-package origin); `resolveRegistryEntry` is its
// deprecated backward-compatible wrapper. `deriveRoutingScopes` is the model
// scope-set SSOT that skit's `deriveProxyRoutingScopes` (.npmrc layer) adapts.
export {
  scopeOf,
  resolveRoutingForPackage,
  resolveRegistryEntry,
  deriveRoutingScopes,
} from './resolver.js';
export type {
  PackageRouting,
  ResolveRoutingOptions,
  ResolveRegistryOptions,
  ResolvedRegistryRouting,
} from './resolver.js';

// Version-scheme port (W1) — pluggable version semantics; npm/semver is the
// DEFAULT (semverScheme), not a privilege. Inject another scheme (e.g. pep440)
// for a non-semver ecosystem. Real semver logic stays in semver.ts.
export { semverScheme } from './version-scheme.js';
export type { VersionSchemePort, SpecKind } from './version-scheme.js';

// Closure resolver CONTRACT (W4 / H3) — ecosystem-neutral transitive-closure
// interfaces (per-ecosystem adapter + generic walker signature). `resolveClosure`
// stays a fail-loud placeholder for the REAL (network-adapter) default path.
export { resolveClosure, createClosureResolver, ClosureResolverNotImplementedError } from './closure.js';
export type {
  DeclaredDep,
  ClosureRoot,
  EcosystemAdapter,
  EcosystemAdapterRegistry,
  ClosureWalkOptions,
  ClosureWalker,
} from './closure.js';

// Generic transitive-closure WALKER (W10-1b) — the distkit-owned algorithm
// (cycle-safe, dedup/requestedBy-merge, deterministic) driving INJECTED adapters.
// Usable with any adapter (stubs in tests); real network adapters are Phase-2.
export { walkClosure, AdapterMissingError } from './walk.js';
export type { WalkNode, NodeIntent, NodeIntentFn, WalkOptions } from './walk.js';

// Resolve pipeline (N3, ADR 0002 "distkit resolve") — join authored manifest
// INTENT with the walked closure into a deterministic, manifestDigest-bound
// LockfileV2 via the existing writeLock.
export {
  resolveManifestToLock,
  resolveManifestFileToLock,
  defaultResolvedFrom,
} from './resolve.js';
export type { ResolveManifestOptions } from './resolve.js';

// Installed-closure resolve (ADR0005 P2 / D-2.2) — read an already-resolved npm
// `package-lock.json` (packages{}) DIRECTLY into a canonical LockfileV2 (no
// re-walk / no redundant network). Pure/sync unless a GitLabEnrichFn is injected.
export { resolveInstalledClosure } from './resolve-installed.js';
export type {
  PackageLockJson,
  PackageLockNode,
  ResolveInstalledOptions,
} from './resolve-installed.js';

// Legacy lock migration (ADR0005 P2 / D-2.3) — pure codemod from a `@mwd/lock` v1
// ResolvedLock / distkit-legacy lock into a canonical LockfileV2 (sheds
// clone-lineage fields; reuses writeLock/serializeLock). No network.
export { migrateLock } from './migrate.js';
export type { LegacyLockInput, MigrateLockOptions } from './migrate.js';

// Routing matrix — AI-parseable SSOT: resolvedFrom × accessTier × ecosystem →
// { tokenRequirement, urlSource, installer }. `resolveInstallDirective` is the
// single place credential/url policy is decided (see ROUTING-MATRIX.md).
export { ROUTING_MATRIX, resolveInstallDirective, RoutingMatrixError } from './routing-matrix.js';
// group=registry — build a GitLab GROUP-level package registry url from a gitlabGroupId.
export { buildGroupRegistryUrl } from './group-registry-url.js';
export type {
  RoutingRow,
  InstallDirective,
  // ADR0005 P2 / §A-3 — additive proxy transport binding (present only for our-proxy).
  TransportBinding,
  TokenRequirement,
  UrlSource,
  AccessTierScope,
} from './routing-matrix.js';

// Pluggable auth contract (interface only; resolver stays auth-agnostic).
export type { AuthProvider, AuthTarget } from './auth.js';

// ---------------------------------------------------------------------------
// P4 — release engine (pure logic + injection ports; real I/O = P4b adapters).
// ---------------------------------------------------------------------------

// Structured, fail-loud errors (branch on `.code`).
export {
  ReleaseError,
  SemverError,
  PublishGateError,
  ImmutablePublishError,
  AccessSyncCoordinationError,
} from './errors.js';
export type { ReleaseErrorCode } from './errors.js';

// Semver primitives + forward-only bump.
export {
  parseSemver,
  isExactVersion,
  classifySpec,
  compareSemver,
  satisfiesRange,
  bumpVersion,
} from './semver.js';
export type { Semver, BumpAction } from './semver.js';

// Version-bump planner (pure) + plan application via GitPort.
export {
  planVersionBump,
  applyReleasePlan,
  applyManifestVersion,
} from './version.js';
export type {
  ManifestVersionUpdate,
  VersionBumpPlan,
  PlanVersionBumpOptions,
} from './version.js';

// Publish gates: exact-version + anonymous preflight closure.
export { assertExactVersions, preflightClosure } from './preflight.js';
export type { VersionSpec, PreflightEntry, PreflightOptions } from './preflight.js';

// Immutable-publish idempotency.
export { checkIdempotency } from './idempotency.js';
export type { IdempotencyOutcome } from './idempotency.js';

// access-sync trigger (license-mgr interface only; failure surfaced). N4:
// resolveAccessSyncTier passes the manifest's DECLARED tier (D6) through to the
// sync source — a pure pass-through, never an access judgement (authority = license-mgr).
export { syncAccess, resolveAccessSyncTier, DEFAULT_ACCESS_SYNC_TIER } from './access.js';

// Release orchestrator. DISTKIT_ARTIFACT_EXT is the neutral container extension
// (W8) — distkit's own tar+gzip container, not npm's `.tgz`.
export { publishRelease, DISTKIT_ARTIFACT_EXT } from './publish.js';
export type { ReleasePorts, ReleaseInput, ReleaseResult } from './publish.js';

// Injection ports (interfaces + the generic-artifact path contract).
export { genericArtifactPath } from './ports.js';
export type {
  GitCommitPlan,
  GitTagPlan,
  ReleaseGitPlan,
  GitPort,
  ProbeTarget,
  ProbeResult,
  PreflightRegistryPort,
  GenericArtifactRef,
  GenericHeadResult,
  GenericPutOptions,
  GenericRegistryPort,
  TarballFile,
  TarballInput,
  TarballResult,
  TarballPort,
  AccessSyncRequest,
  LicenseAccessPort,
  ManifestWritePort,
  // Install-verification port (ADR 0006) — cross-ecosystem tokenless closure
  // verification. Engine is access-agnostic; distkit is the policy judge.
  InstallVerifierPort,
  IntendedPath,
  VerifyInstallClosureRequest,
  VerifyInstallClosureResult,
  MemberProbe,
  ExpectedTierResolver,
  // GitLab read-only seam (ADR0005 P2 / D-2.1) — interface + enrich contract; the
  // real fetch impl lives in ./adapters/gitlab.ts (createFetchGitLabApiPort).
  GitLabApiPort,
  GitLabProject,
  GitLabTag,
  GitLabPackument,
  GitLabEnrichFn,
} from './ports.js';

// Re-export the shared schema vocabulary so consumers need only depend on core.
export type {
  Installer,
  ResolvedFrom,
  DependencySource,
  /** @deprecated since 0.2.0 — use DependencySource. */
  NpmDependencySource,
  KnownEcosystem,
  Ecosystem,
  InstallTarget,
  AccessTier,
  LockEntry,
  LockfileV2,
  ResolveFromFn,
  RegistryEntry,
  RegistryModel,
  PackageOrigin,
} from '@microwiseai/distkit-schema';

export {
  LOCKFILE_VERSION,
  NPMJS_PUBLIC_REGISTRY_URL,
  PYPI_PUBLIC_REGISTRY_URL,
  PUBLIC_RESOLVED_FROMS,
  isLockfileV2,
  isLockEntry,
  isPublicOrigin,
  isDependencySource,
  isEcosystem,
  isPackageOrigin,
  sortLockPackages,
  dedupeRequestedBy,
  resolveGroupAndUrl,
  resolvePackageOrigin,
} from '@microwiseai/distkit-schema';
