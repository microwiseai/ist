/**
 * Version bump → release plan (pure) + plan application (via injected GitPort).
 *
 * ★ Release layer owns the bump (ADR 0001, evidence (a)): the publisher used to
 * silently drop `--bump`/commit/tag/push on the generic path. Here the release
 * layer OWNS version bumping and PRODUCES an explicit, deterministic plan
 * (manifest version update + git commit/tag/push). The plan is pure data; the
 * actual git execution is deferred to an injected {@link GitPort} — core never
 * spawns git itself (this round writes nothing, pushes nothing).
 *
 * ★ author-parameterized: no owner remote/branch is baked in. The remote is the
 * GitPort adapter's concern; branch/tag/message shapes are caller options.
 */
import { type BumpAction } from './semver.js';
import { semverScheme, type VersionSchemePort } from './version-scheme.js';
import type { GitPort, ReleaseGitPlan } from './ports.js';

/** How a manifest's `version` field should change on disk (applied by P4b). */
export interface ManifestVersionUpdate {
  /** manifest path (e.g. "snapshot.json") — staged in the commit. */
  path: string;
  previousVersion: string;
  nextVersion: string;
}

/** A complete, deterministic release plan for one version bump. */
export interface VersionBumpPlan {
  previousVersion: string;
  nextVersion: string;
  manifestUpdate: ManifestVersionUpdate;
  git: ReleaseGitPlan;
}

/** Options for {@link planVersionBump}. */
export interface PlanVersionBumpOptions {
  /** package name, used in the default commit message. */
  packageName: string;
  /** current exact version (from the manifest). */
  currentVersion: string;
  /** the bump action (patch/minor/major/prerelease/explicit). */
  action: BumpAction;
  /** manifest path to update + stage. */
  manifestPath: string;
  /** extra files to stage alongside the manifest (e.g. the lockfile). */
  extraFiles?: readonly string[];
  /** git tag prefix; default "v" → tag "v1.2.3". Set "" for a bare version tag. */
  tagPrefix?: string;
  /** branch ref to push; default "HEAD". No owner branch is assumed. */
  branch?: string;
  /**
   * commit message template; `{name}`/`{version}` are substituted. Default:
   * "release: {name}@{version}".
   */
  commitMessageTemplate?: string;
  /**
   * version-semantics port (W1). Default {@link semverScheme} (npm/semver), so
   * omitting it is byte-for-byte unchanged. Inject another scheme (e.g. pep440)
   * for a non-semver ecosystem — the bump then follows that scheme.
   */
  versionScheme?: VersionSchemePort;
}

/**
 * Compute the deterministic release plan for a version bump. PURE — no I/O, no
 * git; the same inputs always yield the same plan. Apply it with
 * {@link applyReleasePlan} (which calls the injected GitPort).
 *
 * @throws {SemverError} via {@link bumpVersion} (bad current / non-advancing explicit).
 */
export function planVersionBump(opts: PlanVersionBumpOptions): VersionBumpPlan {
  const {
    packageName,
    currentVersion,
    action,
    manifestPath,
    extraFiles = [],
    tagPrefix = 'v',
    branch = 'HEAD',
    commitMessageTemplate = 'release: {name}@{version}',
    versionScheme = semverScheme,
  } = opts;

  const nextVersion = versionScheme.bump(currentVersion, action);
  const tagName = `${tagPrefix}${nextVersion}`;
  const message = commitMessageTemplate
    .replace(/\{name\}/g, packageName)
    .replace(/\{version\}/g, nextVersion);

  // Stable, deduped file list: manifest first, then any extras (order preserved,
  // duplicates dropped) so the plan is deterministic.
  const files: string[] = [];
  for (const f of [manifestPath, ...extraFiles]) {
    if (!files.includes(f)) files.push(f);
  }

  return {
    previousVersion: currentVersion,
    nextVersion,
    manifestUpdate: { path: manifestPath, previousVersion: currentVersion, nextVersion },
    git: {
      commit: { message, files },
      tag: { name: tagName, message },
      pushRefs: [branch, `refs/tags/${tagName}`],
    },
  };
}

/**
 * Apply a release plan's git steps through the injected {@link GitPort}, in a
 * fixed order: commit → tag → push. Core does NOT run git; it only drives the
 * port (the P4b adapter performs the real work; tests use a mock/spy).
 *
 * The manifest version WRITE is intentionally not done here — it is a filesystem
 * side effect (P4b). Callers apply {@link ManifestVersionUpdate} via their own
 * fs/manifest port (or {@link applyManifestVersion} for an in-memory object)
 * BEFORE the commit step so the staged files reflect the new version.
 */
export async function applyReleasePlan(plan: VersionBumpPlan, git: GitPort): Promise<void> {
  await git.commit(plan.git.commit);
  await git.tag(plan.git.tag);
  await git.push(plan.git.pushRefs);
}

/**
 * Return a NEW manifest object with its `version` set to `nextVersion` (pure; the
 * input is not mutated). The consumer persists it with their own fs port (P4b).
 */
export function applyManifestVersion<T extends Record<string, unknown>>(
  manifest: T,
  nextVersion: string,
): T {
  return { ...manifest, version: nextVersion };
}
