/**
 * ============================================================================
 *  INSTALLED-CLOSURE RESOLVE (ADR0005 P2 / D-2.2) — package-lock.json → LockfileV2.
 * ============================================================================
 *
 * A `package-lock.json` (`packages{}`, npm lockfileVersion 2/3) is ALREADY a
 * fully-resolved closure: exact versions + declared dep edges are in hand. So we
 * read it DIRECTLY into a {@link LockfileV2} rather than re-walking it through a
 * registry adapter (`walkClosure` would re-run `resolveVersion`/`fetchDependencies`
 * = redundant network for data npm already computed, and would need a live GitLab
 * adapter to reproduce it). ADR §B-2 recommendation: a NEW pure entry.
 *
 * ★ PURE + DETERMINISTIC when `enrich` is absent: no network, no fs — a pure
 *   function of (packageLock, manifest, opts). ASYNC only when a {@link GitLabEnrichFn}
 *   is injected (the sole I/O path, and it lives in `./adapters`).
 * ★ Canonical: maps each node → {@link ResolvedPackageInput} → {@link writeLock},
 *   the SAME canonical path skit/snapshot use → byte-stable output.
 * ★ Boundary: this is a core `.` file — it accepts an injected `GitLabEnrichFn`
 *   (contract in ports.ts) but never imports the adapter impl.
 */
import { computeManifestDigest } from './serialize.js';
import { writeLock } from './writer.js';
import { defaultResolvedFrom } from './resolve.js';
import { scopeOf } from './resolver.js';
import { ECOSYSTEM_INSTALLER } from './routing-matrix.js';
import { resolvePackageOriginByIdentity } from '@microwiseai/distkit-schema';
import type { ResolvedPackageInput } from './types.js';
import type { GitLabEnrichFn } from './ports.js';
import type {
  AccessTier,
  DependencySource,
  DistkitManifest,
  Installer,
  InstallTarget,
  LockEntry,
  LockfileV2,
  ResolveFromFn,
} from '@microwiseai/distkit-schema';

/** One node of an npm `package-lock.json` `packages{}` map (only read fields typed). */
export interface PackageLockNode {
  /** exact resolved version. Absent on the root ("") and on `link` workspace entries. */
  version?: string;
  /** own package name (npm sets it on the root ""; else derived from the path key). */
  name?: string;
  /** declared production deps (name → spec). */
  dependencies?: Record<string, string>;
  /** declared optional deps (name → spec). */
  optionalDependencies?: Record<string, string>;
  /** declared dev deps (name → spec) — present on the root node. */
  devDependencies?: Record<string, string>;
  /** declared peer deps (name → spec). */
  peerDependencies?: Record<string, string>;
  /** npm flags this node as dev-only / optional-only in the resolved tree. */
  dev?: boolean;
  optional?: boolean;
  /** a workspace symlink (no real version to pin) — skipped. */
  link?: boolean;
  [key: string]: unknown;
}

/** The npm `package-lock.json` shape (lockfileVersion 2/3) we consume. */
export interface PackageLockJson {
  /** path → resolved node. "" is the root project; "node_modules/..." are deps. */
  packages: Record<string, PackageLockNode>;
  [key: string]: unknown;
}

/** Options for {@link resolveInstalledClosure}. */
export interface ResolveInstalledOptions {
  /**
   * `lock.generatedFor` ("@target@version"). Omitted ⇒ derived from `manifest.target`
   * + the root ("") node's version; required if that cannot be derived.
   */
  generatedFor?: string;
  /** include dev-only nodes in the closure. Default false (prod-only, matches resolve.ts). */
  includeDev?: boolean;
  /** default install target for emitted entries. Default `'cli-global'`. */
  defaultInstallTarget?: InstallTarget;
  /**
   * Fallback observed tier when `manifest.accessTier` is absent. Default `'public'`.
   * When `manifest.accessTier` IS set it becomes the default for emitted entries.
   * A per-node `enrich` result (visibility→accessTier) overrides this for that node.
   */
  defaultAccessTier?: AccessTier;
  /** override the default source→resolvedFrom mapping (see {@link defaultResolvedFrom}). */
  resolveFrom?: ResolveFromFn;
  /**
   * OPTIONAL resolve-time GitLab enrich (visibility→accessTier + numeric
   * `gitlabGroupId`, §A). When injected, resolution becomes ASYNC (the port does
   * network I/O). When absent, resolution is pure/sync and byte-identical to the
   * pre-enrich shape (no `gitlabGroupId` key emitted).
   */
  enrich?: GitLabEnrichFn;
}

/** npm package-lock is inherently the npm ecosystem — installer derived by data. */
const NPM_INSTALLER: Installer = ECOSYSTEM_INSTALLER.get('npm') ?? 'npm';

/** Derive a package name from a `packages{}` path key (segment after the last `node_modules/`). */
function nameFromPath(path: string): string {
  const idx = path.lastIndexOf('node_modules/');
  return idx === -1 ? path : path.slice(idx + 'node_modules/'.length);
}

/** The declared dependency NAMES of a node (prod + optional, plus dev/peer when included). */
function declaredDepNames(node: PackageLockNode, includeDev: boolean): string[] {
  const names = new Set<string>();
  for (const k of Object.keys(node.dependencies ?? {})) names.add(k);
  for (const k of Object.keys(node.optionalDependencies ?? {})) names.add(k);
  if (includeDev) {
    for (const k of Object.keys(node.devDependencies ?? {})) names.add(k);
    for (const k of Object.keys(node.peerDependencies ?? {})) names.add(k);
  }
  return [...names];
}

/** A collected closure node (pre-decoration). */
interface ClosureNode {
  name: string;
  version: string;
  isDirect: boolean;
  requestedBy: string[];
}

/**
 * Resolve an already-installed npm `package-lock.json` (a fully-resolved closure)
 * ⋈ authored manifest INTENT → a deterministic {@link LockfileV2}. PURE/sync when
 * `opts.enrich` is absent; async (network) only when an enrich is injected.
 *
 * Per emitted node:
 *   - `source`/`group`/`url` ← the SAME manifest join resolve.ts uses
 *     (`resolvePackageOriginByIdentity` by (scope, name) / neutral name).
 *   - `installer` ← npm (the package-lock's ecosystem), by ECOSYSTEM_INSTALLER data.
 *   - `accessTier` ← `manifest.accessTier` (default) unless `enrich` overrides it.
 *   - `requestedBy` ← every node (incl. the root "") that DECLARES this name; the
 *     root contributes the target name. (Name-based provenance: deterministic and
 *     sufficient for the lock; precise path-nesting attribution is out of scope.)
 *
 * @throws if the closure is empty, a non-link node lacks a version, or
 *   `generatedFor` cannot be derived (fail-loud — never a silent empty lock).
 */
export function resolveInstalledClosure(
  packageLock: PackageLockJson,
  manifest: DistkitManifest,
  opts: ResolveInstalledOptions = {},
): LockfileV2 | Promise<LockfileV2> {
  const includeDev = opts.includeDev ?? false;
  const installTarget = opts.defaultInstallTarget ?? 'cli-global';
  const defaultTier = manifest.accessTier ?? opts.defaultAccessTier ?? 'public';
  const resolveFrom: ResolveFromFn =
    opts.resolveFrom ?? ((_name, source: DependencySource) => defaultResolvedFrom(source, 'npm'));

  const pkgs = packageLock.packages ?? {};
  const rootNode = pkgs[''] ?? {};
  const rootName = rootNode.name ?? deriveNameFromTarget(manifest.target);

  // Root direct-dep name set (drives isDirect).
  const rootDirect = new Set(declaredDepNames(rootNode, includeDev));

  // requestedBy: for every declaring node (incl. root ""), attribute its declared
  // dep names to that node's name (root → the target name).
  const requestedByName = new Map<string, Set<string>>();
  const addRequester = (dep: string, by: string): void => {
    let set = requestedByName.get(dep);
    if (!set) requestedByName.set(dep, (set = new Set()));
    set.add(by);
  };
  for (const [path, node] of Object.entries(pkgs)) {
    if (node.link === true) continue;
    const declarerName = path === '' ? rootName : node.name ?? nameFromPath(path);
    for (const dep of declaredDepNames(node, includeDev)) addRequester(dep, declarerName);
  }

  // Collect the closure nodes (skip root "" and link workspaces; honor includeDev).
  const nodes: ClosureNode[] = [];
  for (const [path, node] of Object.entries(pkgs)) {
    if (path === '' || node.link === true) continue;
    if (node.dev === true && !includeDev) continue;
    const name = node.name ?? nameFromPath(path);
    const version = node.version;
    if (typeof version !== 'string' || version.length === 0) {
      throw new Error(
        `resolveInstalledClosure: package-lock node "${path}" (name "${name}") has no resolved version — ` +
          `a package-lock is expected to be a fully-resolved closure.`,
      );
    }
    nodes.push({
      name,
      version,
      isDirect: rootDirect.has(name),
      requestedBy: [...(requestedByName.get(name) ?? [])],
    });
  }

  if (nodes.length === 0) {
    throw new Error(
      'resolveInstalledClosure: no packages resolved from the package-lock closure ' +
        `(${includeDev ? 'incl. dev' : 'prod-only'}) — refusing to emit an empty lock (fail-loud).`,
    );
  }

  const manifestDigest = computeManifestDigest(manifest as unknown as Record<string, unknown>);
  const generatedFor = opts.generatedFor ?? deriveGeneratedFor(manifest, rootNode);

  // Build the base lock from per-node inputs (optionally with enrich overrides).
  const build = (
    tierByKey?: Map<string, AccessTier>,
    groupIdByKey?: Map<string, number>,
  ): LockfileV2 => {
    const inputs: ResolvedPackageInput[] = nodes.map((n) => {
      const key = `${n.name}@${n.version}`;
      // AUTHORED (offline) numeric authority is carried on the input so writeLock
      // emits it directly onto the LockEntry — it does NOT depend on enrich.
      const { source, group, url, gitlabGroupId } = manifestNodeIntent(manifest, n.name);
      return {
        name: n.name,
        version: n.version,
        installer: NPM_INSTALLER,
        source,
        group,
        url,
        gitlabGroupId,
        installTarget,
        accessTier: tierByKey?.get(key) ?? defaultTier,
        isDirect: n.isDirect,
        requestedBy: n.requestedBy,
      };
    });

    const lock = writeLock(inputs, { generatedFor, manifestDigest, resolveFrom });

    if (groupIdByKey && groupIdByKey.size > 0) {
      const enriched: LockEntry[] = lock.packages.map((e) => {
        // ★ AUTHORED > ENRICH-PORT: an entry that already carries an authored
        // gitlabGroupId (emitted by writeLock) keeps it — the enrich-port value
        // never overrides the offline numeric authority.
        if (e.gitlabGroupId !== undefined) return e;
        const g = groupIdByKey.get(`${e.name}@${e.version}`);
        return g === undefined ? e : { ...e, gitlabGroupId: g };
      });
      return { ...lock, packages: enriched };
    }
    return lock;
  };

  if (!opts.enrich) return build();

  // Enrich injected ⇒ async: read visibility→accessTier + numeric groupId per node.
  const enrich = opts.enrich;
  return (async (): Promise<LockfileV2> => {
    const tierByKey = new Map<string, AccessTier>();
    const groupIdByKey = new Map<string, number>();
    for (const n of nodes) {
      const key = `${n.name}@${n.version}`;
      // Enrich EVERY node — accessTier enrichment (visibility) is preserved
      // byte-for-byte identically to the pre-§A behaviour (no port-skip). The
      // groupId axis is the ONLY thing §A changes: the port's groupId is still
      // collected here, but build() PREFERS an authored gitlabGroupId over it
      // (★ authored > port-groupId), so the port value is used only when the
      // manifest did not author one.
      const res = await enrich(n.name, n.version);
      if (res.accessTier !== undefined) tierByKey.set(key, res.accessTier);
      if (typeof res.groupId === 'number') groupIdByKey.set(key, res.groupId);
    }
    return build(tierByKey, groupIdByKey);
  })();
}

/**
 * Per-node routing/source intent from the manifest (pure) — the SAME join
 * resolve.ts's private `manifestNodeIntent` performs (kept in sync).
 */
function manifestNodeIntent(
  manifest: DistkitManifest,
  name: string,
): { source: DependencySource; group?: string | null; url?: string; gitlabGroupId?: number } {
  const scope = scopeOf(name);
  const identityName = scope === null ? name : name.slice(scope.length + 1);

  const origin = (manifest.packageOrigins ?? []).find((o) =>
    scope === null
      ? o.scope === undefined && o.name === identityName
      : o.scope === scope && o.name === identityName,
  );
  const source: DependencySource = origin?.resolvedFromIntent ?? 'native';

  const routing = resolvePackageOriginByIdentity(
    scope ?? undefined,
    identityName,
    manifest.registry,
    manifest.packageOrigins,
  );
  // ADR0005 §A: surface the AUTHORED numeric gitlabGroupId (offline authority) so
  // the installed path can PREFER it over the enrich port's groupId (tier still enriches).
  return { source, group: routing?.group, url: routing?.url, gitlabGroupId: routing?.gitlabGroupId };
}

/** "@scope/name@1.2.3" — derive generatedFor from manifest.target + the root version. */
function deriveGeneratedFor(manifest: DistkitManifest, rootNode: PackageLockNode): string {
  const version = rootNode.version;
  if (typeof version !== 'string' || version.length === 0) {
    throw new Error(
      'resolveInstalledClosure: cannot derive generatedFor — the package-lock root ("") node has no ' +
        'version. Pass opts.generatedFor explicitly.',
    );
  }
  return `${manifest.target}@${version}`;
}

/** The bare package name of a "@scope/name" (or plain name) manifest target — for the root requester label. */
function deriveNameFromTarget(target: string): string {
  return target;
}
