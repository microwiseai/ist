/**
 * ============================================================================
 *  LEGACY LOCK MIGRATION (ADR0005 P2 / D-2.3) — pure codemod → LockfileV2.
 * ============================================================================
 *
 * Migrate a legacy `@mwd/lock` v1 `ResolvedLock` (or a distkit-legacy lock) into a
 * canonical {@link LockfileV2}, applying the ADR §A-1 field-mapping table and
 * SHEDDING the clone-lineage fields (`id` / `commitSha` / `ref` / `cloneUrl` /
 * `repoCoordinate` / `provenance` / `memberType`) that lock v2 does not carry
 * (L1 lock neutrality, owner-ratified). The output is re-emitted through
 * {@link writeLock} → {@link serializeLock} — the SAME canonical path skit/snapshot
 * use, so a migrated lock is byte-stable and reader-valid.
 *
 * INPUT SHAPES ACCEPTED (the install closure), in priority order:
 *   1. `members[]`  — a REAL `@mwd/lock` v1 `ResolvedLock` ({ lockVersion: 1,
 *      members: Member[], edges: [dependentId, dependencyId][] }). Members carry
 *      no registry url of their own — the npm install url for a private member is
 *      sourced from the top-level `source.registry` scope→url table (registry
 *      routing, NOT clone-lineage). `requestedBy` is recomposed from the top-level
 *      `edges` graph (nodes = Member.id) as parent NPM names.
 *   2. `packages[]` — a distkit-legacy lock: an array OR a name→entry record whose
 *      entries carry per-entry `url`/`registry` and per-entry `edges`/`requestedBy`
 *      (already NPM names). `members` wins when present.
 *
 * ★ PURE: no network, no fs — a deterministic function of (input, opts).
 * ★ Fail-loud: a legacy entry that maps to a non-public origin WITHOUT a url, or a
 *   lock with no derivable `generatedFor` / `manifestDigest`, throws (never a
 *   silently-degraded lock).
 *
 * §A-1 mapping table (v1 Member field → v2 LockEntry field):
 *   npmName                          → name
 *   version                          → version
 *   installer                        → installer   (unknown/adapter value → 'npm')
 *   gitlabGroup                      → group
 *   gitlabGroupId (number|null)      → gitlabGroupId?  (additive §A; null → omitted)
 *   visibility                       → accessTier  (public→public; private|unknown→authenticated)
 *   source.registry[scope].url       → url         (private/gitlab members; registry routing)
 *   edges (top-level, per-id)        → requestedBy (recomposed to parent NPM names)
 *   {id, commitSha, ref, cloneUrl, repoCoordinate, provenance, memberType} → SHED
 */
import { writeLock } from './writer.js';
import { defaultResolvedFrom } from './resolve.js';
import { isInstaller } from '@microwiseai/distkit-schema';
import type { ResolvedPackageInput } from './types.js';
import type {
  AccessTier,
  DependencySource,
  Installer,
  InstallTarget,
  LockEntry,
  LockfileV2,
  ResolveFromFn,
} from '@microwiseai/distkit-schema';

/** A legacy `@mwd/lock` v1 ResolvedLock OR a distkit-legacy lock (parsed object or JSON text). */
export type LegacyLockInput = unknown;

/** Options for {@link migrateLock}. */
export interface MigrateLockOptions {
  /**
   * The v2 `manifestDigest`. Legacy locks lack it → the caller supplies it (or
   * recomputes it via {@link computeManifestDigest} over the source manifest and
   * passes it here). Falls back to a `manifestDigest` already on the input; else
   * this is REQUIRED (fail-loud).
   */
  manifestDigest?: string;
  /** `generatedFor` ("@target@version"). Else derived from the legacy target + version. */
  generatedFor?: string;
  /** override the default source→resolvedFrom mapping (default {@link defaultResolvedFrom}, npm). */
  resolveFrom?: ResolveFromFn;
  /** default install target for entries lacking one. Default `'cli-global'`. */
  defaultInstallTarget?: InstallTarget;
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

/** §A visibility absorption: public→'public'; private|internal|other→'authenticated'. */
function visibilityToAccessTier(visibility: string): AccessTier {
  return visibility === 'public' ? 'public' : 'authenticated';
}

/**
 * Recompose a member's `requestedBy` (parent NPM names) from a v1 top-level edge
 * graph `[dependentId, dependencyId][]` (nodes = Member.id). A member is
 * requested-by every `dependentId` whose edge points AT this member's id; each
 * such id is resolved to its NPM name (v2 vocabulary). writeLock dedupes/sorts.
 */
function requestedByFromEdges(
  memberId: string | undefined,
  edges: ReadonlyArray<readonly [string, string]>,
  idToName: ReadonlyMap<string, string>,
): string[] {
  if (memberId === undefined) return [];
  const out: string[] = [];
  for (const [from, to] of edges) {
    if (to !== memberId) continue;
    const parent = idToName.get(from);
    if (parent !== undefined) out.push(parent);
  }
  return out;
}

/**
 * Migrate a legacy lock (`@mwd/lock` v1 / distkit-legacy) into a canonical
 * {@link LockfileV2}. Accepts an already-parsed object or a JSON string.
 *
 * @throws if the input is not a lock-shaped object, an entry lacks a name/version,
 *   `manifestDigest`/`generatedFor` cannot be resolved, or a non-public entry
 *   lacks a url (surfaced by writeLock — fail-loud).
 */
export function migrateLock(input: LegacyLockInput, opts: MigrateLockOptions = {}): LockfileV2 {
  const root = typeof input === 'string' ? (JSON.parse(input) as unknown) : input;
  const lock = asRecord(root);

  // Accept the install closure as `members` (real @mwd/lock v1 ResolvedLock) OR
  // `packages` (distkit-legacy), each an array or a name→entry record. `members`
  // wins when present — a v1 lock always carries it; `packages` is the legacy tail.
  const rawEntries = lock.members ?? lock.packages;
  const legacyEntries: Record<string, unknown>[] = Array.isArray(rawEntries)
    ? rawEntries.map(asRecord)
    : Object.values(asRecord(rawEntries)).map(asRecord);

  if (legacyEntries.length === 0) {
    throw new Error(
      'migrateLock: input has no packages/members to migrate — expected a legacy lock with a ' +
        'non-empty `members` (v1) or `packages` array/record (fail-loud, never an empty v2 lock).',
    );
  }

  // Registry-url table (scope → url) from a v1 `source.registry` RegistryMap
  // ({ "@scope": { group, url? } }). A v1 Member carries NO registry url of its
  // own (only a clone-lineage `repoCoordinate.cloneUrl`, which we SHED); the npm
  // install url for a private/gitlab member lives here, keyed by npm scope. This
  // is registry routing, NOT clone-lineage — sourcing it keeps L1 lock neutrality
  // while letting a real v1 private member migrate to a valid (non-public) v2 url.
  const registryUrlByScope = new Map<string, string>();
  for (const [scope, def] of Object.entries(asRecord(asRecord(lock.source).registry))) {
    const url = str(asRecord(def).url);
    if (url !== undefined) registryUrlByScope.set(scope, url);
  }
  const scopeOf = (name: string): string | undefined =>
    name.startsWith('@') && name.includes('/') ? name.slice(0, name.indexOf('/')) : undefined;

  // Top-level dependency graph (real v1): `edges: [dependentId, dependencyId][]`
  // keyed by Member.id (dot-identity). Build id→npmName so a member's `requestedBy`
  // can be recomposed as parent NPM names (the v2 vocabulary).
  const topEdges: Array<[string, string]> = Array.isArray(lock.edges)
    ? (lock.edges.filter(
        (x) => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'string',
      ) as Array<[string, string]>)
    : [];
  const idToName = new Map<string, string>();
  for (const e of legacyEntries) {
    const id = str(e.id);
    const npmName = str(e.npmName) ?? str(e.name);
    if (id !== undefined && npmName !== undefined) idToName.set(id, npmName);
  }

  const defaultInstallTarget = opts.defaultInstallTarget ?? 'cli-global';
  const resolveFrom: ResolveFromFn =
    opts.resolveFrom ?? ((_name, source: DependencySource) => defaultResolvedFrom(source, 'npm'));

  const inputs: ResolvedPackageInput[] = legacyEntries.map((e, i) => {
    const name = str(e.npmName) ?? str(e.name);
    const version = str(e.version);
    if (name === undefined || version === undefined) {
      throw new Error(
        `migrateLock: legacy entry #${i} is missing a name/version (npmName="${String(e.npmName)}", ` +
          `version="${String(e.version)}") — cannot migrate an unidentified package.`,
      );
    }

    // Routing: gitlabGroup→group; a carried/registry-sourced url marks a non-public origin.
    const group = str(e.gitlabGroup) ?? (e.group === null ? null : str(e.group) ?? null);
    const url = str(e.url) ?? str(e.registry) ?? registryUrlByScope.get(scopeOf(name) ?? '');
    // source: explicit, else derived — a url/registry OR gitlabGroup ⇒ 'gitlab'; else 'native'.
    const source: DependencySource =
      (str(e.source) as DependencySource | undefined) ??
      (url !== undefined || str(e.gitlabGroup) !== undefined ? 'gitlab' : 'native');

    // accessTier: explicit, else visibility absorption, else public.
    const accessTier: AccessTier =
      (str(e.accessTier) as AccessTier | undefined) ??
      (str(e.visibility) !== undefined ? visibilityToAccessTier(str(e.visibility)!) : 'public');

    // requestedBy: per-entry `edges`/`requestedBy` (distkit-legacy, already NPM
    // names) when present; else recomposed from the v1 top-level `edges` graph.
    const perEntry = e.edges ?? e.requestedBy;
    const requestedBy = Array.isArray(perEntry)
      ? perEntry.filter((x): x is string => typeof x === 'string')
      : requestedByFromEdges(str(e.id), topEdges, idToName);

    // installer: keep a core-known Installer; map any adapter/proxy value (e.g.
    // 'npm-proxy') OR a missing installer to the default 'npm' (else isLockEntry
    // would reject the migrated entry).
    const rawInstaller = str(e.installer);
    const installer: Installer =
      rawInstaller !== undefined && isInstaller(rawInstaller) ? rawInstaller : 'npm';

    return {
      name,
      version,
      installer,
      source,
      group,
      url,
      installTarget: (str(e.installTarget) as InstallTarget | undefined) ?? defaultInstallTarget,
      accessTier,
      isDirect: e.isDirect === true,
      requestedBy,
    };
  });

  const manifestDigest = opts.manifestDigest ?? str(lock.manifestDigest);
  if (manifestDigest === undefined) {
    throw new Error(
      'migrateLock: no manifestDigest — legacy locks lack it. Pass opts.manifestDigest (e.g. ' +
        'computeManifestDigest(manifest)) or provide one on the input.',
    );
  }

  const generatedFor = opts.generatedFor ?? str(lock.generatedFor) ?? deriveGeneratedFor(lock);

  const base = writeLock(inputs, { generatedFor, manifestDigest, resolveFrom });

  // Attach the additive §A gitlabGroupId where the legacy entry carried one.
  const groupIdByKey = new Map<string, number>();
  for (const e of legacyEntries) {
    const name = str(e.npmName) ?? str(e.name);
    const version = str(e.version);
    const gid = num(e.gitlabGroupId);
    if (name !== undefined && version !== undefined && gid !== undefined) {
      groupIdByKey.set(`${name}@${version}`, gid);
    }
  }
  if (groupIdByKey.size > 0) {
    const packages: LockEntry[] = base.packages.map((entry) => {
      const gid = groupIdByKey.get(`${entry.name}@${entry.version}`);
      return gid === undefined ? entry : { ...entry, gitlabGroupId: gid };
    });
    return { ...base, packages };
  }
  return base;
}

/** Derive `generatedFor` from a legacy lock's `target` + `version` fields. */
function deriveGeneratedFor(lock: Record<string, unknown>): string {
  const target = str(lock.target) ?? str(lock.name);
  const version = str(lock.version);
  if (target === undefined || version === undefined) {
    throw new Error(
      'migrateLock: cannot derive generatedFor — the legacy lock lacks a target/version pair. ' +
        'Pass opts.generatedFor explicitly.',
    );
  }
  return `${target}@${version}`;
}
