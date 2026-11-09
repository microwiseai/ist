/**
 * Global dependency planning for `skit install` (deps-control, 0.1.44).
 *
 * Decides, per declared global dependency (`dependencies.npm` entries and
 * `components.clis` packages), whether to keep the installed copy, install it,
 * change (reinstall) it, or skip it — based on the `--deps` mode, `--skip-dep`
 * list and the version currently installed under `npm root -g`.
 *
 * The decision functions are PURE (no IO) so every mode is unit-testable; the
 * only IO lives in {@link createGlobalVersionLookup} (one cached `npm root -g`
 * spawn + fs reads — never one npm spawn per dependency).
 */

import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as semver from 'semver';

/** `--deps` mode. */
export type DepsMode = 'satisfied' | 'missing' | 'all' | 'none';

export const DEPS_MODES: readonly DepsMode[] = ['satisfied', 'missing', 'all', 'none'];

/** Default mode (changed from the implicit `all` in <=0.1.43). */
export const DEFAULT_DEPS_MODE: DepsMode = 'satisfied';

export type DepAction = 'keep' | 'install' | 'change' | 'skip';

/** Risky-change markers attached to a `change` entry. */
export type DepWarning = 'downgrade' | 'prerelease-to-stable';

export interface DepPlanEntry {
  /** npm package name */
  name: string;
  /** declared range ('latest' when none) */
  range: string;
  /** currently installed global version, if any */
  installed?: string;
  action: DepAction;
  /** short human reason */
  reason: string;
  /** where the dep was declared */
  kind: 'npm' | 'cli';
  /** risky-change markers (only on `change`) */
  warnings?: DepWarning[];
  /** highest version in range newer than `installed` (dry-run registry lookup only) */
  newerInRange?: string;
  /**
   * Installed version is ABOVE the declared range and was kept (no downgrade —
   * D10 ②, official behavior) under `satisfied`. The installer prints a warning
   * naming the kit + range responsible.
   */
  aboveRange?: boolean;
  /**
   * TEMP(D10 state P): installed is a PRERELEASE the range does not opt into
   * (core inside the range). Kept under `satisfied` (replacing it may downgrade);
   * the installer warns. The D10 package replaces this with a registry-guarded
   * change (B-stage: select, then keep if not higher).
   */
  prereleaseKept?: boolean;
}

/** A declared global dependency, before planning. */
export interface DeclaredDep {
  name: string;
  range: string;
  kind: 'npm' | 'cli';
  /** extra names `--skip-dep` may match (e.g. a CLI's command name) */
  aliases?: string[];
}

/** Parse/validate a `--deps` value. Throws on an unknown mode. */
export function parseDepsMode(value: string): DepsMode {
  if ((DEPS_MODES as readonly string[]).includes(value)) return value as DepsMode;
  throw new Error(`Invalid --deps '${value}' (expected one of: ${DEPS_MODES.join(', ')})`);
}

/**
 * Resolve the effective mode from the lib options: explicit `deps` wins, the
 * legacy `skipDependencies: true` is an alias for `none`, else the default.
 */
export function resolveDepsMode(opts: { deps?: DepsMode; skipDependencies?: boolean }): DepsMode {
  if (opts.deps) return opts.deps;
  if (opts.skipDependencies) return 'none';
  return DEFAULT_DEPS_MODE;
}

/** True when the range means "any version" (latest / empty / *). */
function isAnyRange(range: string): boolean {
  const r = range.trim();
  return r === '' || r === 'latest' || r === '*' || r === 'x';
}

/**
 * Does `installed` satisfy `range`? — D2 policy semantics (D10 design §3.2):
 * node-semver DEFAULT rules (no `includePrerelease`). A stable version is judged
 * normally; a PRERELEASE satisfies only a range that names a prerelease on the
 * same M.m.p (`0.4.8-dev.1` does NOT satisfy `^0.4.7`; it does satisfy
 * `^0.4.8-dev.0`). `''`/`*`/`latest` = any STABLE version (a prerelease does not
 * match "unspecified"). `undefined` = the range cannot be judged.
 */
export function satisfiesRange(installed: string, range: string): boolean | undefined {
  if (isAnyRange(range)) return semver.valid(installed) === null ? false : semver.prerelease(installed) === null;
  if (semver.validRange(range) === null) return undefined;
  if (semver.valid(installed) === null) return false;
  return semver.satisfies(installed, range);
}

/**
 * Where `installed` sits relative to `range` (precedence over ALL versions,
 * prereleases included):
 *  - `in`    — satisfies (see {@link satisfiesRange});
 *  - `above` — higher than every version the range admits (never downgrade);
 *  - `below` — lower than the lowest version the range admits (safe upgrade);
 *  - `prerelease-inside` — a prerelease whose core is inside the range but the
 *    range does not opt into it (D10 state P): the range's best stable may be
 *    lower OR higher, so it cannot be replaced without a registry lookup;
 *  - `gap`   — stable, not satisfying, between `||` sets (npm picks a higher one).
 * `undefined` when the range or the version cannot be judged.
 * (Default-flag `gtr`/`ltr` are both true for `0.4.8-dev.1` vs `^0.4.7`, so they
 * are not used for the prerelease case.)
 */
export type RangePosition = 'in' | 'above' | 'below' | 'prerelease-inside' | 'gap';

export function rangePosition(installed: string, range: string): RangePosition | undefined {
  if (semver.valid(installed) === null) return undefined;
  const sat = satisfiesRange(installed, range);
  if (sat === undefined) return undefined;
  if (sat) return 'in';
  if (isAnyRange(range)) return 'prerelease-inside'; // prerelease vs "any stable"
  // Upper bounds (`<0.5.0-0`) are identical with includePrerelease, so this is a
  // pure precedence check against the range's ceiling.
  if (semver.gtr(installed, range, { includePrerelease: true })) return 'above';
  const min = semver.minVersion(range);
  if (min && semver.lt(installed, min)) return 'below';
  return semver.prerelease(installed) !== null ? 'prerelease-inside' : 'gap';
}

/** Does the range itself opt into prereleases (e.g. `^0.9.0-dev.0`)? */
function rangeMentionsPrerelease(range: string): boolean {
  return /\d+\.\d+\.\d+-[0-9A-Za-z]/.test(range);
}

/**
 * Risk markers for replacing `installed` with whatever npm resolves for `range`:
 * - `downgrade`: installed is ABOVE the whole range (npm would go backwards);
 * - `prerelease-to-stable`: installed is a prerelease and the range does not
 *   opt into prereleases (npm would replace the dev build with a stable one).
 */
export function changeWarnings(installed: string, range: string): DepWarning[] {
  const warnings: DepWarning[] = [];
  if (semver.valid(installed) === null || isAnyRange(range)) {
    return warnings;
  }
  if (rangePosition(installed, range) === 'above') warnings.push('downgrade');
  if (semver.prerelease(installed) !== null && !rangeMentionsPrerelease(range)) {
    warnings.push('prerelease-to-stable');
  }
  return warnings;
}

/**
 * Decide the action for ONE dependency. Pure.
 *
 *   skip-dep      -> skip
 *   none          -> skip
 *   absent        -> install (every mode except none)
 *   all           -> change  (unconditional reinstall, old behavior)
 *   missing       -> keep    (any installed version, even out of range)
 *   satisfied     -> keep when installed satisfies range (D2 semantics); keep
 *                    (NO downgrade, `aboveRange`) when above the range; keep
 *                    (`prereleaseKept`) for a prerelease inside the range core;
 *                    change when below the range (P keep is TEMP(D10))
 */
export function decideDep(
  dep: DeclaredDep,
  installed: string | undefined,
  mode: DepsMode,
  skipDeps: ReadonlySet<string> = new Set()
): DepPlanEntry {
  const base = { name: dep.name, range: dep.range, kind: dep.kind, installed };
  const skipped = skipDeps.has(dep.name) || (dep.aliases ?? []).some((a) => skipDeps.has(a));
  if (skipped) return { ...base, action: 'skip', reason: 'skip (--skip-dep)' };
  if (mode === 'none') return { ...base, action: 'skip', reason: 'skip (--deps none)' };
  if (installed === undefined) return { ...base, action: 'install', reason: 'install' };

  if (mode === 'missing') {
    const sat = satisfiesRange(installed, dep.range);
    return {
      ...base,
      action: 'keep',
      reason: sat === false ? 'keep (out of range, --deps missing)' : 'keep (installed)',
    };
  }

  if (mode === 'satisfied') {
    const pos = rangePosition(installed, dep.range);
    if (pos === 'in') return { ...base, action: 'keep', reason: 'keep (satisfies)' };
    if (pos === undefined) {
      // Non-semver spec (dist-tag, URL, ...) or unparseable installed version:
      // cannot verify -> reinstall (old behavior).
      return { ...base, action: 'change', reason: `CHANGE (unverifiable spec '${dep.range}')` };
    }
    // D10 ② (official): installed ABOVE the range -> keep, never downgrade under
    // the default mode (qa-mgr: ^0.4.6 pulled git-nested 0.5.0 -> 0.4.7). The
    // caller warns with the kit + range; an explicit downgrade is `--deps all`.
    // (dep-plan.ts as a whole moves to the distkit common package later — D10.)
    if (pos === 'above') {
      return {
        ...base,
        action: 'keep',
        reason: 'keep (newer than range — no downgrade; --deps all to force)',
        aboveRange: true,
      };
    }
    // D10 state P: a prerelease the range does not opt into. Not "satisfied"
    // (D2), but replacing it with `npm install -g <range>` may DOWNGRADE (the
    // highest stable in range can be below it) — skit has no registry guard
    // yet (D10 B-stage), so keep it and warn.
    if (pos === 'prerelease-inside') {
      return {
        ...base,
        action: 'keep',
        reason: 'keep (prerelease not in range — not replaced; --deps all to force)',
        prereleaseKept: true,
      };
    }
    // below / gap: every candidate npm can pick is higher -> upgrade.
    const warnings = changeWarnings(installed, dep.range);
    return {
      ...base,
      action: 'change',
      reason: `CHANGE ${installed} → ${dep.range}`,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  // mode === 'all': unconditional reinstall.
  const warnings = changeWarnings(installed, dep.range);
  return {
    ...base,
    action: 'change',
    reason: `CHANGE reinstall (--deps all)`,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** Plan every declared dependency. Pure given `lookup`. */
export function planDeps(
  deps: DeclaredDep[],
  opts: {
    mode: DepsMode;
    skipDeps?: Iterable<string>;
    lookup: (name: string) => string | undefined;
  }
): DepPlanEntry[] {
  const skip = new Set(opts.skipDeps ?? []);
  // Detection runs in every mode (incl. none / skipped deps) so the plan shows
  // the truth; it costs one cached `npm root -g` + fs reads.
  return deps.map((d) => decideDep(d, safeLookup(opts.lookup, d.name), opts.mode, skip));
}

function safeLookup(lookup: (name: string) => string | undefined, name: string): string | undefined {
  try {
    return lookup(name);
  } catch {
    return undefined;
  }
}

/** Entries the installer must act on (install or change). */
export function needsInstall(entry: DepPlanEntry): boolean {
  return entry.action === 'install' || entry.action === 'change';
}

/** True for a `change` that carries a downgrade / prerelease→stable risk. */
export function isRiskyChange(entry: DepPlanEntry): boolean {
  return entry.action === 'change' && (entry.warnings?.length ?? 0) > 0;
}

/** Turn a declined risky change into a skip (keeps the installed version). */
export function declineChange(entry: DepPlanEntry): DepPlanEntry {
  return {
    ...entry,
    action: 'skip',
    reason: `skip (declined; keeping ${entry.installed ?? 'installed'})`,
  };
}

/**
 * Annotate `keep` entries with the newest in-range version from the registry
 * when it is newer than the installed one. Network — call only for dry-run.
 * `resolveMax` returns the highest version satisfying the range (or null);
 * lookup failures are ignored (annotation is best-effort).
 */
export async function annotateNewerInRange(
  plan: DepPlanEntry[],
  resolveMax: (name: string, range: string) => Promise<string | null | undefined>
): Promise<DepPlanEntry[]> {
  return Promise.all(
    plan.map(async (entry) => {
      if (entry.action !== 'keep' || !entry.installed || semver.valid(entry.installed) === null) {
        return entry;
      }
      try {
        const max = await resolveMax(entry.name, isAnyRange(entry.range) ? 'latest' : entry.range);
        if (max && semver.valid(max) && semver.gt(max, entry.installed)) {
          return { ...entry, newerInRange: max };
        }
      } catch {
        // best-effort
      }
      return entry;
    })
  );
}

const WARNING_TEXT: Record<DepWarning, string> = {
  downgrade: 'downgrade',
  'prerelease-to-stable': 'prerelease → stable',
};

const ACTION_MARK: Record<DepAction, string> = { keep: '=', install: '+', change: '~', skip: '-' };

/**
 * Render the plan as plain text lines (no colors; the CLI may colorize).
 * Header + one aligned row per dep + a hint line per risky change.
 */
export function formatDepPlan(plan: DepPlanEntry[], mode: DepsMode): string[] {
  if (plan.length === 0) return [];
  const nameW = Math.max(...plan.map((e) => e.name.length));
  const instW = Math.max(...plan.map((e) => (e.installed ?? '(absent)').length));
  const rangeW = Math.max(...plan.map((e) => e.range.length));
  const lines = [`global deps (mode: ${mode}):`];
  for (const e of plan) {
    let reason = e.reason;
    if (e.newerInRange) reason += ` (newer in range: ${e.newerInRange} — use --deps all)`;
    if (e.warnings && e.warnings.length > 0) {
      reason += `  ⚠ ${e.warnings.map((w) => WARNING_TEXT[w]).join(', ')}`;
    }
    const kind = e.kind === 'cli' ? ' [cli]' : '';
    lines.push(
      `  ${ACTION_MARK[e.action]} ${e.name.padEnd(nameW)}  ${(e.installed ?? '(absent)').padEnd(instW)}  ` +
        `${e.range.padEnd(rangeW)}  ${reason}${kind}`
    );
  }
  for (const e of plan.filter(isRiskyChange)) {
    lines.push(
      `  ⚠ ${e.name}: ${e.installed} would be replaced by ${e.range} — ` +
        `use --deps missing or --skip-dep ${e.name} to keep it`
    );
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Detection IO: one cached `npm root -g` + fs reads.
// ---------------------------------------------------------------------------

let cachedGlobalRoot: string | null | undefined;

/** @internal Reset the cached `npm root -g` (test-only). */
export function resetGlobalRootCache(): void {
  cachedGlobalRoot = undefined;
}

/** `npm root -g`, spawned at most once per process; null when unavailable. */
export function getGlobalNpmRoot(): string | null {
  if (cachedGlobalRoot !== undefined) return cachedGlobalRoot;
  try {
    const out = execSync('npm root -g', { stdio: 'pipe', encoding: 'utf-8' });
    const root = typeof out === 'string' ? out.trim() : '';
    cachedGlobalRoot = root.length > 0 ? root : null;
  } catch {
    cachedGlobalRoot = null;
  }
  return cachedGlobalRoot;
}

/** Read `<root>/<name>/package.json` version; undefined when absent/unreadable. */
export function readInstalledVersion(root: string, name: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(root, name, 'package.json'), 'utf-8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build an installed-version lookup over the global npm root. When the root
 * cannot be determined every dep reads as absent (=> install, the old behavior).
 */
export function createGlobalVersionLookup(root?: string | null): (name: string) => string | undefined {
  let resolved: string | null | undefined = root;
  return (name: string) => {
    if (resolved === undefined) resolved = getGlobalNpmRoot();
    if (!resolved) return undefined;
    return readInstalledVersion(resolved, name);
  };
}
