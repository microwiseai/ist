/**
 * ============================================================================
 *  npm EcosystemAdapter (Phase-2a / B2) — distkit-owned CLIENT-SIDE resolution.
 * ============================================================================
 *
 * THE reference {@link EcosystemAdapter}: distkit resolves npm versions + the
 * transitive closure ITSELF (via an injected {@link PackumentPort}), rather than
 * delegating to a server. Owner decision B2: distkit owns closure resolution
 * client-side; access-gating stays at fetch/proxy time — this adapter only READS
 * registry metadata to resolve the closure deterministically.
 *
 * ★ I/O boundary: lives under `./adapters`. The ACTUAL network is entirely in the
 *   injected {@link PackumentPort}; the adapter is registry-URL-AGNOSTIC — NO
 *   npmjs URL is hardcoded. Inject a different port to resolve against public
 *   npmjs, our-proxy, or a gitlab registry (same adapter, different port).
 * ★ Ecosystem-correct, not ecosystem-biased: `package.json` + semver are RIGHT
 *   here because this IS the npm adapter. Version semantics go through the
 *   injected {@link VersionSchemePort} (default {@link semverScheme}, W1) — no
 *   bundled semver assumption leaks past this file.
 * ★ Determinism (the point of B2): given identical PackumentPort responses, every
 *   method is a pure function of them — range→exact is deterministic max-satisfying,
 *   dist-tag/exact are lookups. Fail-loud on any miss (never a silent skip/empty).
 */
import type { DeclaredDep, EcosystemAdapter } from '../closure.js';
import { semverScheme, type VersionSchemePort } from '../version-scheme.js';

/** One version's metadata in a packument (npm `package.json`-shaped). */
export interface PackumentVersion {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  [key: string]: unknown;
}

/** An npm packument: `dist-tags` + all published `versions` (name → metadata). */
export interface Packument {
  'dist-tags': Record<string, string>;
  versions: Record<string, PackumentVersion>;
  [key: string]: unknown;
}

/**
 * The registry SEAM. `fetchPackument(name)` returns the full packument for a
 * package. The registry URL + auth token are INJECTED into the port impl (see
 * {@link createFetchPackumentPort}); the adapter never knows the URL — so the
 * SAME adapter resolves against npmjs / our-proxy / gitlab by swapping the port.
 */
export interface PackumentPort {
  fetchPackument(name: string): Promise<Packument>;
}

/** Fail-loud error for a missing package / version / unsatisfiable range. */
export class PackumentResolutionError extends Error {
  readonly code = 'PACKUMENT_RESOLUTION' as const;
  constructor(message: string) {
    super(message);
    this.name = 'PackumentResolutionError';
    Object.setPrototypeOf(this, PackumentResolutionError.prototype);
  }
}

/** Options for {@link createNpmAdapter}. */
export interface NpmAdapterOptions {
  /** version semantics; default {@link semverScheme} (npm/node-semver). */
  versionScheme?: VersionSchemePort;
  /**
   * Include `peerDependencies` in the closure (as OPTIONAL deps). Default TRUE.
   *
   * ── Peer decision (recon Q4, kept minimal + documented; owner-confirmed
   * peers-on-by-default): npm peers are, by spec, provided by the CONSUMER
   * environment — they are NOT hard-installed transitively. So each peer is
   * emitted as an `optional: true` {@link DeclaredDep} — a missing peer is
   * tolerated, never a hard walk failure. Because peers-as-optional are harmless
   * and informative, they are INCLUDED by DEFAULT. Set `includePeer: false` to
   * EXCLUDE them for a strict prod-only closure. Reuses the existing `optional`
   * flag (no schema change); full peer-version CONFLICT resolution is
   * intentionally out of scope here (Phase-2b if needed).
   */
  includePeer?: boolean;
}

// The ecosystem literal (assignable to the open `Ecosystem` union). Kept as a
// local literal so this adapter has NO bare package import (adapters may only
// import core `..` + node built-ins — the ./adapters boundary rule).
const NPM = 'npm' as const;

/**
 * Build a package.json-shaped object's declared deps into {@link DeclaredDep}[].
 *   - `dependencies`         → required.
 *   - `optionalDependencies` → `optional: true`.
 *   - `devDependencies`      → `dev: true` (only when `includeDev`; the walker
 *     decides whether to keep them — they are emitted flagged so root-level dev
 *     deps are expressible while transitive dev deps are simply not fetched).
 *   - `peerDependencies`     → `optional: true` (only when `includePeer`).
 * Duplicate names keep the FIRST (strongest) occurrence: dependencies win over
 * optional/dev/peer (they are pushed first).
 */
function declaredDepsFrom(
  v: PackumentVersion,
  opts: { includeDev: boolean; includePeer: boolean },
): DeclaredDep[] {
  const byName = new Map<string, DeclaredDep>();
  const add = (map: Record<string, string> | undefined, extra: Partial<DeclaredDep>): void => {
    for (const [name, spec] of Object.entries(map ?? {})) {
      if (byName.has(name)) continue; // first (strongest) wins
      byName.set(name, { name, spec, ecosystem: NPM, ...extra });
    }
  };
  add(v.dependencies, {});
  add(v.optionalDependencies, { optional: true });
  if (opts.includeDev) add(v.devDependencies, { dev: true });
  if (opts.includePeer) add(v.peerDependencies, { optional: true });
  return [...byName.values()];
}

/**
 * Create the npm {@link EcosystemAdapter}. Plug it into the generic walker
 * (`walkClosure` / `resolveClosure`) as `{ npm: createNpmAdapter(port) }`.
 *
 * @param port the injected registry seam (URL + auth live in the port impl).
 * @param opts version scheme + peer handling.
 */
export function createNpmAdapter(port: PackumentPort, opts: NpmAdapterOptions = {}): EcosystemAdapter {
  const scheme = opts.versionScheme ?? semverScheme;
  const includePeer = opts.includePeer ?? true; // emit peers (as optional); walk keeps them harmless
  // NOTE on includePeer default: peers are emitted as OPTIONAL, so keeping them
  // only ADDS best-effort coverage without ever failing the walk on a miss. A
  // caller who wants strict prod-only closure sets includePeer:false.

  return {
    ecosystem: NPM,

    /** PURE: read a package.json-shaped manifest → its declared deps (incl. dev, flagged). */
    parseDependencies(manifest: unknown): DeclaredDep[] {
      const m = (manifest ?? {}) as PackumentVersion;
      return declaredDepsFrom(m, { includeDev: true, includePeer });
    },

    /** I/O: resolve a spec → exact version via the packument (fail-loud on any miss). */
    async resolveVersion(name: string, spec: string): Promise<string> {
      const kind = scheme.classifySpec(spec);
      const packument = await port.fetchPackument(name);
      const versions = packument.versions ?? {};
      const distTags = packument['dist-tags'] ?? {};

      if (kind === 'exact') {
        // Pass through, but VERIFY it exists (never pin a non-existent version).
        if (!Object.prototype.hasOwnProperty.call(versions, spec)) {
          throw new PackumentResolutionError(
            `npm: "${name}@${spec}" — exact version not present in the registry ` +
              `(${Object.keys(versions).length} versions available).`,
          );
        }
        return spec;
      }

      if (kind === 'tag') {
        const tagged = distTags[spec];
        if (tagged === undefined) {
          throw new PackumentResolutionError(
            `npm: dist-tag "${spec}" not found for "${name}" ` +
              `(available tags: ${Object.keys(distTags).join(', ') || 'none'}).`,
          );
        }
        return tagged;
      }

      // range: deterministic MAX-satisfying over the exact-version keys.
      const candidates = Object.keys(versions).filter((v) => scheme.isExact(v));
      // scheme.satisfies THROWS on unsupported range syntax → propagates (fail-loud).
      const satisfying = candidates.filter((v) => scheme.satisfies(v, spec));
      if (satisfying.length === 0) {
        throw new PackumentResolutionError(
          `npm: no version of "${name}" satisfies range "${spec}" ` +
            `(${candidates.length} candidate versions).`,
        );
      }
      return satisfying.reduce((max, v) => (scheme.compare(v, max) > 0 ? v : max));
    },

    /** I/O: the transitive deps of an EXACT name@version (no dev — npm dev is top-level only). */
    async fetchDependencies(name: string, version: string): Promise<DeclaredDep[]> {
      const packument = await port.fetchPackument(name);
      const vdata = packument.versions?.[version];
      if (vdata === undefined) {
        throw new PackumentResolutionError(
          `npm: "${name}@${version}" not present in the registry — cannot fetch its dependencies.`,
        );
      }
      return declaredDepsFrom(vdata, { includeDev: false, includePeer });
    },
  };
}

/** Options for {@link createFetchPackumentPort}. */
export interface FetchPackumentOptions {
  /**
   * The INJECTED registry base url (e.g. a public npmjs mirror, our-proxy, or a
   * gitlab npm registry). REQUIRED — there is NO bundled npmjs default (the whole
   * point of the seam: the adapter stays URL-agnostic).
   */
  registryUrl: string;
  /** optional Bearer token for authenticated registries (proxy/gitlab). */
  token?: string;
  /** injectable fetch (defaults to global `fetch`) — tests inject a stub. */
  fetchImpl?: typeof fetch;
  /** per-request timeout (ms). Default 15000. */
  timeoutMs?: number;
}

/** Encode a (possibly scoped) package name for a registry path: `@s/p` → `@s%2fp`. */
export function encodePackageName(name: string): string {
  return name.replace('/', '%2f');
}

/**
 * A real {@link PackumentPort} over HTTP: `GET {registryUrl}/{name}` with an
 * optional Bearer token. URL + auth are INJECTED here (never bundled), so this
 * one port serves npmjs / our-proxy / gitlab by construction. Fail-loud on a
 * non-2xx (surfaced as {@link PackumentResolutionError}) — never a silent null.
 *
 * ★ Adoption (Phase-2b): pointing this at our-proxy / a gitlab registry — and the
 *   token/entitlement policy for authenticated reads — needs proxy + license-mgr
 *   sign-off (access-gating stays server-side per B2).
 */
export function createFetchPackumentPort(opts: FetchPackumentOptions): PackumentPort {
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const base = opts.registryUrl.replace(/\/+$/, '');

  return {
    async fetchPackument(name: string): Promise<Packument> {
      if (!doFetch) {
        throw new PackumentResolutionError('npm: no fetch implementation available (inject fetchImpl).');
      }
      const url = `${base}/${encodePackageName(name)}`;
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (opts.token) headers.Authorization = `Bearer ${opts.token}`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await doFetch(url, { headers, signal: controller.signal });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new PackumentResolutionError(
            `npm: registry returned ${res.status} for "${name}" (${body || res.statusText}).`,
          );
        }
        const data = (await res.json()) as Packument;
        return { ...data, 'dist-tags': data['dist-tags'] ?? {}, versions: data.versions ?? {} };
      } catch (err) {
        if (err instanceof PackumentResolutionError) throw err;
        throw new PackumentResolutionError(
          `npm: failed to fetch packument for "${name}": ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
