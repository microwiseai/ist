/**
 * Release assembly — wires the concrete adapters into core's `publishRelease`
 * under an explicit {@link ReleaseMode} and safety gates.
 *
 * ★ Mode ladder (plan → dry-run → execute), safe by default:
 *   - plan     : compute the deterministic version plan ONLY. Zero I/O — no port
 *                is touched (not even reads).
 *   - dry-run  : run the full flow with every MUTATION neutralized — no git runs,
 *                no PUT is sent, the manifest is not written, license is not
 *                called. Read-only gates (exact-version, anonymous preflight,
 *                generic HEAD) still execute, so the release is validated. This
 *                is the `side-effect 0` mode the tests assert.
 *   - execute  : perform real I/O, but still behind the gates below.
 *
 * ★ Gates (default false = safe side): `allowPush` and `allowPublish` must be
 * explicitly enabled. In execute mode, a disallowed push or upload throws
 * {@link ReleaseModeGateError} rather than performing it — a real push / real
 * publish CANNOT happen by accident.
 *
 * ★ L1 ordering: in execute mode the git-commit step is wrapped so the manifest
 * `version` is written (via {@link ManifestWritePort}) IMMEDIATELY BEFORE the
 * commit stages it. This is the assembly layer's responsibility (core keeps the
 * plan pure), and it guarantees the commit never freezes the old version.
 */
import type { AuthProvider } from '../auth.js';
import { planVersionBump, type VersionBumpPlan } from '../version.js';
import { publishRelease, type ReleaseInput, type ReleasePorts, type ReleaseResult } from '../publish.js';
import type {
  GenericRegistryPort,
  GitPort,
  LicenseAccessPort,
  ManifestWritePort,
  PreflightRegistryPort,
  TarballPort,
} from '../ports.js';

/** The three release execution modes, from safest to most effectful. */
export type ReleaseMode = 'plan' | 'dry-run' | 'execute';

/** A gated real action (push / publish) was attempted while disallowed. */
export class ReleaseModeGateError extends Error {
  readonly code = 'RELEASE_MODE_GATE' as const;
  readonly action: 'push' | 'publish';
  constructor(action: 'push' | 'publish') {
    super(
      `release gate: "${action}" is disabled (allow${action === 'push' ? 'Push' : 'Publish'}=false). ` +
        `A real ${action} is refused by default — pass the explicit gate flag to enable it.`,
    );
    this.name = 'ReleaseModeGateError';
    this.action = action;
    Object.setPrototypeOf(this, ReleaseModeGateError.prototype);
  }
}

/** All adapters the assembly drives (core's {@link ReleasePorts} + the L1 manifest seam). */
export interface RunReleaseAdapters extends ReleasePorts {
  manifest: ManifestWritePort;
}

/** Options controlling mode + safety gates. */
export interface RunReleaseOptions {
  mode: ReleaseMode;
  /** allow a REAL `git push`. Default false (safe). */
  allowPush?: boolean;
  /** allow a REAL generic `PUT` upload. Default false (safe). */
  allowPublish?: boolean;
}

/** What actually touched the outside world (drives `side-effect 0` assertions). */
export interface RunReleaseEffects {
  /** manifest `version` was written to disk. */
  manifestWritten: boolean;
  git: { committed: boolean; tagged: boolean; pushed: boolean };
  /** a generic PUT was actually SENT (not merely intended). */
  uploaded: boolean;
  /** the license access-sync port was actually CALLED. */
  accessSynced: boolean;
}

/** Outcome of a {@link runRelease}. */
export interface RunReleaseResult {
  mode: ReleaseMode;
  plan: VersionBumpPlan;
  nextVersion: string;
  /** core's publish result — present for dry-run/execute, undefined for plan. */
  release?: ReleaseResult;
  /** the real-world side effects that occurred. */
  effects: RunReleaseEffects;
}

function emptyEffects(): RunReleaseEffects {
  return {
    manifestWritten: false,
    git: { committed: false, tagged: false, pushed: false },
    uploaded: false,
    accessSynced: false,
  };
}

function planFor(input: ReleaseInput): VersionBumpPlan {
  return planVersionBump({
    packageName: input.packageName,
    currentVersion: input.currentVersion,
    action: input.bump,
    manifestPath: input.manifestPath,
    extraFiles: input.extraFiles,
    tagPrefix: input.planOptions?.tagPrefix,
    branch: input.planOptions?.branch,
    commitMessageTemplate: input.planOptions?.commitMessageTemplate,
    // W1: forward the injected version scheme (default semver) so `plan` mode
    // and the L1 pre-commit write use the same semantics as publishRelease.
    versionScheme: input.versionScheme,
  });
}

/**
 * Assemble + run a release under the given mode and gates. Deterministic given
 * identical inputs + adapter behavior; any core gate throws fail-loud.
 */
export async function runRelease(
  input: ReleaseInput,
  adapters: RunReleaseAdapters,
  opts: RunReleaseOptions,
): Promise<RunReleaseResult> {
  const { mode } = opts;
  const allowPush = opts.allowPush ?? false;
  const allowPublish = opts.allowPublish ?? false;
  const effects = emptyEffects();

  // Pure plan — needed for `plan` mode and for the L1 manifest write.
  const plan = planFor(input);
  const nextVersion = plan.nextVersion;

  // ── plan: zero I/O, no port touched. ──────────────────────────────────────
  if (mode === 'plan') {
    return { mode, plan, nextVersion, effects };
  }

  // ── dry-run: every mutation neutralized; reads pass through. ───────────────
  if (mode === 'dry-run') {
    const git: GitPort = {
      commit: () => {}, // no git spawn, no manifest write
      tag: () => {},
      push: () => {},
    };
    const genericRegistry: GenericRegistryPort = {
      headGeneric: (ref) => adapters.genericRegistry.headGeneric(ref), // read passthrough
      putGeneric: async () => {}, // PUT never sent
    };
    const license: LicenseAccessPort = {
      syncWithDeps: async () => {}, // license never called
    };
    const ports: ReleasePorts = {
      preflightRegistry: adapters.preflightRegistry,
      genericRegistry,
      tarball: adapters.tarball,
      git,
      auth: adapters.auth,
      license,
    };
    const release = await publishRelease(input, ports);
    return { mode, plan, nextVersion, release, effects };
  }

  // ── execute: real I/O behind the gates. ────────────────────────────────────
  const realGit = adapters.git;
  const gatedGit: GitPort = {
    // L1: write the manifest version BEFORE the commit stages it.
    commit: async (commitPlan) => {
      await adapters.manifest.writeVersion(input.manifestPath, nextVersion);
      effects.manifestWritten = true;
      await realGit.commit(commitPlan);
      effects.git.committed = true;
    },
    tag: async (tagPlan) => {
      await realGit.tag(tagPlan);
      effects.git.tagged = true;
    },
    push: async (refs) => {
      if (!allowPush) throw new ReleaseModeGateError('push');
      await realGit.push(refs);
      effects.git.pushed = true;
    },
  };
  const gatedGeneric: GenericRegistryPort = {
    headGeneric: (ref) => adapters.genericRegistry.headGeneric(ref),
    putGeneric: async (ref, body, putOpts) => {
      if (!allowPublish) throw new ReleaseModeGateError('publish');
      await adapters.genericRegistry.putGeneric(ref, body, putOpts);
      effects.uploaded = true;
    },
  };
  const trackedLicense: LicenseAccessPort = {
    syncWithDeps: async (req) => {
      await adapters.license.syncWithDeps(req);
      effects.accessSynced = true;
    },
  };
  const auth: AuthProvider = adapters.auth;

  const ports: ReleasePorts = {
    preflightRegistry: adapters.preflightRegistry,
    genericRegistry: gatedGeneric,
    tarball: adapters.tarball,
    git: gatedGit,
    auth,
    license: trackedLicense,
  };
  const release = await publishRelease(input, ports);
  return { mode, plan, nextVersion, release, effects };
}
