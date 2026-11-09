/**
 * Release orchestrator — wires the pure gates + injected ports into one
 * deterministic publish flow. Performs NO real I/O itself: every side effect
 * (git, probe, upload, access-sync) goes through an injected port, so the whole
 * flow is exercised against mocks this round (no real push, no real publish).
 *
 * Flow (ADR 0001, "Release 계층"):
 *   1. plan the version bump (pure) → nextVersion + git plan.
 *   2. exact-version gate over declared specs (fail-loud, no bypass).
 *   3. anonymous preflight of the closure (token-less; 401/404/unsatisfied/prerelease block).
 *   4. build the generic tarball (via TarballPort) → { bytes, digest }.
 *   5. idempotency: identical → no-op, different → refuse, absent → upload.
 *   6. on upload: resolve headers via the injected AuthProvider (the ONLY
 *      credentialed step) and putGeneric.
 *   7. apply the git plan (commit/tag/push) via GitPort.
 *   8. trigger access-sync via the license-mgr port (failure surfaced, not absorbed).
 *
 * ★ author-parameterized: registry url / group / git remote / credentials are
 * all injected (options + ports + AuthProvider). No owner group, proxy URL, or
 * fixed issuer is introduced here.
 */
import type { AccessTier, DistkitManifest } from '@microwiseai/distkit-schema';
import type { AuthProvider } from './auth.js';
import { assertExactVersions, preflightClosure } from './preflight.js';
import type { PreflightEntry, VersionSpec } from './preflight.js';
import { checkIdempotency, type IdempotencyOutcome } from './idempotency.js';
import { syncAccess, resolveAccessSyncTier, DEFAULT_ACCESS_SYNC_TIER } from './access.js';
import { planVersionBump, applyReleasePlan, type VersionBumpPlan } from './version.js';
import { semverScheme, type VersionSchemePort } from './version-scheme.js';
import type { BumpAction } from './semver.js';
import { PublishGateError } from './errors.js';
import type {
  GenericArtifactRef,
  GenericRegistryPort,
  GitPort,
  LicenseAccessPort,
  PreflightRegistryPort,
  TarballFile,
  TarballPort,
  InstallVerifierPort,
  IntendedPath,
  ExpectedTierResolver,
  VerifyInstallClosureRequest,
} from './ports.js';

/** Ports the orchestrator drives. All I/O lives behind these (P4b adapters). */
export interface ReleasePorts {
  preflightRegistry: PreflightRegistryPort;
  genericRegistry: GenericRegistryPort;
  tarball: TarballPort;
  git: GitPort;
  /** credential seam for the authenticated UPLOAD only (preflight stays anonymous). */
  auth: AuthProvider;
  license: LicenseAccessPort;
  /**
   * OPTIONAL install-verification engine (ADR 0006). When injected, step 3b runs
   * a cross-ecosystem TOKENLESS install-closure check and distkit JUDGES the RAW
   * per-member probes (access-tier aware, §C-4a). When ABSENT the flow is
   * unchanged (additive / inert — full backward compatibility).
   */
  installVerifier?: InstallVerifierPort;
}

/** Everything the orchestrator needs besides the ports. */
export interface ReleaseInput {
  packageName: string;
  currentVersion: string;
  bump: BumpAction;
  manifestPath: string;
  /** extra files staged in the release commit (e.g. the lockfile path). */
  extraFiles?: readonly string[];
  /** every declared pin (deps + extends) for the exact-version gate. */
  declaredSpecs: readonly VersionSpec[];
  /** the resolved closure (direct + transitive) for the anonymous preflight. */
  closure: readonly PreflightEntry[];
  /** files to package into the generic tarball (manifest, lock, artifacts). */
  artifactFiles: readonly TarballFile[];
  /**
   * Generic artifact file name (the PRIMARY, explicit path — inject this to name
   * the container). When omitted, defaults to the ecosystem-neutral
   * `<sanitized-pkg>-<version>.distkit.tgz` (W8: distkit's OWN container format,
   * not npm's `.tgz`). See {@link DISTKIT_ARTIFACT_EXT}.
   */
  artifactFileName?: string;
  /**
   * Explicit access tier for access-sync (authority = license-mgr). OPTIONAL
   * (N4): when omitted, the tier is sourced from the publisher's authored
   * {@link manifest} (`manifest.accessTier`, ADR 0002 §D6 — the authoritative
   * DECLARATION), else the documented {@link DEFAULT_ACCESS_SYNC_TIER}
   * (`'public'`). When BOTH are given, this explicit value takes precedence (a
   * direct override); the intended D6 path is to pass `manifest` and omit this.
   */
  accessTier?: AccessTier;
  /**
   * The publisher's authored manifest (N4). Its `accessTier` is the SOURCE of the
   * access-sync tier declaration (D6) when `accessTier` is not passed explicitly.
   * Only `accessTier` is read here (routing/version live elsewhere).
   */
  manifest?: Pick<DistkitManifest, 'accessTier'>;
  /** dep names to include in the access-sync payload. */
  accessDeps: readonly string[];
  /**
   * OPTIONAL explicit owning group as a NUMERIC GitLab groupId (e.g. 110834981),
   * forwarded unchanged into {@link AccessSyncRequest.groupId} → the wire
   * `group` (license-mgr body.group contract, 2026-08-14). This is DISTINCT from
   * the routing `group` SLUG (e.g. `uploadTarget.group`, a string like
   * "microwiseai"). Sourcing the numeric id is the DEPLOYER's (caller's)
   * responsibility — core fixes NO group constant (ADR 0001,
   * author-parameterized). Omit ⇒ the adapter sends no `group` and the server
   * falls back to resolving the group from `scope` (harmless, backward-compatible).
   */
  groupId?: number;
  /** upload target passed to AuthProvider.headersFor (routing only). */
  uploadTarget?: { group?: string; url?: string };
  /** overrides for the version plan (tagPrefix / branch / commit template). */
  planOptions?: {
    tagPrefix?: string;
    branch?: string;
    commitMessageTemplate?: string;
  };
  /**
   * version-semantics port (W1). Default {@link semverScheme} (npm/semver), so
   * omitting it is byte-for-byte unchanged. Inject another scheme (e.g. pep440)
   * so the bump + exact-version gate + preflight range checks follow that
   * ecosystem's version grammar (H1 neutralization).
   */
  versionScheme?: VersionSchemePort;

  // --- Install-verification gate (ADR 0006). All OPTIONAL: only consulted when
  //     ports.installVerifier is injected (else the whole stage is inert). ---
  /**
   * Ecosystem for the install-verify request ('npm' | 'pypi' | 'go' | 'nuget' |
   * tail). REQUIRED when `ports.installVerifier` is injected.
   */
  ecosystem?: string;
  /**
   * The intended TOKENLESS install path for this target (bootstrap-native for
   * glpkg itself; glpkg-routed for private-scope tools). REQUIRED when
   * `ports.installVerifier` is injected.
   */
  intendedPath?: IntendedPath;
  /** optional native lockfile path handed to the engine (e.g. package-lock.json). */
  packageLockPath?: string;
  /**
   * Resolves the EXPECTED access tier of a probed member (§C-4a). Authority =
   * dep-publisher manifest / license-mgr (ADR 0002 §D6). Omitted ⇒ every member
   * is `'unknown'` ⇒ a 401 is treated as exists-but-gated (PASS), never a
   * phantom-publish block.
   */
  expectedTierFor?: ExpectedTierResolver;
  /**
   * Bounded retry count for `indeterminate` probes before failing CLOSED
   * (ADR 0006 §C-4a). Default 2 (⇒ up to 3 total attempts). Never misclassified
   * as 404/ok.
   */
  verifyRetries?: number;
  /**
   * LOUD depth-honesty sink: called (once per warning) when the verified closure
   * is incomplete or shallower than `full-transitive`. Mirrors the injected-warn
   * pattern; the same messages are also returned in {@link ReleaseResult.verifyWarnings}.
   * Never silent-passes unverified depth.
   */
  onVerifyWarn?: (message: string) => void;
}

/** Outcome of a release run. */
export interface ReleaseResult {
  nextVersion: string;
  plan: VersionBumpPlan;
  /** the artifact address that was checked/uploaded. */
  artifactRef: GenericArtifactRef;
  /** local tarball digest. */
  digest: string;
  /** idempotency decision. */
  idempotency: IdempotencyOutcome;
  /** true iff an upload actually happened (false on an identical no-op). */
  uploaded: boolean;
  /**
   * LOUD ecosystem-depth honesty flags from the install-verify gate (ADR 0006).
   * Present (possibly empty `[]`) only when `ports.installVerifier` was injected;
   * `undefined` otherwise. A non-empty array means some ecosystem's transitive
   * depth was NOT fully verified — surfaced, never silent-passed.
   */
  verifyWarnings?: string[];
}

/**
 * The neutral container extension for distkit's generic artifact (W8 / M4). The
 * artifact is DISTKIT's OWN container — a tar+gzip holding the manifest + lock +
 * ecosystem artifacts — NOT an npm tarball. So the default ext is the explicit,
 * ecosystem-agnostic `.distkit.tgz` (was `.tgz`, which read as an npm assumption
 * for non-npm packages). Callers that need a specific name inject
 * {@link ReleaseInput.artifactFileName} (the primary path); this is only the
 * fallback when none is supplied.
 */
export const DISTKIT_ARTIFACT_EXT = '.distkit.tgz';

/**
 * Default generic file name for a package version (scoped names sanitized).
 * Ecosystem-neutral: ends in {@link DISTKIT_ARTIFACT_EXT} (distkit's container),
 * not npm's `.tgz`. Prefer injecting {@link ReleaseInput.artifactFileName}.
 */
function defaultArtifactFileName(pkg: string, version: string): string {
  const safe = pkg.replace(/^@/, '').replace(/\//g, '-');
  return `${safe}-${version}${DISTKIT_ARTIFACT_EXT}`;
}

/**
 * Install-verification gate (ADR 0006, step 3b) — distkit is the POLICY JUDGE
 * over the engine's ACCESS-AGNOSTIC RAW probes.
 *
 * Per-member verdict:
 *   - `ok`               → PASS
 *   - `404-missing`      → BLOCK  (PREFLIGHT_NOT_FOUND — the real phantom-publish bug)
 *   - `unsatisfied-range`→ BLOCK  (PREFLIGHT_UNSATISFIED)
 *   - `401-private`      → judge vs EXPECTED accessTier (authority = dep-publisher
 *                          manifest / license-mgr, ADR 0002 §D6): gated OR unknown
 *                          → PASS (exists-but-gated is NOT a phantom publish);
 *                          ONLY expected `public` → BLOCK (misconfigured public).
 *   - `indeterminate`    → fail-CLOSED after bounded retry (PREFLIGHT_INDETERMINATE);
 *                          never misclassified as 404/ok.
 *
 * LOUD depth honesty: an incomplete closure or a depth below `full-transitive`
 * emits a warning (never a silent pass) via `onVerifyWarn` and is returned in
 * {@link ReleaseResult.verifyWarnings}. Returns the collected warnings; THROWS a
 * {@link PublishGateError} (fail-fast, first block wins) on any blocked member.
 */
async function runInstallVerifyGate(
  input: ReleaseInput,
  version: string,
  verifier: InstallVerifierPort,
): Promise<string[]> {
  if (input.ecosystem === undefined || input.intendedPath === undefined) {
    // L3: wiring error — a verifier is injected but its inputs are absent. Surface
    // it as a fail-loud PublishGateError (stable `code`) so callers branching on
    // `.code` catch it uniformly, not a bare Error. Still pre-upload.
    throw new PublishGateError(
      'PREFLIGHT_VERIFIER_MISCONFIGURED',
      'publishRelease: ports.installVerifier is injected but ReleaseInput.ecosystem / ' +
        'intendedPath are missing — both are required to verify the install closure.',
    );
  }

  const req: VerifyInstallClosureRequest = {
    target: input.packageName,
    version,
    ecosystem: input.ecosystem,
    intendedPath: input.intendedPath,
    packageLockPath: input.packageLockPath,
  };

  // Bounded retry for inconclusive probes; fail-CLOSED after exhaustion.
  const maxAttempts = 1 + Math.max(0, input.verifyRetries ?? 2);
  let result = await verifier.verify(req);
  let attempts = 1;
  while (attempts < maxAttempts && result.members.some((m) => m.reason === 'indeterminate')) {
    result = await verifier.verify(req);
    attempts++;
  }

  // M1: fail-CLOSED on an empty closure. The per-member loop below verifies
  // nothing when `members` is empty, so a vacuous PASS would slip a release
  // through unverified — unacceptable for a security gate.
  //
  // Engine-contract note (@glpkg/verify, confirmed against engine.ts + fixtures
  // A–D): a NON-degenerate target ALWAYS yields ≥1 member — direct-only /
  // group-install-only push the target itself, and full-transitive uses the
  // enumerated closure (all 4 shared fixtures carry ≥1 member). `members: []`
  // therefore only occurs on a DEGENERATE/engine-failure path (e.g. the closure
  // provider could not read the lock and returned `{members:[], complete:false}`).
  // Blocking here never false-positives on a real case — it catches exactly the
  // "nothing was actually verified" failure. (Distinct from the depth WARN below,
  // which is by-design per ADR §C-2 v1 and stays a warning.)
  if (result.members.length === 0) {
    throw new PublishGateError(
      'PREFLIGHT_EMPTY_CLOSURE',
      `install-verify: the engine returned an EMPTY closure for "${input.packageName}@${version}" ` +
        `(${input.ecosystem}) — nothing was verified (degenerate/engine-failure, e.g. an unreadable ` +
        `lock). Failing closed; refusing to publish.`,
    );
  }

  // LOUD ecosystem-depth honesty — surface, never silent-pass, unverified depth.
  const warnings: string[] = [];
  if (!result.closureComplete || result.ecosystemDepth !== 'full-transitive') {
    const detail = result.closureComplete ? '' : ', closure incomplete';
    const msg =
      `install-verify: deep transitive NOT verified for ${input.ecosystem} ` +
      `(${result.ecosystemDepth}${detail}) — depth is UNVERIFIED, not a pass.`;
    warnings.push(msg);
    input.onVerifyWarn?.(msg);
  }

  const expectedTierFor: ExpectedTierResolver = input.expectedTierFor ?? (() => 'unknown');

  // distkit JUDGES (glpkg is access-agnostic). First block wins (fail-fast).
  for (const m of result.members) {
    switch (m.reason) {
      case 'ok':
        continue;
      case '404-missing':
        throw new PublishGateError(
          'PREFLIGHT_NOT_FOUND',
          `install-verify: "${m.name}@${m.version}" (${m.ecosystem}) returned 404 anonymously on ` +
            `the intended tokenless path ${m.resolvedRegistry} — the real phantom-publish bug ` +
            `(unpublished / mis-routed dep). Publish blocked.`,
        );
      case 'unsatisfied-range':
        throw new PublishGateError(
          'PREFLIGHT_UNSATISFIED',
          `install-verify: "${m.name}" resolved "${m.version}" does NOT satisfy the requested range ` +
            `(probed ${m.resolvedRegistry}). Publish blocked.`,
        );
      case '401-private': {
        const tier = expectedTierFor(m);
        // Exists-but-gated is NORMAL (entitlement is enforced server-side, D6).
        // ONLY a dep DECLARED public yet 401 anonymously is a real bug.
        if (tier === 'public') {
          throw new PublishGateError(
            'PREFLIGHT_MISCONFIGURED_PUBLIC',
            `install-verify: "${m.name}@${m.version}" is DECLARED public but returned 401 to an ` +
              `anonymous request on ${m.resolvedRegistry} — misconfigured public. Publish blocked.`,
          );
        }
        // gated (authenticated/licensed/restricted) OR unknown → PASS.
        continue;
      }
      case 'indeterminate':
        // fail-CLOSED: bounded retry already exhausted. Never assume installable.
        throw new PublishGateError(
          'PREFLIGHT_INDETERMINATE',
          `install-verify: "${m.name}@${m.version}" stayed INDETERMINATE after ${maxAttempts} ` +
            `attempt(s) on ${m.resolvedRegistry} — failing closed (never assumed installable). ` +
            `Publish blocked. (An audited CLI opt-in may override; core has no --skip.)`,
        );
      default:
        // Unknown reason → fail-closed as a status block (never wave through).
        throw new PublishGateError(
          'PREFLIGHT_STATUS',
          `install-verify: "${m.name}@${m.version}" returned an unrecognized reason ` +
            `"${(m as { reason: string }).reason}" (status ${m.status}). Publish blocked.`,
        );
    }
  }

  return warnings;
}

/**
 * Run the full release flow. Deterministic given identical inputs + port
 * behavior. Any gate throws (fail-loud); a successful return means every gate
 * passed and the plan was applied through the ports.
 *
 * @throws {PublishGateError} exact-version / preflight violations.
 * @throws {ImmutablePublishError} different-content re-publish.
 * @throws {AccessSyncCoordinationError} license-mgr access-sync failure (surfaced).
 * @throws {SemverError} bad current/explicit version.
 */
export async function publishRelease(
  input: ReleaseInput,
  ports: ReleasePorts,
): Promise<ReleaseResult> {
  // Version-semantics port (W1): default = semver (npm), fully replaceable.
  const versionScheme = input.versionScheme ?? semverScheme;

  // 1. Version plan (pure; forward-only bump).
  const plan = planVersionBump({
    packageName: input.packageName,
    currentVersion: input.currentVersion,
    action: input.bump,
    manifestPath: input.manifestPath,
    extraFiles: input.extraFiles,
    tagPrefix: input.planOptions?.tagPrefix,
    branch: input.planOptions?.branch,
    commitMessageTemplate: input.planOptions?.commitMessageTemplate,
    versionScheme,
  });
  const { nextVersion } = plan;

  // 2. exact-version gate (no range/latest bypass).
  assertExactVersions(input.declaredSpecs, versionScheme);

  // 3. anonymous preflight of the closure (token-less).
  await preflightClosure(input.closure, ports.preflightRegistry, { versionScheme });

  // 3b. install-verification gate (ADR 0006) — OPTIONAL / additive. Only runs
  // when an installVerifier engine is injected; distkit JUDGES its RAW per-member
  // probes (access-tier aware, §C-4a). Absent ⇒ inert (flow unchanged). Any block
  // throws a PublishGateError BEFORE the tarball build / git / upload below.
  let verifyWarnings: string[] | undefined;
  if (ports.installVerifier) {
    verifyWarnings = await runInstallVerifyGate(input, nextVersion, ports.installVerifier);
  }

  // 4. build the generic tarball.
  const built = await ports.tarball.build({ files: input.artifactFiles });

  // 5. idempotency at the generic path contract.
  const file = input.artifactFileName ?? defaultArtifactFileName(input.packageName, nextVersion);
  const artifactRef: GenericArtifactRef = {
    pkg: input.packageName,
    version: nextVersion,
    file,
  };
  const idempotency = await checkIdempotency(artifactRef, built.digest, ports.genericRegistry);

  // 6. upload (authenticated — the ONLY credentialed step) unless it's a no-op.
  let uploaded = false;
  if (idempotency.action === 'upload') {
    const headers = await ports.auth.headersFor(input.uploadTarget ?? {});
    await ports.genericRegistry.putGeneric(artifactRef, built.bytes, {
      digest: built.digest,
      headers,
    });
    uploaded = true;
  }

  // 7. apply the git plan (commit/tag/push) through the port.
  await applyReleasePlan(plan, ports.git);

  // 8. access-sync (license-mgr interface; failure surfaced, not absorbed).
  // N4 / D6: the tier DECLARATION is sourced from the publisher's manifest when
  // not given explicitly. This is a pass-through of the DECLARED tier — access
  // authority remains license-mgr (no policy absorbed here). Precedence:
  //   explicit input.accessTier  >  manifest.accessTier  >  DEFAULT ('public').
  const accessTier =
    input.accessTier ??
    (input.manifest !== undefined ? resolveAccessSyncTier(input.manifest) : DEFAULT_ACCESS_SYNC_TIER);
  await syncAccess(
    {
      pkg: input.packageName,
      version: nextVersion,
      deps: input.accessDeps,
      accessTier,
      // Pass-through of the deployer-supplied numeric groupId (undefined ⇒ the
      // adapter omits `group` ⇒ server scope fallback). Core neither fixes nor
      // transforms it (ADR 0001, author-parameterized).
      groupId: input.groupId,
    },
    ports.license,
  );

  return { nextVersion, plan, artifactRef, digest: built.digest, idempotency, uploaded, verifyWarnings };
}
