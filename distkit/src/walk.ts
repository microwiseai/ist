/**
 * ============================================================================
 *  GENERIC TRANSITIVE-CLOSURE WALKER (W10-1b, ADR 0002 "distkit resolve" step).
 * ============================================================================
 *
 * distkit OWNS the closure algorithm; ecosystems are INJECTED as
 * {@link EcosystemAdapter}s (npm/pypi/java/… are equal — no privileged path).
 * This is the Part-B "generic transitive walker" skeleton: version-scheme-neutral
 * BFS that drives the injected adapters (parseDependencies → resolveVersion →
 * fetchDependencies) and emits a flat, deterministic {@link ResolvedPackageInput}[]
 * ready for {@link writeLock}.
 *
 * ★ Phase-1 SCOPE: the walker is REAL and usable with ANY injected adapter
 *   (including test stubs). The REAL network adapters (npm registry / PyPI JSON
 *   API) are Phase-2 and live under `./adapters`; this file performs NO network
 *   or fs I/O itself — all I/O is delegated to the injected adapter methods.
 *
 * ★ DETERMINISM (ADR 0002 §D4 "2회 실행 동일 바이트"): the emitted array is a pure
 *   function of the closure graph, INDEPENDENT of traversal timing:
 *     - the queue is drained sequentially in a stable (sorted) enqueue order,
 *     - each node's decoration (installer/source/url/tier/…) is a pure function
 *       of its identity + ecosystem + the injected intent (never of visit order),
 *     - the output is sorted by `name@version`, and `requestedBy` is deduped+sorted.
 *   {@link writeLock} then re-sorts/dedupes, so determinism is doubly guaranteed.
 *
 * ★ CYCLE-SAFE + DEDUP: a node (keyed by `name@version`) is expanded EXACTLY once;
 *   a re-encounter only merges the new parent into `requestedBy` (multi-parent
 *   diamond) and never re-expands — so an A→B→A cycle terminates.
 */
import { ECOSYSTEM_INSTALLER } from './routing-matrix.js';
import type {
  AccessTier,
  DependencySource,
  Ecosystem,
  InstallTarget,
  Installer,
} from '@microwiseai/distkit-schema';
import type {
  ClosureRoot,
  DeclaredDep,
  EcosystemAdapterRegistry,
  ClosureWalkOptions,
} from './closure.js';
import type { ResolvedPackageInput } from './types.js';

/** The default ecosystem key when a root/dep omits its own (C4 — default, not privilege). */
const DEFAULT_ECOSYSTEM: Ecosystem = 'npm';

/** Fail-loud: no adapter registered for an ecosystem the closure needs. */
export class AdapterMissingError extends Error {
  readonly code = 'ADAPTER_MISSING' as const;
  constructor(ecosystem: string, available: readonly string[]) {
    super(
      `walkClosure: no EcosystemAdapter registered for ecosystem "${ecosystem}" ` +
        `(available: ${available.length ? available.join(', ') : '<none>'}). ` +
        `Register an adapter for it before walking a closure that needs it.`,
    );
    this.name = 'AdapterMissingError';
    Object.setPrototypeOf(this, AdapterMissingError.prototype);
  }
}

/**
 * A resolved closure node handed to {@link NodeIntentFn}. Pure identity + the
 * facts the walker knows; the intent hook decorates it with routing/source.
 */
export interface WalkNode {
  name: string;
  /** exact version resolved by the adapter (opaque string — scheme-neutral). */
  version: string;
  /** the ecosystem this node resolved into (drives installer default). */
  ecosystem: Ecosystem;
  /** true iff the node is a DIRECT dependency of some root (depth 1). */
  isDirect: boolean;
}

/**
 * Routing/install INTENT for one node, injected by the caller (the N3 resolve
 * pipeline supplies a manifest-aware one). Every field except `source` is
 * optional and falls back to a deterministic default.
 */
export interface NodeIntent {
  /** consumer-side origin axis fed to writeLock's ResolveFromFn. */
  source: DependencySource;
  /** routing hint: scope→group (forced null for public origins by writeLock). */
  group?: string | null;
  /** routing hint: registry url (required by writeLock for non-public origins). */
  url?: string;
  /**
   * authored numeric GitLab group id (ADR0005 §A) — the OFFLINE numeric
   * authority from a matching PackageOrigin; propagated to LockEntry.gitlabGroupId.
   */
  gitlabGroupId?: number;
  /** override the ecosystem-default installer. */
  installer?: Installer;
  /** override the walk-default install target. */
  installTarget?: InstallTarget;
  /** override the walk-default observed access tier. */
  accessTier?: AccessTier;
}

/** Derives {@link NodeIntent} for a node. Pure — MUST NOT depend on visit order. */
export type NodeIntentFn = (node: WalkNode) => NodeIntent;

/** Walk defaults + the injected intent hook (extends the W4 {@link ClosureWalkOptions}). */
export interface WalkOptions extends ClosureWalkOptions {
  /**
   * Per-node routing/source intent. Omitted ⇒ every node is `source: 'native'`
   * (W7 neutral archetype) with no group/url — a self-contained default that
   * routes native-registry public packages. The N3 pipeline injects a
   * manifest-driven implementation.
   */
  deriveIntent?: NodeIntentFn;
  /** default install target for emitted entries. Default `'cli-global'`. */
  defaultInstallTarget?: InstallTarget;
  /** default observed access tier for emitted entries. Default `'public'`. */
  defaultAccessTier?: AccessTier;
}

/** Default intent: native public origin, no routing overrides. */
const DEFAULT_INTENT: NodeIntentFn = () => ({ source: 'native' });

/** Stable sort key for a declared dep (name, then spec) — deterministic enqueue order. */
function depOrder(a: DeclaredDep, b: DeclaredDep): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.spec < b.spec ? -1 : a.spec > b.spec ? 1 : 0;
}

/** Internal accumulator per unique (name, version). */
interface WalkNodeAcc {
  name: string;
  version: string;
  ecosystem: Ecosystem;
  isDirect: boolean;
  requestedBy: Set<string>;
}

/** A BFS frame: a declared dep awaiting resolution + its provenance. */
interface Frame {
  dep: DeclaredDep;
  parentName: string;
  depth: number;
  /** ecosystem to inherit when the dep omits its own (the declaring adapter's). */
  defaultEcosystem: Ecosystem;
}

/**
 * Walk the transitive closure of `roots` using the injected `adapters`, returning
 * a deterministic {@link ResolvedPackageInput}[] (roots themselves are NOT emitted
 * — the lock is the closure of their dependencies).
 *
 * Algorithm (BFS, sequential for determinism):
 *   1. For each root (sorted by name), `adapter.parseDependencies(root.manifest)`
 *      → its DIRECT deps (depth 1), enqueued in sorted order.
 *   2. Drain the queue: for each dep, `adapter.resolveVersion(name, spec)` → exact
 *      version; key = `name@version`. First encounter creates a node and expands
 *      it via `adapter.fetchDependencies` (unless `maxDepth` reached); a repeat
 *      encounter only merges the parent into `requestedBy` (dedup) and never
 *      re-expands (cycle-safe).
 *   3. Emit each node, decorated by the pure {@link NodeIntentFn}, sorted by key.
 *
 * @throws {AdapterMissingError} if a needed ecosystem has no adapter.
 * @throws whatever an adapter throws for a NON-optional dep (fail-loud); an
 *         `optional` dep whose `resolveVersion` rejects is skipped.
 */
export async function walkClosure(
  roots: readonly ClosureRoot[],
  adapters: EcosystemAdapterRegistry,
  opts: WalkOptions = {},
): Promise<ResolvedPackageInput[]> {
  const deriveIntent = opts.deriveIntent ?? DEFAULT_INTENT;
  const includeDev = opts.includeDev ?? false;
  const maxDepth = opts.maxDepth ?? Number.POSITIVE_INFINITY;
  const defaultInstallTarget = opts.defaultInstallTarget ?? 'cli-global';
  const defaultAccessTier = opts.defaultAccessTier ?? 'public';

  const adapterFor = (ecosystem: Ecosystem) => {
    const adapter = adapters[ecosystem];
    if (adapter === undefined) throw new AdapterMissingError(ecosystem, Object.keys(adapters));
    return adapter;
  };

  const nodes = new Map<string, WalkNodeAcc>();
  const queue: Frame[] = [];

  // (1) Seed the queue with each root's direct dependencies (roots sorted for
  // deterministic enqueue order; roots are not emitted as entries themselves).
  const sortedRoots = [...roots].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const root of sortedRoots) {
    const rootEcosystem = root.ecosystem ?? DEFAULT_ECOSYSTEM;
    const adapter = adapterFor(rootEcosystem);
    const declared = [...adapter.parseDependencies(root.manifest)].sort(depOrder);
    for (const dep of declared) {
      queue.push({ dep, parentName: root.name, depth: 1, defaultEcosystem: rootEcosystem });
    }
  }

  // (2) BFS drain — sequential awaits keep resolution order stable.
  while (queue.length > 0) {
    const frame = queue.shift() as Frame;
    const { dep } = frame;

    if (dep.dev === true && !includeDev) continue;

    const ecosystem = dep.ecosystem ?? frame.defaultEcosystem; // C4 inherit
    const adapter = adapterFor(ecosystem);

    let version: string;
    try {
      version = await adapter.resolveVersion(dep.name, dep.spec);
    } catch (err) {
      if (dep.optional === true) continue; // optional miss tolerated
      throw err; // fail-loud for a required dep
    }

    const key = `${dep.name}@${version}`;
    const existing = nodes.get(key);
    if (existing !== undefined) {
      // Dedup / multi-parent diamond: merge the parent, do NOT re-expand (cycle-safe).
      existing.requestedBy.add(frame.parentName);
      if (frame.depth === 1) existing.isDirect = true; // reached directly from some root
      continue;
    }

    const node: WalkNodeAcc = {
      name: dep.name,
      version,
      ecosystem,
      isDirect: frame.depth === 1,
      requestedBy: new Set([frame.parentName]),
    };
    nodes.set(key, node);

    // Expand transitively unless the depth cap is reached.
    if (frame.depth < maxDepth) {
      const children = [...(await adapter.fetchDependencies(dep.name, version))].sort(depOrder);
      for (const child of children) {
        queue.push({
          dep: child,
          parentName: dep.name,
          depth: frame.depth + 1,
          defaultEcosystem: ecosystem,
        });
      }
    }
  }

  // (3) Emit — sorted by key; decoration is a pure function of node + intent.
  const emitted: ResolvedPackageInput[] = [];
  for (const key of [...nodes.keys()].sort()) {
    const node = nodes.get(key) as WalkNodeAcc;
    const intent = deriveIntent({
      name: node.name,
      version: node.version,
      ecosystem: node.ecosystem,
      isDirect: node.isDirect,
    });

    const installer = intent.installer ?? ECOSYSTEM_INSTALLER.get(node.ecosystem);
    if (installer === undefined) {
      throw new Error(
        `walkClosure: no installer for ecosystem "${node.ecosystem}" of "${node.name}" — ` +
          `register it in ECOSYSTEM_INSTALLER or supply intent.installer.`,
      );
    }

    emitted.push({
      name: node.name,
      version: node.version,
      installer,
      source: intent.source,
      group: intent.group,
      url: intent.url,
      gitlabGroupId: intent.gitlabGroupId,
      installTarget: intent.installTarget ?? defaultInstallTarget,
      accessTier: intent.accessTier ?? defaultAccessTier,
      isDirect: node.isDirect,
      // A node never lists itself (self-cycle guard); deduped + sorted (writeLock
      // re-normalizes too, but keep the walker output self-consistent).
      requestedBy: [...node.requestedBy].filter((p) => p !== node.name).sort(),
    });
  }
  return emitted;
}
