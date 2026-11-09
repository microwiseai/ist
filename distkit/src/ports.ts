/**
 * Injection ports for the release engine — INTERFACES ONLY.
 *
 * ★ I/O boundary (this round = P4): core owns the pure release LOGIC and the
 * port CONTRACTS; the real network/git/publish adapters land in P4b. Nothing in
 * core performs actual git, HTTP, filesystem, or publish I/O — every side effect
 * is expressed as a call to one of these injected ports, so the logic is tested
 * entirely against mocks (no real push, no real publish).
 *
 * ★ author-parameterized (ADR 0001, consumer contract): these ports fix NO
 * owner group, NO single proxy URL, and NO fixed credential issuer. A URL, a
 * group, or a git remote is always supplied by the caller/adapter — never a
 * bundled constant here.
 */
import type { AccessTier } from '@microwiseai/distkit-schema';

// ---------------------------------------------------------------------------
// Git port — executes the release version plan (commit / tag / push).
// ---------------------------------------------------------------------------

/** A commit step of a release plan. `files` are manifest(+lock) paths to stage. */
export interface GitCommitPlan {
  message: string;
  files: readonly string[];
}

/** A tag step of a release plan. */
export interface GitTagPlan {
  name: string;
  message?: string;
}

/**
 * The git side of a release. `pushRefs` are ref names to push (branch + tag);
 * the REMOTE is the adapter's concern (injected), never hardcoded here.
 */
export interface ReleaseGitPlan {
  commit: GitCommitPlan;
  tag: GitTagPlan;
  pushRefs: readonly string[];
}

/**
 * Executes a release's git steps. The real implementation (P4b) shells out to
 * git; core only calls these methods in a fixed order and never spawns git.
 */
export interface GitPort {
  commit(plan: GitCommitPlan): Promise<void> | void;
  tag(plan: GitTagPlan): Promise<void> | void;
  push(refs: readonly string[]): Promise<void> | void;
}

// ---------------------------------------------------------------------------
// Anonymous preflight registry port — token-less closure probing.
// ---------------------------------------------------------------------------

/** A single closure member to probe, addressed by its resolved routing. */
export interface ProbeTarget {
  name: string;
  version: string;
  /** registry url to probe (author's registry; never a bundled constant). */
  url: string;
  /** scope->group, or null for npmjs-public. Routing only. */
  group?: string | null;
}

/** The HTTP-ish outcome of an anonymous probe (only the status is interpreted). */
export interface ProbeResult {
  /** 200-class = available; 401 = private/hidden; 404 = missing; other = block. */
  status: number;
}

/**
 * Probes packages ANONYMOUSLY (no credentials) to reproduce the first user.
 *
 * ★ token-less contract (ADR 0001, "익명 preflight closure"): the adapter MUST
 * NOT attach any auth — this is precisely the public, first-user view. The
 * AuthProvider seam is used only for the authenticated UPLOAD path, never here.
 */
export interface PreflightRegistryPort {
  probe(target: ProbeTarget): Promise<ProbeResult>;
}

// ---------------------------------------------------------------------------
// Generic registry port — tarball existence check + upload (idempotency).
// ---------------------------------------------------------------------------

/** Addresses a generic artifact by the path contract `/generic/{pkg}/{version}/{file}`. */
export interface GenericArtifactRef {
  pkg: string;
  version: string;
  file: string;
}

/** What the registry reports about an existing generic artifact. */
export interface GenericHeadResult {
  exists: boolean;
  /** content digest of the existing artifact, if the registry exposes one. */
  digest?: string;
}

/** Options for an authenticated generic upload. */
export interface GenericPutOptions {
  /** content digest of the body being uploaded (immutability check). */
  digest: string;
  /** auth headers from the injected AuthProvider (empty = anonymous/public). */
  headers: Record<string, string>;
}

/**
 * Existence check + authenticated upload of the generic tarball. The real
 * adapter (P4b) performs HTTP against `/generic/{pkg}/{version}/{file}`
 * (see {@link genericArtifactPath}); core only orchestrates.
 */
export interface GenericRegistryPort {
  headGeneric(ref: GenericArtifactRef): Promise<GenericHeadResult>;
  putGeneric(ref: GenericArtifactRef, body: Uint8Array, opts: GenericPutOptions): Promise<void>;
}

/**
 * The generic-artifact path contract: `/generic/{pkg}/{version}/{file}`. Single
 * definition so every adapter and the idempotency check agree byte-for-byte.
 * Segments are URI-encoded so a scoped package name (`@ist/x`) is unambiguous.
 */
export function genericArtifactPath(ref: GenericArtifactRef): string {
  return `/generic/${encodeURIComponent(ref.pkg)}/${encodeURIComponent(
    ref.version,
  )}/${encodeURIComponent(ref.file)}`;
}

// ---------------------------------------------------------------------------
// Tarball port — build the generic tarball from manifest(+lock+artifacts).
// ---------------------------------------------------------------------------

/** One file to include in the generic tarball. */
export interface TarballFile {
  /** path inside the tarball, e.g. "snapshot.json" or "distkit.lock.json". */
  path: string;
  content: Uint8Array;
}

/** Input to the tarball builder. */
export interface TarballInput {
  files: readonly TarballFile[];
}

/** The built tarball plus its content digest (`sha256:<hex>`). */
export interface TarballResult {
  bytes: Uint8Array;
  digest: string;
}

/**
 * Packages files into a generic tarball. Real fs/tar work is P4b; core hands the
 * files in and consumes `{ bytes, digest }` — it never touches the filesystem.
 */
export interface TarballPort {
  build(input: TarballInput): Promise<TarballResult> | TarballResult;
}

// ---------------------------------------------------------------------------
// License access port — license-mgr interface ONLY.
// ---------------------------------------------------------------------------

/**
 * The `/api/admin/package-access/with-deps` request source. The adapter derives
 * the wire payload from this (`scope`+`packageName` from `pkg`, `accessLevel`
 * from `accessTier`, flat `dependencies` from `deps`); the release engine only
 * CONSTRUCTS this and hands it to the port.
 */
export interface AccessSyncRequest {
  /** full scoped package name ("@scope/name"); adapter splits scope + packageName. */
  pkg: string;
  version: string;
  /** transitive dep FULL names (flat) whose access syncs with the package; empty ⇒ server AUTO-resolves. */
  deps: readonly string[];
  /** observed access tier = the wire `accessLevel` (authority remains license-mgr; this is a declaration). */
  accessTier: AccessTier;
  /**
   * OPTIONAL explicit owning group as a NUMERIC GitLab groupId (e.g. 110834981),
   * forwarded verbatim as the wire `group` (license-mgr body.group contract,
   * 2026-08-14). This is DISTINCT from the routing `group` SLUG elsewhere
   * (e.g. {@link ProbeTarget}/`ResolvedRegistryRouting`, a string like
   * "microwiseai"): the server accepts `body.group` ONLY as a JSON number and
   * treats any non-numeric value as absent. When present, the server resolves
   * the write group EXPLICITLY (bypassing scope→group fallback); when omitted,
   * the server falls back to resolving the group from `scope`. Sourcing the
   * numeric id (manifest field / config / static injection) is the CALLER's
   * responsibility — this port fixes NO group constant (ADR 0001,
   * author-parameterized). Additive/backward-compatible: omit ⇒ server fallback.
   */
  groupId?: number;
}

/**
 * ★ Domain boundary (ADR 0001, "⚠ 도메인 경계"): access model / Bearer-PAT auth /
 * `/api/admin/package-access/with-deps` schema are OWNED by license-mgr. This
 * port is the ONLY way the release engine touches access — it calls the defined
 * interface and never embeds license logic, a credential, or a fixed server.
 * ANY failure — including a PARTIAL 201 that skipped unowned-scope deps — is
 * surfaced as a coordination point (see {@link ./access}), never absorbed.
 */
export interface LicenseAccessPort {
  syncWithDeps(request: AccessSyncRequest): Promise<void>;
}

// ---------------------------------------------------------------------------
// Manifest write port (L1) — persist the bumped `version` before the commit.
// ---------------------------------------------------------------------------

/**
 * ★ L1 (QA carry-over from P4): the version bump must reach the manifest ON DISK
 * BEFORE the release commit stages it, or the commit would freeze the OLD
 * version. Core owns the pure plan (see {@link ./version}); this port is the
 * filesystem seam that writes the new `version` into the manifest. The real
 * adapter (P4b) uses `node:fs` and preserves the file's formatting/indentation.
 *
 * The assembly layer (runRelease) is responsible for calling `writeVersion`
 * immediately before {@link GitPort.commit} — the ordering is not core's concern.
 */
export interface ManifestWritePort {
  /**
   * Persist `version = nextVersion` into the manifest at `path`, preserving the
   * file's existing formatting/indentation. Idempotent when the version already
   * matches.
   */
  writeVersion(path: string, nextVersion: string): Promise<void> | void;
}

// ---------------------------------------------------------------------------
// Install-verification port (ADR 0006) — cross-ecosystem TOKENLESS install
// closure verification.
//
// ★ Division of responsibility (DIP, ADR 0006 §C-4a): the verification ENGINE
// (glpkg `@glpkg/verify.verifyInstallClosure`) is ACCESS-AGNOSTIC — it returns
// RAW per-member probe observations ONLY and does NOT decide "installable".
// distkit's release engine is the POLICY JUDGE (publish.ts): it maps each RAW
// member to PASS/BLOCK, applying the access-tier rule (a 401 on a gated dep is
// NORMAL, only a 404 or a misconfigured-public is a real phantom-publish bug).
//
// ★ Zero-dep boundary: core carries only this INTERFACE (mirroring the FROZEN
// @glpkg/verify contract). The adapter wrapping the real engine lives in
// ./adapters/install-verifier.ts and takes the engine function by INJECTION —
// core never imports @glpkg/verify, so the bundle stays dependency-free.
// ---------------------------------------------------------------------------

/**
 * Which tokenless path a publish target is INTENDED to install through
 * (ADR 0006 §C-1). `bootstrap-native` = the ecosystem's native public registry
 * (glpkg itself, chicken-egg → npmjs). `glpkg-routed` = scope→GitLab-public via
 * glpkg routing (private-scope tools: snapshot / skit / distkit).
 */
export type IntendedPath =
  | { kind: 'bootstrap-native' }
  | { kind: 'glpkg-routed'; group?: string };

/**
 * Input to the verification engine. Mirrors the FROZEN @glpkg/verify
 * `verifyInstallClosure` request contract.
 */
export interface VerifyInstallClosureRequest {
  /** publish target identity, e.g. "@microwiseai/snapshot". */
  target: string;
  /** the exact version being published. */
  version: string;
  /** ecosystem: 'npm' | 'pypi' | 'go' | 'nuget' | (adapter tail). */
  ecosystem: string;
  /** the intended tokenless install path for this target. */
  intendedPath: IntendedPath;
  /** optional: reuse an already-resolved native lockfile (e.g. package-lock.json). */
  packageLockPath?: string;
}

/**
 * RAW per-member probe observation. The engine records what the anonymous probe
 * SAW; it does NOT judge installability (that is the release engine's job).
 */
export interface MemberProbe {
  name: string;
  /** resolved/declared version, or `null` when unknown (direct target w/o version). */
  version: string | null;
  ecosystem: string;
  /**
   * the intended-path registry url actually probed (audit / reproduce), or `null`
   * when no coordinate could be built (⇒ the engine reports `indeterminate`).
   */
  resolvedRegistry: string | null;
  /** RAW HTTP status (200 / 401 / 404 / …; 0 = transport/coordinate failure). */
  status: number;
  /** classified reason. `indeterminate` = probe inconclusive (never assume ok). */
  reason: 'ok' | '404-missing' | '401-private' | 'unsatisfied-range' | 'indeterminate';
}

/**
 * Result of a verification run — RAW observations plus HONESTY metadata. The
 * judge LOUD-flags (never silent-passes) when `closureComplete` is false or the
 * reached `ecosystemDepth` is not `full-transitive` (ADR 0006 §C-2).
 */
export interface VerifyInstallClosureResult {
  members: MemberProbe[];
  /** did the engine walk the closure to completion? */
  closureComplete: boolean;
  /** the transitive depth actually reached (honesty; LOUD-flagged if not full). */
  ecosystemDepth: 'full-transitive' | 'direct-only' | 'group-install-only';
}

/**
 * Cross-ecosystem tokenless install-closure prober (ADR 0006). ACCESS-AGNOSTIC:
 * returns RAW per-member status only. The PASS/BLOCK + access-tier judgement is
 * distkit's (publish.ts), never here.
 */
export interface InstallVerifierPort {
  verify(req: VerifyInstallClosureRequest): Promise<VerifyInstallClosureResult>;
}

/**
 * Resolves the EXPECTED access tier of a probed member (ADR 0006 §C-4a). The
 * authority is the DEP-PUBLISHER's manifest declaration / license-mgr (ADR 0002
 * §D6 SSOT) — NOT the publishing consumer (a consumer re-declaration is
 * non-authoritative). Returns `'unknown'` when it cannot be determined; the
 * judge then treats a 401 as exists-but-gated → PASS (never a phantom-publish
 * block on a licensed dep). Injected; defaults to always-`'unknown'`.
 */
export type ExpectedTierResolver = (member: MemberProbe) => AccessTier | 'unknown';

// ---------------------------------------------------------------------------
// GitLab read-only seam (ADR0005 P2 / D-2.1) — interface ONLY, zero I/O.
// ---------------------------------------------------------------------------
//
// A read-only GitLab API seam mirroring the ADR D-1 `createGitLabApi`
// (getProject / getTags / getPackument). The REAL fetch impl lives under
// `./adapters/gitlab.ts` ({@link createFetchGitLabApiPort}); this file fixes only
// the CONTRACT — no base url, no token, no `gitlab.com` constant is bundled here
// (ADR 0001 author-parameterized, ports.ts header). The port feeds a resolve-time
// ENRICH (visibility→accessTier, path→numeric projectId/groupId) — it is NOT a
// closure walker (npm-in-GitLab closure reuses the existing PackumentPort).

/**
 * A GitLab project as read through {@link GitLabApiPort.getProject}. Only the
 * fields the enrich needs are modeled; the concrete adapter may carry more.
 */
export interface GitLabProject {
  /** numeric GitLab projectId. */
  id: number;
  /** full `group/subgroup/project` path. */
  path: string;
  /** project visibility; OPEN tail tolerated (`string & {}`) — never assumed closed. */
  visibility: 'public' | 'private' | 'internal' | (string & {});
  /**
   * numeric groupId of the owning namespace — the §A `gitlabGroupId?` projection
   * (DISTINCT from the routing `group` slug). Optional: omit ⇒ enrich yields none.
   */
  namespaceId?: number;
}

/** One GitLab tag name (a release/version candidate). */
export interface GitLabTag {
  name: string;
}

/**
 * Minimal packument shape returned by {@link GitLabApiPort.getPackument}. Kept
 * STRUCTURALLY compatible with the npm adapter's `Packument` (adapters/npm.ts) so
 * a GitLab npm registry read is reusable, WITHOUT importing from `./adapters`
 * (the core `.` entry must never import the adapters subtree — boundary rule).
 * Declared with optional members so the concrete npm `Packument` (required
 * `dist-tags`/`versions`) is assignable to it.
 */
export interface GitLabPackument {
  'dist-tags'?: Record<string, string>;
  versions?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Read-only GitLab seam (mirrors `createGitLabApi` getProject/getTags/getPackument,
 * ADR D-1). Author-parameterized: the base url + PAT live in the fetch impl
 * ({@link createFetchGitLabApiPort}), never bundled here.
 */
export interface GitLabApiPort {
  /** resolve a group/project path → its {@link GitLabProject} (id, visibility, namespaceId). */
  getProject(groupOrPath: string): Promise<GitLabProject>;
  /** list a project's tags by numeric projectId. */
  getTags(projectId: number): Promise<GitLabTag[]>;
  /** read a package's packument (GitLab npm registry) — reuses the npm packument shape. */
  getPackument(name: string): Promise<GitLabPackument>;
}

/**
 * A resolve-time ENRICH derived from a {@link GitLabApiPort}: given a package
 * `name` + resolved `version`, yield the optional `gitlabGroupId` (numeric §A
 * projection) + observed `accessTier` (visibility absorption). PURE mapping over
 * the port's async reads; both fields optional (omit ⇒ no enrichment for that
 * node). The concrete impl is {@link createGitLabEnrich} (adapters/gitlab.ts).
 *
 * This TYPE lives in the zero-I/O `.` entry (not `./adapters`) because
 * `resolve-installed.ts` (core) accepts it as an injected option — a core file
 * may not import from `./adapters`.
 */
export type GitLabEnrichFn = (
  name: string,
  version: string,
) => Promise<{ groupId?: number; accessTier?: AccessTier }>;
