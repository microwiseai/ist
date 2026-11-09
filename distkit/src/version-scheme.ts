/**
 * ============================================================================
 *  VERSION SCHEME PORT — pluggable, ecosystem-neutral version semantics.
 * ============================================================================
 *
 * OWNER DECISION (2026-08-09): npm is a DEFAULT, not a privilege. Audit finding
 * **H1** (`ECOSYSTEM-NEUTRALITY-AUDIT.md`): the release/resolve layer hard-wires
 * SEMVER (npm-native) — the exact-version gate, forward-only bump, and preflight
 * range/prerelease checks all assume `major.minor.patch`. PyPI (PEP 440), Maven,
 * NuGet versions are rejected outright. Worklist **W1**: make the version scheme
 * an INJECTED port.
 *
 *   • {@link VersionSchemePort} — the seam every version-semantic decision goes
 *     through (is-exact, classify, prerelease?, compare, satisfies, bump).
 *   • {@link semverScheme} — the DEFAULT adapter, wrapping the existing pure
 *     `semver.ts` byte-for-byte (npm/node-semver semantics). Injecting nothing ⇒
 *     `semverScheme` ⇒ behavior is unchanged (no regression).
 *
 * A `pep440Scheme` (pypi) and others are FUTURE adapters (not shipped here) — the
 * point of this port is that they slot in WITHOUT touching the release engine.
 *
 * ★ The LOCK stays scheme-neutral already (`isLockEntry` only checks
 * `typeof version === 'string'`); this port governs the RELEASE/RESOLVE layer.
 * ★ Pure (no I/O) — safe for the zero-dep `.` entry.
 */
import {
  parseSemver,
  isExactVersion,
  classifySpec,
  compareSemver,
  satisfiesRange,
  bumpVersion,
  type BumpAction,
} from './semver.js';

/** How a declared spec is classified. Scheme-neutral vocabulary. */
export type SpecKind = 'exact' | 'range' | 'tag';

/**
 * The pluggable version-semantics contract. All methods operate on the scheme's
 * OWN version/spec grammar (semver, PEP 440, …); no method assumes semver.
 *
 * `bump` accepts the scheme-agnostic {@link BumpAction} (major/minor/patch/
 * prerelease/explicit) — these map onto every mainstream scheme; an adapter that
 * cannot express one throws (fail-loud), never silently mis-bumps.
 */
export interface VersionSchemePort {
  /** identifier, e.g. "semver" | "pep440" (diagnostics + lock provenance). */
  readonly scheme: string;
  /** true iff `spec` is a SINGLE exact version (no range/tag). */
  isExact(spec: string): boolean;
  /** classify `spec` as exact | range | tag. */
  classifySpec(spec: string): SpecKind;
  /** true iff the EXACT `version` is a prerelease (e.g. `1.0.0-rc.1`). */
  isPrerelease(version: string): boolean;
  /** precedence compare two EXACT versions → -1 | 0 | 1. Throws on non-exact. */
  compare(a: string, b: string): number;
  /** true iff EXACT `version` satisfies `range`. Throws if unverifiable (never a silent pass). */
  satisfies(version: string, range: string): boolean;
  /** forward-only bump. Throws if `version` is non-exact or the result does not advance. */
  bump(version: string, action: BumpAction): string;
}

/**
 * DEFAULT scheme = semver (npm/node-semver semantics), wrapping `semver.ts`
 * verbatim. This is the "npm is a default, not a privilege" contract: it is the
 * out-of-the-box choice but is fully replaceable by injecting another
 * {@link VersionSchemePort}.
 */
export const semverScheme: VersionSchemePort = {
  scheme: 'semver',
  isExact: isExactVersion,
  classifySpec,
  isPrerelease: (version) => {
    const parsed = parseSemver(version);
    return parsed !== null && parsed.prerelease.length > 0;
  },
  compare: (a, b) => compareSemver(a, b),
  satisfies: satisfiesRange,
  bump: bumpVersion,
};

/** Re-export so callers can type a bump without reaching into `semver.ts`. */
export type { BumpAction };
