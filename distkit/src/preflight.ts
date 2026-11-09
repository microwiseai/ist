/**
 * Publish gates: exact-version enforcement + anonymous preflight closure.
 *
 * ★ fail-loud, no bypass (ADR 0001, "발행 게이트 (fail-loud, 우회 없음)"): both
 * gates THROW a {@link PublishGateError} (branchable `code`) on violation. There
 * is intentionally no `--allow-ranges` / `--skip-preflight` shortcut inside core;
 * an emergency escape hatch, if ever offered, is a CLI-layer opt-in, not a soft
 * path here.
 *
 * ★ anonymous (token-less) closure: preflight reproduces the FIRST user by
 * probing the declared + transitive closure WITHOUT credentials (via the
 * {@link PreflightRegistryPort}, which the adapter must call anonymously). A
 * 401/404, an unsatisfied range, or a tag→prerelease promotion blocks the
 * release. The AuthProvider seam is NOT used here — only on the upload path.
 */
import { PublishGateError, SemverError } from './errors.js';
import { semverScheme, type VersionSchemePort } from './version-scheme.js';
import type { PreflightRegistryPort } from './ports.js';

/** A declared version spec to check against the exact-version gate. */
export interface VersionSpec {
  /** package or pin name (e.g. "@ist/loggable-cli", or an `extends` target). */
  name: string;
  /** the declared spec (must be a single exact semver to pass). */
  spec: string;
  /** where it was declared (dependency, extends, …) — for the error message. */
  declaredBy?: string;
}

/**
 * exact-version gate: every install/packages/skits version and `extends` pin
 * MUST be a single exact semver. Ranges and dist-tags (`^1`, `latest`, …) are
 * rejected — there is no range/latest bypass.
 *
 * @throws {PublishGateError} code `EXACT_VERSION` on the first non-exact spec.
 */
export function assertExactVersions(
  specs: readonly VersionSpec[],
  versionScheme: VersionSchemePort = semverScheme,
): void {
  for (const { name, spec, declaredBy } of specs) {
    const kind = versionScheme.classifySpec(spec);
    if (kind !== 'exact') {
      const where = declaredBy ? ` (declared by ${declaredBy})` : '';
      throw new PublishGateError(
        'EXACT_VERSION',
        `exact-version gate: "${name}" pins "${spec}"${where}, which is a ${kind}, not a ` +
          `single exact semver. Ranges and dist-tags are rejected (no --allow-ranges bypass); ` +
          `pin an exact version.`,
      );
    }
  }
}

/** One member of the resolved closure to preflight (token-less). */
export interface PreflightEntry {
  name: string;
  /** the resolved exact version pinned in the closure. */
  version: string;
  /** the author's registry url to probe (never a bundled constant). */
  url: string;
  /** scope->group, or null for npmjs-public. Routing only. */
  group?: string | null;
  /**
   * the ORIGINAL spec that resolved to `version` (from a parent's manifest). When
   * present, a range that `version` does not satisfy, or a tag/latest that
   * resolved to a prerelease, blocks the release. Omit for a directly-pinned
   * exact entry (the existence probe still runs).
   */
  requestedSpec?: string;
}

/** Options for {@link preflightClosure}. */
export interface PreflightOptions {
  /** treat these probe statuses as "available" (2xx). Default: 200–299. */
  okStatuses?: readonly number[];
  /**
   * version-semantics port (W1). Default {@link semverScheme}, so omitting it is
   * byte-for-byte unchanged. Inject another scheme (e.g. pep440) so the
   * range/prerelease checks follow that ecosystem's version grammar.
   */
  versionScheme?: VersionSchemePort;
}

function isOk(status: number, ok?: readonly number[]): boolean {
  if (ok) return ok.includes(status);
  return status >= 200 && status < 300;
}

/**
 * Anonymous preflight of the whole closure. For each entry, in order:
 *   1. classify `requestedSpec` (if present):
 *      - a `tag` (e.g. `latest`) that resolved to a prerelease → block (PRERELEASE);
 *      - a `range` that `version` does not satisfy → block (UNSATISFIED);
 *      - an unverifiable/unsupported range (satisfier throws) → block (UNSATISFIED).
 *   2. probe the package token-lessly:
 *      - 401 → block (UNAUTHORIZED: private/hidden to the first user);
 *      - 404 → block (NOT_FOUND: unpublished / phantom pin);
 *      - other non-2xx → block (STATUS);
 *      - 2xx → ok.
 *
 * Runs probes sequentially so the FIRST failure is the one surfaced
 * (deterministic error), matching a fail-fast first-user experience.
 *
 * @throws {PublishGateError} on the first blocked entry.
 */
export async function preflightClosure(
  closure: readonly PreflightEntry[],
  registry: PreflightRegistryPort,
  opts: PreflightOptions = {},
): Promise<void> {
  const versionScheme = opts.versionScheme ?? semverScheme;
  for (const entry of closure) {
    assertSpecResolution(entry, versionScheme);

    const { status } = await registry.probe({
      name: entry.name,
      version: entry.version,
      url: entry.url,
      group: entry.group ?? null,
    });

    if (isOk(status, opts.okStatuses)) continue;

    if (status === 401) {
      throw new PublishGateError(
        'PREFLIGHT_UNAUTHORIZED',
        `preflight: "${entry.name}@${entry.version}" returned 401 to an anonymous (token-less) ` +
          `request — it is private/hidden to the first user. Publish blocked.`,
      );
    }
    if (status === 404) {
      throw new PublishGateError(
        'PREFLIGHT_NOT_FOUND',
        `preflight: "${entry.name}@${entry.version}" returned 404 anonymously — unpublished or a ` +
          `phantom pin. Publish blocked.`,
      );
    }
    throw new PublishGateError(
      'PREFLIGHT_STATUS',
      `preflight: "${entry.name}@${entry.version}" returned status ${status} anonymously; ` +
        `expected a 2xx. Publish blocked.`,
    );
  }
}

/** Range-satisfaction + prerelease-promotion checks for one entry's requestedSpec. */
function assertSpecResolution(entry: PreflightEntry, versionScheme: VersionSchemePort): void {
  const spec = entry.requestedSpec;
  if (spec === undefined) return;

  const kind = versionScheme.classifySpec(spec);

  if (kind === 'tag') {
    // A dist-tag (latest/next/…) that resolved to a prerelease is a silent
    // prerelease promotion — the exact-version gate forbids tags in *our*
    // declarations, but a transitive parent may carry one. Block it.
    if (versionScheme.isPrerelease(entry.version)) {
      throw new PublishGateError(
        'PREFLIGHT_PRERELEASE',
        `preflight: "${entry.name}" tag "${spec}" resolved to prerelease "${entry.version}" — ` +
          `a tag→prerelease promotion. Publish blocked (pin an exact stable version).`,
      );
    }
    return;
  }

  if (kind === 'range') {
    let satisfied: boolean;
    try {
      satisfied = versionScheme.satisfies(entry.version, spec);
    } catch (err) {
      // Unverifiable range (unsupported syntax) → block, never wave through.
      throw new PublishGateError(
        'PREFLIGHT_UNSATISFIED',
        `preflight: "${entry.name}" range "${spec}" could not be verified against resolved ` +
          `"${entry.version}" (${err instanceof SemverError ? err.message : String(err)}). ` +
          `Publish blocked.`,
      );
    }
    if (!satisfied) {
      throw new PublishGateError(
        'PREFLIGHT_UNSATISFIED',
        `preflight: resolved "${entry.name}@${entry.version}" does NOT satisfy the requested ` +
          `range "${spec}". Publish blocked.`,
      );
    }
  }
  // kind === 'exact' → nothing to reconcile; the probe handles existence.
}
