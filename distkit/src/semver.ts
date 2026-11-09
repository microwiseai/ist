/**
 * Minimal, dependency-free semver: strict exact-version parsing, precedence
 * comparison, spec classification, a compact range satisfier, and forward-only
 * version bumping. Pure — no I/O, no ambient state.
 *
 * ★ Why hand-rolled (no `semver` dep): the release engine needs exactly (1) a
 * strict "is this a single exact version" predicate (the exact-version gate),
 * (2) semver precedence for prerelease-promotion detection and forward-only
 * bumps, and (3) a small range satisfier for the preflight "unsatisfied" branch.
 * A focused, audited implementation keeps core zero-runtime-dep and deterministic
 * (no version drift of a transitive `semver`).
 *
 * ★ Documented limits (fail-loud, not silent): the range satisfier supports
 * exact, `*`, comparators (`> >= < <= =`), caret (`^`), tilde (`~`), space-AND,
 * and `||`-union of full versions. X-ranges (`1.2.x`) and hyphen ranges are NOT
 * supported and cause {@link satisfiesRange} to THROW a {@link SemverError}
 * (never a silent pass) so a caller that can't be verified is blocked, not waved
 * through. Prerelease exclusion nuances of node-semver are intentionally not
 * modelled here — prerelease *promotion* is detected separately in preflight.
 */
import { SemverError } from './errors.js';

/** A parsed semver. `prerelease`/`build` identifiers keep semver types/order. */
export interface Semver {
  major: number;
  minor: number;
  patch: number;
  /** dot-separated prerelease identifiers; numeric ones are `number`. */
  prerelease: ReadonlyArray<string | number>;
  /** dot-separated build metadata identifiers (ignored for precedence). */
  build: readonly string[];
  /** the exact input string this was parsed from. */
  raw: string;
}

// major.minor.patch (-prerelease)? (+build)? — strict, no leading "v", no range chars.
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** A pure-numeric identifier (no leading zero) becomes a `number`. */
const NUMERIC_ID_RE = /^(0|[1-9]\d*)$/;

/**
 * Parse a STRICT exact semver. Returns null for anything that is not a single
 * exact version — including ranges, dist-tags, leading "v", and partials. This
 * strictness is what the exact-version gate relies on.
 */
export function parseSemver(input: string): Semver | null {
  if (typeof input !== 'string') return null;
  const m = SEMVER_RE.exec(input);
  if (!m) return null;
  const prerelease = m[4] === undefined
    ? []
    : m[4].split('.').map((id) => (NUMERIC_ID_RE.test(id) ? Number(id) : id));
  const build = m[5] === undefined ? [] : m[5].split('.');
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
    build,
    raw: input,
  };
}

/** True iff `spec` is a single exact semver (the exact-version gate predicate). */
export function isExactVersion(spec: string): boolean {
  return parseSemver(spec) !== null;
}

/** A distinct dist-tag token (e.g. "latest", "next", "beta") — alpha-led, no ops. */
const TAG_RE = /^[A-Za-z][A-Za-z0-9-]*$/;

/**
 * Classify a version spec into the three shapes the gates care about:
 *   - `exact`  — a single exact semver (the only shape the exact-version gate allows)
 *   - `tag`    — a dist-tag like `latest`/`next`/`beta` (promotion risk)
 *   - `range`  — anything else (`^1`, `~1.2`, `>=1`, `1.x`, `1 || 2`, …)
 */
export function classifySpec(spec: string): 'exact' | 'tag' | 'range' {
  const s = spec.trim();
  if (isExactVersion(s)) return 'exact';
  if (TAG_RE.test(s)) return 'tag';
  return 'range';
}

/** Compare prerelease identifier lists per semver §11 precedence. */
function comparePrerelease(
  a: ReadonlyArray<string | number>,
  b: ReadonlyArray<string | number>,
): number {
  // A version with a prerelease has LOWER precedence than one without.
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ai = a[i];
    const bi = b[i];
    const an = typeof ai === 'number';
    const bn = typeof bi === 'number';
    if (an && bn) {
      if (ai !== bi) return (ai as number) < (bi as number) ? -1 : 1;
    } else if (an) {
      return -1; // numeric identifiers have lower precedence than alphanumeric
    } else if (bn) {
      return 1;
    } else if (ai !== bi) {
      return (ai as string) < (bi as string) ? -1 : 1;
    }
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

/** Full semver precedence compare (build metadata ignored). -1 / 0 / 1. */
export function compareSemver(a: Semver | string, b: Semver | string): number {
  const pa = typeof a === 'string' ? parseSemver(a) : a;
  const pb = typeof b === 'string' ? parseSemver(b) : b;
  if (!pa) throw new SemverError(`compareSemver: "${String(a)}" is not an exact semver.`);
  if (!pb) throw new SemverError(`compareSemver: "${String(b)}" is not an exact semver.`);
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

/** Core-only (major.minor.patch) strict-less-than — prerelease ignored. */
function coreLt(v: Semver, u: { major: number; minor: number; patch: number }): boolean {
  if (v.major !== u.major) return v.major < u.major;
  if (v.minor !== u.minor) return v.minor < u.minor;
  return v.patch < u.patch;
}

/** `^b` upper bound: next non-zero-left significant. */
function caretUpper(b: Semver): { major: number; minor: number; patch: number } {
  if (b.major > 0) return { major: b.major + 1, minor: 0, patch: 0 };
  if (b.minor > 0) return { major: 0, minor: b.minor + 1, patch: 0 };
  return { major: 0, minor: 0, patch: b.patch + 1 };
}

function satisfiesComparator(v: Semver, comp: string): boolean {
  const c = comp.trim();
  if (c === '' || c === '*') return true;
  if (c.startsWith('^')) {
    const b = parseSemver(c.slice(1));
    if (!b) throw new SemverError(`satisfiesRange: unsupported caret comparator "${c}".`);
    return compareSemver(v, b) >= 0 && coreLt(v, caretUpper(b));
  }
  if (c.startsWith('~')) {
    const b = parseSemver(c.slice(1));
    if (!b) throw new SemverError(`satisfiesRange: unsupported tilde comparator "${c}".`);
    return (
      compareSemver(v, b) >= 0 && coreLt(v, { major: b.major, minor: b.minor + 1, patch: 0 })
    );
  }
  const m = /^(>=|<=|>|<|=)?(.+)$/.exec(c);
  if (!m) throw new SemverError(`satisfiesRange: unparseable comparator "${c}".`);
  const op = m[1] ?? '=';
  const b = parseSemver(m[2].trim());
  if (!b) throw new SemverError(`satisfiesRange: unparseable comparator operand "${c}".`);
  const cmp = compareSemver(v, b);
  switch (op) {
    case '=':
      return cmp === 0;
    case '>':
      return cmp > 0;
    case '<':
      return cmp < 0;
    case '>=':
      return cmp >= 0;
    case '<=':
      return cmp <= 0;
    /* c8 ignore next 2 */
    default:
      throw new SemverError(`satisfiesRange: unknown operator "${op}".`);
  }
}

/**
 * Does exact `version` satisfy `range`? Supports exact, `*`, `> >= < <= =`,
 * caret, tilde, space-AND, and `||`-union (see module doc for the deliberate
 * limits). Unsupported/unparseable range syntax THROWS {@link SemverError} —
 * never a silent pass (fail-loud: an unverifiable range blocks in preflight).
 *
 * @throws {SemverError} if `version` is not exact, or `range` uses unsupported syntax.
 */
export function satisfiesRange(version: string, range: string): boolean {
  const v = parseSemver(version);
  if (!v) throw new SemverError(`satisfiesRange: "${version}" is not an exact semver.`);
  const r = range.trim();
  if (r === '' || r === '*') return true;
  return r.split('||').some((set) => {
    const comps = set.trim().split(/\s+/).filter(Boolean);
    // Evaluate ALL comparators (no short-circuit) so unsupported syntax anywhere
    // in the set (e.g. a bare "-" hyphen range, an "x"-range) THROWS rather than
    // being skipped by an earlier false — fail-loud, never a silent pass.
    return comps.map((c) => satisfiesComparator(v, c)).every(Boolean);
  });
}

/** A version-bump action. */
export type BumpAction =
  | { type: 'major' }
  | { type: 'minor' }
  | { type: 'patch' }
  | { type: 'prerelease'; preid?: string }
  | { type: 'explicit'; version: string };

/**
 * Compute the next version from `current` and a bump action. FORWARD-ONLY: the
 * result is always strictly greater than `current` (an `explicit` target that is
 * ≤ current throws) — this upholds the "발행된 버전 ↔ git 이력" integrity so a
 * release can never silently move a tag backward.
 *
 * @throws {SemverError} if `current` (or an explicit target) is not exact, or an
 *   explicit target does not advance past `current`.
 */
export function bumpVersion(current: string, action: BumpAction): string {
  const c = parseSemver(current);
  if (!c) {
    throw new SemverError(`bumpVersion: current version "${current}" is not an exact semver.`);
  }
  switch (action.type) {
    case 'major':
      return `${c.major + 1}.0.0`;
    case 'minor':
      return `${c.major}.${c.minor + 1}.0`;
    case 'patch':
      return `${c.major}.${c.minor}.${c.patch + 1}`;
    case 'prerelease': {
      if (c.prerelease.length > 0) {
        let pre: (string | number)[] = [...c.prerelease];
        // A different requested preid restarts the sequence at <preid>.0.
        if (action.preid !== undefined && pre[0] !== action.preid) {
          pre = [action.preid, 0];
        } else {
          const last = pre[pre.length - 1];
          if (typeof last === 'number') pre[pre.length - 1] = last + 1;
          else pre.push(0);
        }
        return `${c.major}.${c.minor}.${c.patch}-${pre.join('.')}`;
      }
      // From a release: advance the patch so the prerelease is > current.
      const pre = action.preid !== undefined ? `${action.preid}.0` : '0';
      return `${c.major}.${c.minor}.${c.patch + 1}-${pre}`;
    }
    case 'explicit': {
      if (!isExactVersion(action.version)) {
        throw new SemverError(
          `bumpVersion: explicit version "${action.version}" is not an exact semver.`,
        );
      }
      if (compareSemver(action.version, c) <= 0) {
        throw new SemverError(
          `bumpVersion: explicit version "${action.version}" does not advance past ` +
            `current "${current}" (releases are forward-only; bump instead of moving backward).`,
        );
      }
      return action.version;
    }
    /* c8 ignore next 2 */
    default: {
      const _exhaustive: never = action;
      throw new SemverError(`bumpVersion: unknown action ${JSON.stringify(_exhaustive)}.`);
    }
  }
}
