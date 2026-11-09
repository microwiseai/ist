/**
 * ============================================================================
 *  CLOSURE RESOLVER CONTRACT — ecosystem-neutral transitive-closure interfaces.
 * ============================================================================
 *
 * OWNER DECISION (2026-08-09, distkit = ecosystem-neutral lock SSOT): transitive
 * closure resolution (parse deps → resolve versions → walk the tree → dedupe)
 * must become distkit-owned so skit/snapshot stop re-implementing it. Audit gap
 * **H3** (`ECOSYSTEM-NEUTRALITY-AUDIT.md` Part B) — this file lands the
 * CONTRACT only (Part B.3 step 1 / worklist **W4**):
 *
 *   • {@link EcosystemAdapter} — the per-ecosystem seam (npm, pypi, java, c#, …);
 *     npm is one adapter among equals, never a privileged path.
 *   • {@link ClosureWalker} — the signature of the generic, ecosystem-neutral
 *     tree walk that distkit will OWN. The real walker is **W10 / Part-2**
 *     (post schema 0.3.0); {@link resolveClosure} here is a fail-loud placeholder
 *     so the export/type surface exists and is testable now.
 *
 * ★ Boundary: these are PURE types/interfaces + a pure (throwing) placeholder —
 * safe for the zero-I/O `.` entry. The REAL adapters (which do network/fs I/O)
 * and the real walker land under `./adapters` (the only I/O boundary) in Part-2.
 *
 * ★ Neutrality by construction: nothing here assumes semver, npmjs, or any single
 * ecosystem. Version comparison/resolution is delegated to the adapter (which in
 * turn uses a {@link ./version-scheme#VersionSchemePort}); routing is delegated
 * to the existing resolver. The lock output type ({@link ResolvedPackageInput})
 * is already scheme-neutral (`version` is an opaque string).
 */
import type { AccessTier, Ecosystem, InstallTarget, Installer } from '@microwiseai/distkit-schema';
import type { ResolvedPackageInput } from './types.js';
import { walkClosure, type WalkOptions } from './walk.js';

/**
 * One dependency AS DECLARED by a manifest (before version resolution): a name +
 * a version SPEC (a range/exact/tag in the ecosystem's own spec grammar — NOT
 * assumed to be semver). The adapter later resolves `spec` → an exact version.
 */
export interface DeclaredDep {
  /** package name in the ecosystem's namespace (e.g. "@ist/beta", "requests"). */
  name: string;
  /** the declared version spec, in the ECOSYSTEM's grammar (semver range, PEP 440, …). */
  spec: string;
  /** ecosystem of this dep; omitted ⇒ the declaring adapter's ecosystem (C4 default). */
  ecosystem?: Ecosystem;
  /** dev/build-only dependency — excluded from the production closure when true. */
  dev?: boolean;
  /** optional dependency — a resolution miss is tolerated when true. */
  optional?: boolean;
}

/**
 * A root of the closure walk: an already-pinned entry package whose manifest
 * declares the first level of dependencies. Routing/target/tier hints flow into
 * the produced {@link ResolvedPackageInput}s (the resolver fills group/url via
 * the existing routing resolver; `resolvedFrom` via the consumer's ResolveFromFn).
 */
export interface ClosureRoot {
  /** package name, e.g. "@ist/beta". */
  name: string;
  /** exact version of the root (already pinned). */
  version: string;
  /** ecosystem of the root; omitted ⇒ the matching adapter's ecosystem (C4). */
  ecosystem?: Ecosystem;
  /** the root's manifest, fed to `EcosystemAdapter.parseDependencies`. */
  manifest: unknown;
  /** installer to record for produced entries (else the adapter's default). */
  installer?: Installer;
  /** intended install location for produced entries. */
  installTarget?: InstallTarget;
  /** observed access tier for produced entries (authority = license-mgr). */
  accessTier?: AccessTier;
}

/**
 * The per-ecosystem seam. Each ecosystem (npm, pypi, java, c#, …) implements ONE
 * of these; distkit's generic walker drives them uniformly. npm is NOT special —
 * it is simply the adapter whose `ecosystem` is `'npm'`.
 *
 * Method effect classes:
 *   - `parseDependencies` — PURE (a manifest already in hand → its declared deps).
 *   - `resolveVersion` / `fetchDependencies` — I/O (registry queries) ⇒ the real
 *     implementations live under `./adapters`, never the `.` entry.
 */
export interface EcosystemAdapter {
  /** the ecosystem this adapter serves (its identity in an adapter registry). */
  readonly ecosystem: Ecosystem;

  /**
   * Extract the DECLARED dependencies from a manifest (pure). The manifest shape
   * is the ecosystem's own (package.json, pyproject.toml, .csproj, …); the
   * adapter knows how to read it.
   */
  parseDependencies(manifest: unknown): DeclaredDep[];

  /**
   * Resolve a declared `spec` to a single EXACT version (I/O — queries the
   * ecosystem's registry). The exactness/precedence semantics come from the
   * adapter's version scheme (semver, PEP 440, …), never a bundled assumption.
   */
  resolveVersion(name: string, spec: string): Promise<string>;

  /**
   * Fetch the transitive dependencies of an already-resolved `name@version`
   * (I/O). Used by the walker to expand the tree one level.
   */
  fetchDependencies(name: string, version: string): Promise<DeclaredDep[]>;
}

/**
 * A registry of adapters keyed by ecosystem string (e.g. `{ npm, pypi }`). The
 * walker selects `adapters[dep.ecosystem ?? 'npm']` — npm as the DEFAULT key is
 * a replaceable convenience, not a privilege (any ecosystem may be present or
 * absent; a missing one is a fail-loud error in the real walker).
 */
export type EcosystemAdapterRegistry = Readonly<Record<string, EcosystemAdapter>>;

/** Options for the closure walk (kept minimal; extended in Part-2). */
export interface ClosureWalkOptions {
  /** include dev/build dependencies in the closure. Default false (prod-only). */
  includeDev?: boolean;
  /** cap on transitive depth (cycle/blow-up guard). Default: unbounded. */
  maxDepth?: number;
}

/**
 * The generic, ecosystem-neutral transitive-closure walk that distkit will OWN
 * (W10 / Part-2). Given the roots and an adapter registry, it parses → resolves
 * versions → expands transitively (cycle-detecting, deduping) and returns a
 * flat, deterministic {@link ResolvedPackageInput}[] ready for {@link writeLock}.
 *
 * The implementation is deferred to Part-2 (it performs I/O via the adapters, so
 * it will live under `./adapters`). This type is the stable contract consumers
 * and adapters target now.
 */
export type ClosureWalker = (
  roots: readonly ClosureRoot[],
  adapters: EcosystemAdapterRegistry,
  opts?: ClosureWalkOptions,
) => Promise<ResolvedPackageInput[]>;

/**
 * Thrown by {@link resolveClosure} when NO adapters are supplied. There is no
 * built-in default adapter — adapters are always injected (the npm adapter lives
 * under `./adapters`). An empty registry is a caller error, surfaced fail-loud so
 * a missing-adapter call can never silently yield an empty closure.
 */
export class ClosureResolverNotImplementedError extends Error {
  readonly code = 'CLOSURE_RESOLVER_NOT_IMPLEMENTED' as const;
  constructor() {
    super(
      'resolveClosure: no EcosystemAdapter was supplied (the adapter registry is empty). ' +
        'Adapters are always INJECTED — inject at least one (e.g. the npm adapter from ' +
        '"@microwiseai/distkit/adapters": createNpmAdapter(port)); the generic walker then ' +
        'runs it. This throws (never a silent empty closure) so a missing-adapter call fails loud.',
    );
    this.name = 'ClosureResolverNotImplementedError';
    Object.setPrototypeOf(this, ClosureResolverNotImplementedError.prototype);
  }
}

/**
 * The closure walker (W10-1b real path). Conforms to {@link ClosureWalker}: when
 * an adapter registry is supplied it drives the generic {@link walkClosure} —
 * distkit's own algorithm (cycle-safe, dedup, deterministic). An EMPTY registry
 * fails loud ({@link ClosureResolverNotImplementedError}) — never a silent empty
 * closure. (The per-ecosystem I/O lives in the injected adapters under
 * `./adapters`, e.g. the npm adapter; this `.`-entry function stays pure.)
 */
export const resolveClosure: ClosureWalker = async (roots, adapters, opts) => {
  if (Object.keys(adapters).length === 0) {
    throw new ClosureResolverNotImplementedError();
  }
  return walkClosure(roots, adapters, opts as WalkOptions | undefined);
};

/**
 * Bind an adapter registry into a ready-to-call closure resolver. Convenience
 * over {@link resolveClosure}: `const resolve = createClosureResolver({ npm });`
 * then `await resolve(roots, opts)`. Fails loud on an empty registry (same as
 * {@link resolveClosure}).
 */
export function createClosureResolver(
  adapters: EcosystemAdapterRegistry,
): (roots: readonly ClosureRoot[], opts?: WalkOptions) => Promise<ResolvedPackageInput[]> {
  if (Object.keys(adapters).length === 0) {
    throw new ClosureResolverNotImplementedError();
  }
  return (roots, opts) => walkClosure(roots, adapters, opts);
}
