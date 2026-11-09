/**
 * Lock v2 writer — deterministic re-install artifact producer.
 *
 * Given a consumer's resolved closure (direct + transitive) and an injected
 * ResolveFromFn, produce a canonical LockfileV2. All normalization rules are
 * delegated to the shared SSOT helpers so every producer (snapshot, skit,
 * third-party) yields byte-identical output for identical inputs:
 *   - resolvedFrom   = resolveFrom(name, source)             [injected]
 *   - group/url      = resolveGroupAndUrl(...)               [npmjs-public rule]
 *   - requestedBy    = dedupeRequestedBy(...)                [sort + dedupe]
 *   - packages order = sortLockPackages(...)                 [total order]
 *
 * Two integrity rules the writer enforces itself (fail-loud, no laundering):
 *   1. a NON-PUBLIC origin (our-proxy / gitlab-direct / gitlab-pypi / any unknown
 *      adapter tail value) MUST carry a non-empty url — otherwise an uninstallable
 *      lock would slip past isLockfileV2. PUBLIC origins (npmjs-public,
 *      pypi-public) are exempt: `resolveGroupAndUrl` forces their canonical
 *      group=null + registry url (the reader-side `isLockEntry` invariant is
 *      symmetric), so an omitted input.url is fine.
 *   2. the same (name, version) may appear across multiple inputs (multi-parent
 *      transitive), but only requestedBy may differ; those inputs are MERGED
 *      into one entry (requestedBy = union). Any other identity-field conflict
 *      is an ambiguous resolution -> throw.
 */
import {
  LOCKFILE_VERSION,
  sortLockPackages,
  dedupeRequestedBy,
  resolveGroupAndUrl,
  isPublicOrigin,
} from '@microwiseai/distkit-schema';
import type { LockEntry, LockfileV2 } from '@microwiseai/distkit-schema';
import type { ResolvedPackageInput, WriteLockOptions } from './types.js';

/** Identity fields that MUST agree across inputs sharing a (name, version). */
const IDENTITY_FIELDS = [
  'installer',
  'resolvedFrom',
  'group',
  'url',
  'installTarget',
  'accessTier',
  'isDirect',
  // ADR0005 §A: an OPTIONAL identity field — two inputs for the same
  // (name, version) that BOTH author a numeric gitlabGroupId must agree
  // (fail-loud on divergent offline authority). Compared present-only (see the
  // merge loop): a present/absent pair is NOT a conflict (additive, no regression).
  'gitlabGroupId',
] as const;

/**
 * Build a canonical, deterministic LockfileV2 from resolved package inputs.
 *
 * Determinism: identical `inputs` (in any order) + identical `opts` always yield
 * a LockfileV2 that {@link serializeLock}s to a byte-identical string. Multiple
 * inputs for one (name, version) are merged, so input multiplicity/order never
 * leaks into the output.
 *
 * @param inputs the resolved closure (direct + transitive).
 * @param opts   generatedFor / manifestDigest / injected resolveFrom.
 * @throws if a non-npmjs origin lacks a url, or a (name, version) resolves
 *         ambiguously (identity fields disagree across inputs).
 */
export function writeLock(
  inputs: readonly ResolvedPackageInput[],
  opts: WriteLockOptions,
): LockfileV2 {
  const { generatedFor, manifestDigest, resolveFrom } = opts;

  // Merge inputs by (name, version): one LockEntry per key, requestedBy unioned.
  const byKey = new Map<string, { entry: LockEntry; requestedBy: string[] }>();

  for (const input of inputs) {
    const resolvedFrom = resolveFrom(input.name, input.source);

    // Origin handling, generalized for the OPEN ResolvedFrom union via the SSOT
    // `isPublicOrigin` predicate so no adapter value silently slips through.
    // Both landed public origins now have SYMMETRIC url/group invariants
    // (npmjs-public since v0.1.0, pypi-public since v0.2.2 = M2):
    //
    //  - PUBLIC origins (`npmjs-public`, `pypi-public`): resolveGroupAndUrl
    //    forces the canonical group=null + registry url (npmjs / PyPI simple),
    //    and the reader-side isLockEntry enforces the same — a mis-pinned public
    //    entry pointing at a private/proxy url is rejected. An omitted input.url
    //    is therefore fine (it is overridden). No GATE (pip-routing landed).
    //
    //  - all remaining origins (our-proxy / gitlab-direct / gitlab-pypi / any
    //    unknown adapter value from the open tail): require a non-empty url; no
    //    forced invariant. A missing url is a fail-loud error.
    if (!isPublicOrigin(resolvedFrom) && !input.url) {
      throw new Error(
        `writeLock: package "${input.name}" (resolvedFrom="${resolvedFrom}") — ` +
          `non-public origin requires a non-empty url.`,
      );
    }

    const { group, url } = resolveGroupAndUrl(
      resolvedFrom,
      input.group ?? null,
      // Neutral sentinel (W6): a PUBLIC origin has its url FORCED to that origin's
      // canonical registry by resolveGroupAndUrl (npmjs/pypi), so this argument is
      // ignored for them; a NON-public origin is guaranteed a non-empty url by the
      // check above. No ecosystem's registry url is privileged as a generic
      // fallback here (was: `?? NPMJS_PUBLIC_REGISTRY_URL` — npm-biased).
      input.url ?? '',
    );

    const entry: LockEntry = {
      name: input.name,
      version: input.version,
      installer: input.installer,
      resolvedFrom,
      group,
      url,
      installTarget: input.installTarget,
      accessTier: input.accessTier,
      isDirect: input.isDirect,
      requestedBy: [], // filled after merge
    };

    // ADR0005 §A: emit the AUTHORED numeric gitlabGroupId (offline authority)
    // when present. Additive present-key: an absent value contributes zero bytes
    // (stableKeyReplacer sorts only present keys), so pre-§A inputs are
    // byte-identical. DISTINCT from the routing `group` slug; never overrides it.
    if (input.gitlabGroupId !== undefined) {
      entry.gitlabGroupId = input.gitlabGroupId;
    }

    const key = `${input.name}@${input.version}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { entry, requestedBy: [...input.requestedBy] });
      continue;
    }

    // Rule 2: merge — identity fields must agree; only requestedBy accumulates.
    for (const field of IDENTITY_FIELDS) {
      const a = existing.entry[field];
      const b = entry[field];
      // Optional identity fields (e.g. §A gitlabGroupId) are compared PRESENT-ONLY:
      // a present/absent pair is not a conflict (additive — one input authored the
      // gid, another didn't). Required identity fields are never undefined, so this
      // guard is a no-op for them (behaviour unchanged).
      if (a === undefined || b === undefined) continue;
      if (a !== b) {
        throw new Error(
          `writeLock: ambiguous resolution for "${key}" — field "${field}" ` +
            `differs across inputs (${JSON.stringify(a)} vs ` +
            `${JSON.stringify(b)}). A (name, version) must resolve ` +
            `identically; only requestedBy may differ.`,
        );
      }
    }
    existing.requestedBy.push(...input.requestedBy);
  }

  const entries: LockEntry[] = [];
  for (const { entry, requestedBy } of byKey.values()) {
    entry.requestedBy = dedupeRequestedBy(requestedBy);
    entries.push(entry);
  }

  return {
    lockfileVersion: LOCKFILE_VERSION,
    generatedFor,
    manifestDigest,
    packages: sortLockPackages(entries),
  };
}
