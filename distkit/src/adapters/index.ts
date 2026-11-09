/**
 * @microwiseai/distkit/adapters — real I/O adapters for the release engine (P4b).
 *
 * ★ Boundary: the core `.` entry stays ZERO-dependency and performs NO I/O. This
 * `./adapters` entry is the ONLY place that touches git / fs / network. It uses
 * exclusively Node built-ins (`node:child_process`, `node:fs`, `node:zlib`,
 * `node:crypto`) plus core itself — so it adds NO runtime package dependency.
 * The one-way boundary (`.` never imports `./adapters`) is enforced by
 * `adapters-import-boundary.test.ts`.
 *
 * ★ CONTRACTS CONVERGED (2026-08-08): the HTTP adapters carry the real wiring —
 * anonymous HEAD-first preflight (200/401/404), split read-proxy vs GitLab
 * publish host for generic upload (project-id derived from group path), and a
 * real license access-sync POST (Bearer PAT injected, 201+skippedDeps surfaced).
 * Base URLs / credentials remain INJECTED (never bundled). Real network is an
 * owner gate — tests run against node:http mocks only.
 */

// Tarball — deterministic in-memory tar.gz + sha256 (hand-rolled, zero-dep).
export { DeterministicTarballAdapter, buildTarball } from './tarball.js';

// Git — real git via child_process; tag idempotency (M1).
export { GitPortAdapter, GitTagConflictError, GitCommandError } from './git.js';
export type { GitAdapterOptions } from './git.js';

// Manifest write (L1) — fs, formatting-preserving.
export {
  FsManifestWriteAdapter,
  replaceManifestVersion,
  ManifestVersionFieldMissingError,
} from './manifest.js';

// Auth providers — upload-path credentials only (preflight stays anonymous).
export { AnonymousAuth, BearerTokenAuth, EnvTokenAuth } from './auth.js';
export type { TokenSource, BearerAuthOptions, EnvAuthOptions } from './auth.js';

// npm EcosystemAdapter (Phase-2a / B2) — client-side closure resolution. Registry
// URL + auth are injected via the PackumentPort (no npmjs hardcoded); plug
// createNpmAdapter(port) into createClosureResolver({ npm }) from the core entry.
export {
  createNpmAdapter,
  createFetchPackumentPort,
  encodePackageName,
  PackumentResolutionError,
} from './npm.js';
export type {
  Packument,
  PackumentVersion,
  PackumentPort,
  NpmAdapterOptions,
  FetchPackumentOptions,
} from './npm.js';

// GitLab read-only API adapter (ADR0005 P2 / D-2.1) — createFetchGitLabApiPort
// (host + PAT injected, no gitlab.com hardcoded) + createGitLabEnrich (visibility→
// accessTier, path→projectId/groupId). Enrich-only; npm-in-GitLab CLOSURE reuses
// the existing PackumentPort. The GitLabApiPort/Enrich CONTRACT lives in core ports.ts.
export { createFetchGitLabApiPort, createGitLabEnrich, GitLabApiError } from './gitlab.js';
export type { FetchGitLabApiOptions } from './gitlab.js';

// Pip install (ecosystem=pypi) — thin I/O; credential/url policy = routing matrix.
// Install side only; twine→gitlab-pypi PUBLISH is a marked follow-up.
export { PipInstallAdapter, PipInstallError, redactUrlCredentials } from './pip.js';
export type { PipInstallRequest, PipAdapterOptions } from './pip.js';

// HTTP preflight — anonymous HEAD-first probe (200/401/404), injected URL builder.
export { FetchPreflightRegistryAdapter } from './preflight.js';
export type { FetchPreflightOptions, ProbeUrlBuilder } from './preflight.js';

// HTTP generic registry — read proxy (HEAD) + GitLab publish host (PUT via project-id).
export {
  FetchGenericRegistryAdapter,
  genericArtifactPath,
  resolveGitlabProjectIdByPath,
  gitlabGenericArtifactUrl,
  makeGitlabGenericPutResolver,
} from './generic.js';
export type {
  FetchGenericOptions,
  GenericUrlResolver,
  GenericTokenSource,
  GitlabProjectIdOptions,
  GitlabPutResolverOptions,
} from './generic.js';

// License access — real POST /api/admin/package-access/with-deps (Bearer PAT) + placeholder/no-op.
export {
  FetchLicenseAccessAdapter,
  PlaceholderLicenseAccessPort,
  NoopLicenseAccessPort,
  LicenseAccessNotImplementedError,
  LicenseAccessRequestError,
  LicenseAccessSkippedDepsError,
  splitScopedName,
  DEFAULT_LICENSE_API_BASE_URL,
  PACKAGE_ACCESS_WITH_DEPS_PATH,
} from './license.js';
export type {
  FetchLicenseAccessOptions,
  PatSource,
  WithDepsResponse,
  LicenseAccessErrorCode,
} from './license.js';

// Assembly — ReleaseMode + safety gates + L1 ordering.
export { runRelease, ReleaseModeGateError } from './runRelease.js';
export type {
  ReleaseMode,
  RunReleaseAdapters,
  RunReleaseOptions,
  RunReleaseEffects,
  RunReleaseResult,
} from './runRelease.js';

// Install verifier (ADR 0006) — wraps the INJECTED glpkg engine function
// (`@glpkg/verify.verifyInstallClosure`) into the InstallVerifierPort. The engine
// is passed in by the caller/assembly (no bundled third-party dep — zero-dep
// boundary preserved). distkit remains the policy judge (publishRelease §C-4a).
export { createInstallVerifierPort } from './install-verifier.js';
export type { VerifyInstallClosureFn } from './install-verifier.js';
