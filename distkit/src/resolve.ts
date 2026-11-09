/**
 * ============================================================================
 *  RESOLVE PIPELINE (N3, ADR 0002 "distkit resolve") — manifest ⋈ closure → lock.
 * ============================================================================
 *
 * The "distkit resolve" step of the two-tier model (ADR 0002 §2층 diagram):
 *
 *     (authored manifest INTENT) + (walked dependency CLOSURE)
 *        └─────────────────────── join ───────────────────────┘
 *                              ▼
 *                    generated LockfileV2  (manifestDigest-bound)
 *
 * It wires four Phase-1 pieces together:
 *   - N2 manifest read + {@link computeManifestDigest} (the manifest↔lock binding),
 *   - the W10-1b generic {@link walkClosure} (transitive closure via injected adapters),
 *   - the manifest's routing INTENT (registry / packageOrigins / resolvedFromIntent
 *     / accessTier) applied per package via the existing pure {@link resolveRoutingForPackage},
 *   - the existing deterministic {@link writeLock} (canonical LockfileV2 producer).
 *
 * ★ DETERMINISTIC (ADR 0002 §D4): every stage is a pure/deterministic function of
 *   its inputs (digest canonical, walk sorted, writeLock sorted/deduped), so the
 *   SAME (manifest, roots, adapters) always yields a byte-identical lock.
 *
 * ★ Phase-1 SCOPE: adapters are INJECTED (stubs in tests); the real network
 *   adapters are Phase-2. The join uses the manifest's target-level `accessTier`
 *   as the default OBSERVED tier for emitted entries — a documented skeleton
 *   simplification (per ADR 0002 §D6 the authoritative per-dep tier is each dep's
 *   OWN publisher declaration + license-mgr, wired in Phase-2), see below.
 */
import { computeManifestDigest } from './serialize.js';
import { writeLock } from './writer.js';
import { walkClosure } from './walk.js';
import type { NodeIntent, WalkNode } from './walk.js';
import { scopeOf } from './resolver.js';
import { resolvePackageOriginByIdentity } from '@microwiseai/distkit-schema';
import { readManifest } from './manifest.js';
import type { ClosureRoot, EcosystemAdapterRegistry } from './closure.js';
import type {
  AccessTier,
  DependencySource,
  DistkitManifest,
  Ecosystem,
  InstallTarget,
  LockfileV2,
  ResolvedFrom,
  ResolveFromFn,
} from '@microwiseai/distkit-schema';

/** Options for {@link resolveManifestToLock}. */
export interface ResolveManifestOptions {
  /**
   * The publishing target + exact version for `lock.generatedFor`, e.g.
   * "@ist/beta@0.1.4". Omitted ⇒ derived from the root whose name equals
   * `manifest.target` (its pinned version); if no such root exists, this is required.
   */
  generatedFor?: string;
  /** include dev/build dependencies in the closure. Default false (prod-only). */
  includeDev?: boolean;
  /** cap on transitive depth. Default: unbounded. */
  maxDepth?: number;
  /** default install target for emitted entries. Default `'cli-global'`. */
  defaultInstallTarget?: InstallTarget;
  /**
   * Fallback observed tier when `manifest.accessTier` is absent. Default
   * `'public'`. (When `manifest.accessTier` IS set it becomes the default for
   * emitted entries — see the module header simplification note.)
   */
  defaultAccessTier?: AccessTier;
  /**
   * Override the default source→resolvedFrom mapping (see
   * {@link defaultResolvedFrom}). A consumer that knows its own origin policy
   * (native scopes, proxy host, gitlab project) injects it here; the default is a
   * neutral, ecosystem-aware mapping suitable for the skeleton + tests.
   */
  resolveFrom?: ResolveFromFn;
}

/**
 * The neutral default source→`resolvedFrom` mapping. Maps the authored
 * {@link DependencySource} INTENT (native / proxy / gitlab) to a concrete
 * {@link ResolvedFrom}, ecosystem-aware for the native case (npm⇒npmjs-public,
 * pypi⇒pypi-public; npm is the C4 default, not a privilege). `proxy`⇒`our-proxy`,
 * `gitlab`⇒`gitlab-registry` (the 0.3.0 ecosystem-orthogonal origin).
 *
 * A consumer with a different origin policy injects `opts.resolveFrom` instead.
 */
export function defaultResolvedFrom(source: DependencySource, ecosystem: Ecosystem): ResolvedFrom {
  switch (source) {
    case 'native':
    case 'npm': // @deprecated alias of 'native' (W7)
      return ecosystem === 'pypi' ? 'pypi-public' : 'npmjs-public';
    case 'proxy':
      return 'our-proxy';
    case 'gitlab':
      return 'gitlab-registry';
    default:
      throw new Error(
        `resolveManifestToLock: cannot map DependencySource "${source}" to a resolvedFrom ` +
          `(known: native/npm, proxy, gitlab). Inject opts.resolveFrom for a custom origin.`,
      );
  }
}

/**
 * Resolve an authored {@link DistkitManifest} + a walked dependency closure into a
 * deterministic {@link LockfileV2}, digest-bound to the manifest.
 *
 * Join logic (per emitted closure node):
 *   - `source`  ← the matching `packageOrigins[].resolvedFromIntent` (by the
 *     node's identity: (scope, name) for npm, scope-less name otherwise), else
 *     `'native'` (W7 neutral default).
 *   - `group`/`url` ← `resolvePackageOriginByIdentity(scope?, name, registry,
 *     origins)` (the schema SSOT: per-package origin overrides the npm scope-map
 *     default; ecosystem-neutral names route by (group, name)). A node not routed
 *     by the manifest keeps native-public routing (no group/url) — writeLock
 *     forces the canonical public url for it.
 *   - `installer` ← the node's ecosystem default (ECOSYSTEM_INSTALLER, via the
 *     walker) — routing-matrix's data map, npm⇒npm / pypi⇒pip.
 *   - `accessTier` ← `manifest.accessTier` (target declaration) as the default
 *     observed tier (skeleton simplification; see header).
 *   - `resolvedFrom` ← `resolveFrom(name, source)` at writeLock time, using the
 *     node's ecosystem (default mapping unless `opts.resolveFrom` is injected).
 *
 * @throws whatever the walker/adapters throw (fail-loud), if a proxy/gitlab-intent
 *   package lacks a routed url (writeLock), or if `generatedFor` cannot be derived.
 */
export async function resolveManifestToLock(
  manifest: DistkitManifest,
  roots: readonly ClosureRoot[],
  adapters: EcosystemAdapterRegistry,
  opts: ResolveManifestOptions = {},
): Promise<LockfileV2> {
  // N2 binding: canonical digest over the manifest's logical content. This is the
  // SAME digest reader.verifyAgainstManifest recomputes to bind lock↔manifest.
  const manifestDigest = computeManifestDigest(manifest as unknown as Record<string, unknown>);

  // Capture each node's resolved ecosystem so the default ResolveFromFn (which
  // writeLock calls without an ecosystem arg) can map native→npmjs/pypi correctly.
  const ecosystemByName = new Map<string, Ecosystem>();

  const deriveIntent = (node: WalkNode): NodeIntent => {
    ecosystemByName.set(node.name, node.ecosystem);
    return manifestNodeIntent(manifest, node);
  };

  const inputs = await walkClosure(roots, adapters, {
    deriveIntent,
    includeDev: opts.includeDev,
    maxDepth: opts.maxDepth,
    defaultInstallTarget: opts.defaultInstallTarget,
    // manifest.accessTier (target declaration) is the default observed tier for
    // emitted entries; else the caller fallback; else 'public'.
    defaultAccessTier: manifest.accessTier ?? opts.defaultAccessTier ?? 'public',
  });

  const resolveFrom: ResolveFromFn =
    opts.resolveFrom ??
    // W9 / C4: `?? 'npm'` is an intentional replaceable DEFAULT (not a privilege)
    // — only reached when a node's ecosystem was never recorded; a real pypi/…
    // node carries its own ecosystem and routes as a first-class equal.
    ((name: string, source: DependencySource): ResolvedFrom =>
      defaultResolvedFrom(source, ecosystemByName.get(name) ?? 'npm'));

  const generatedFor = opts.generatedFor ?? deriveGeneratedFor(manifest, roots);

  return writeLock(inputs, { generatedFor, manifestDigest, resolveFrom });
}

/**
 * Convenience: read + validate a manifest from disk (N2 {@link readManifest}) and
 * resolve it to a lock. Equivalent to `resolveManifestToLock(readManifest(path), …)`.
 */
export async function resolveManifestFileToLock(
  manifestPath: string,
  roots: readonly ClosureRoot[],
  adapters: EcosystemAdapterRegistry,
  opts: ResolveManifestOptions = {},
): Promise<LockfileV2> {
  return resolveManifestToLock(readManifest(manifestPath), roots, adapters, opts);
}

/**
 * Derive the per-node routing/source intent from the manifest (pure).
 *
 * Ecosystem-neutral identity (0.4.0 / ADR 0003): a node's routing identity is
 * `(scope, name)` for an npm name and the neutral `(group, name)` for an
 * ecosystem-neutral / unscoped name (pypi/go/unscoped-npm). Routing is resolved
 * via the schema SSOT {@link resolvePackageOriginByIdentity}:
 *   - a match ⇒ that origin's group/url (per-package origin > npm scope-map);
 *   - `null`  ⇒ UNROUTED third-party dep ⇒ native-public (group/url unset;
 *     writeLock forces the canonical public url);
 *   - an AMBIGUOUS unscoped identity (same name, differing groups) THROWS from
 *     the helper and propagates (fail-loud — no guessing).
 */
function manifestNodeIntent(manifest: DistkitManifest, node: WalkNode): NodeIntent {
  const scope = scopeOf(node.name);
  // Identity name: unscoped part for an npm name, full name otherwise.
  const identityName = scope === null ? node.name : node.name.slice(scope.length + 1);

  // resolvedFromIntent from the matching origin (SAME identity axis as routing):
  // by (scope, name) for npm, by scope-less name for ecosystem-neutral.
  const origin = (manifest.packageOrigins ?? []).find((o) =>
    scope === null
      ? o.scope === undefined && o.name === identityName
      : o.scope === scope && o.name === identityName,
  );
  const source: DependencySource = origin?.resolvedFromIntent ?? 'native';

  // Group/url from the neutral resolver. `null` => native-public (unset).
  const routing = resolvePackageOriginByIdentity(
    scope ?? undefined,
    identityName,
    manifest.registry,
    manifest.packageOrigins,
  );

  // ADR0005 §A: surface the AUTHORED numeric gitlabGroupId (offline authority)
  // from the matched origin so writeLock emits it onto the LockEntry. Absent ⇒
  // undefined ⇒ omitted (install-time enrich resolves it on the installed path).
  return { source, group: routing?.group, url: routing?.url, gitlabGroupId: routing?.gitlabGroupId };
}

/** Derive `generatedFor` from the root that publishes `manifest.target`. */
function deriveGeneratedFor(manifest: DistkitManifest, roots: readonly ClosureRoot[]): string {
  const match = roots.find((r) => r.name === manifest.target);
  if (match === undefined) {
    throw new Error(
      `resolveManifestToLock: cannot derive generatedFor — no root matches ` +
        `manifest.target "${manifest.target}". Pass opts.generatedFor explicitly.`,
    );
  }
  return `${manifest.target}@${match.version}`;
}
