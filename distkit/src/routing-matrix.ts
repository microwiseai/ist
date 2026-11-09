/**
 * ============================================================================
 *  ROUTING MATRIX — AI-parseable SSOT for install routing decisions.
 * ============================================================================
 *
 * OWNER PRINCIPLE (2026-08-09): "AI 이해 우선" — this matrix is the SINGLE source
 * of truth that both humans and (especially) an AI reader can parse to answer:
 * given a package's `resolvedFrom` × `accessTier` × `ecosystem`, WHAT is the
 * install directive?  → { tokenRequirement, urlSource, installer }.
 *
 * It is EXECUTABLE (not just prose): {@link ROUTING_MATRIX} is the structured
 * table and {@link resolveInstallDirective} is the function every consumer
 * (writer, resolver caller, the pip/generic adapters, skit's installer) MUST use
 * to decide token injection + url source. `ROUTING-MATRIX.md` renders the same
 * rows for humans and points here as authoritative — keep them in sync.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * AXES (orthogonal, per ADR 0001 + Option-2 decision 2026-08-09):
 *   • resolvedFrom : WHERE the artifact is actually fetched from.
 *   • accessTier   : the server-authoritative access class (license-mgr SSOT).
 *   • ecosystem    : the OPEN `Ecosystem` union (npm | pypi seeded; drives the
 *                    installer). "npm is a DEFAULT, not a privilege" — a new
 *                    ecosystem (java, nuget, …) is a first-class equal, added by
 *                    DATA (an {@link ECOSYSTEM_INSTALLER} entry + a row), never a
 *                    hard code branch.
 *
 * DATA-DRIVEN (W2 / H2): this matrix is structurally OPEN, not a 2-value
 * npm+pypi switch. Two data tables replace the old per-origin/per-ecosystem
 * `if`-chains, so {@link resolveInstallDirective} looks up rather than branches:
 *   • {@link ECOSYSTEM_INSTALLER} : ecosystem → default installer (npm→npm,
 *     pypi→pip seeded). Register a new ecosystem via
 *     {@link registerEcosystemInstaller}; an unregistered ecosystem fails loud.
 *   • {@link PUBLIC_ORIGIN} : public origin → { canonicalUrl, ecosystem,
 *     urlSource }, sourced from the schema SSOT {@link PUBLIC_ORIGIN_URL}.
 *
 * INVARIANTS (hard — a violation is a trust-boundary hole, fail-loud):
 *   [C1] PUBLIC origins (npmjs-public, pypi-public) are ALWAYS token-less,
 *        REGARDLESS of accessTier. Their url is the canonical public registry,
 *        forced + verified on both producer (resolveGroupAndUrl) and reader
 *        (isLockEntry) sides. No credential may ever be attached.
 *   [O2] our-proxy serves BOTH public and licensed (owner Option 2):
 *          - our-proxy + public          → ANONYMOUS (no token injected).
 *          - our-proxy + non-public      → ENTITLEMENT token (license-api).
 *        The proxy is the single authority (401/403 from registry-proxy).
 *   [GL] gitlab-direct / gitlab-pypi / gitlab-registry are GitLab GROUP package
 *        registries → tier-bifurcated (public ⇒ token-less anonymous group
 *        registry; non-public ⇒ a GitLab PAT). The 0.3.0 ecosystem-ORTHOGONAL
 *        `gitlab-registry` origin is now WIRED (0.5.2): it pins NO ecosystem
 *        ([EC] skipped) — its ecosystem (npm / pypi / generic / …) is carried by
 *        the separate `ecosystem` axis and drives only the installer.
 *   [EC] ecosystem must be consistent with a resolvedFrom that PINS one
 *        (npmjs-public/gitlab-direct⇒npm; pypi-public/gitlab-pypi⇒pypi;
 *        our-proxy⇒any registered ecosystem). A mismatch fails loud.
 *   An UNMODELED resolvedFrom (open-union tail, e.g. "crates-io") fails loud
 *   here — extend this matrix explicitly rather than guess a credential policy.
 * ────────────────────────────────────────────────────────────────────────────
 */
import {
  isPublicOrigin,
  PUBLIC_ORIGIN_URL,
} from '@microwiseai/distkit-schema';
import type {
  AccessTier,
  Ecosystem,
  Installer,
  KnownResolvedFrom,
  ResolvedFrom,
} from '@microwiseai/distkit-schema';

/** How (if at all) a credential is attached for the fetch. */
export type TokenRequirement =
  /** no credential — public/anonymous (C1 public origins, or our-proxy+public). */
  | 'none'
  /** an entitlement token from license-api (our-proxy + non-public tier, O2). */
  | 'entitlement'
  /** a GitLab Personal Access Token (private GitLab registry). */
  | 'gitlab-pat';

/** Where the concrete fetch url comes from. */
export type UrlSource =
  /** the canonical npmjs registry url (forced + verified; C1). */
  | 'canonical-npmjs'
  /** the canonical PyPI simple-index url (forced + verified; C1). */
  | 'canonical-pypi'
  /** the author's proxy url, taken from the manifest registry entry. */
  | 'proxy'
  /** a GitLab registry/index url, taken from the manifest registry entry. */
  | 'gitlab-registry';

/**
 * A resolved proxy TRANSPORT BINDING (ADR0005 P2 / §A-3). Emitted on an
 * {@link InstallDirective} ONLY for an `our-proxy` origin (`urlSource === 'proxy'`)
 * — the concrete addressing of the named proxy config the author referenced.
 * Carries WHICH proxy + WHERE + WHICH credential-identity (never the token) + the
 * explicit routing `group`. Every non-proxy row leaves it ABSENT (inert).
 *
 * Vocabulary/contract only in P2: the glpkg CLI emission (`--source proxy=<id>`)
 * is Phase-4; distkit ships the shape a proxy directive resolves INTO.
 */
export interface TransportBinding {
  /** authored proxy config id (a `manifest.proxies` key). §A-3 principle 3: explicit. */
  proxyRef: string;
  /** resolved proxy endpoint url (from `manifest.proxies[proxyRef].endpoint`). */
  endpoint: string;
  /**
   * OPAQUE credential-identity ref — WHICH identity, NEVER the token itself
   * (routing↔access separation). Optional: a public proxy needs none.
   */
  tokenIdentityRef?: string;
  /** the explicit routing `group` — stated for a proxy regardless of transport (§A-3 principle 3). */
  group?: string;
}

/** The resolved install directive for one (resolvedFrom, accessTier, ecosystem). */
export interface InstallDirective {
  tokenRequirement: TokenRequirement;
  urlSource: UrlSource;
  /** the installer to drive (npm-family for npm, pip for pypi). */
  installer: Installer;
  /** the forced canonical url for a public origin, else null (from manifest). */
  canonicalUrl: string | null;
  /**
   * ADDITIVE (ADR0005 P2 / §A-3): the resolved proxy transport binding. Present
   * IFF `urlSource === 'proxy'` AND the caller supplied a `proxy` input; ABSENT
   * (undefined) for every other row → existing consumers destructuring the known
   * fields are unaffected (inert).
   */
  transportBinding?: TransportBinding;
}

/** Which accessTiers a matrix row applies to. */
export type AccessTierScope =
  | 'any' // tier is irrelevant to this origin's directive
  | 'public' // only accessTier === 'public'
  | 'non-public'; // authenticated | licensed | restricted

/**
 * One structured, self-describing row of the routing matrix. Ordered fields are
 * chosen so an AI reader gets: the KEY (resolvedFrom × tierScope × ecosystem),
 * then the OUTPUT (token/url/installer), then MEANING + INVARIANT + EXAMPLE.
 */
export interface RoutingRow {
  /** stable row id (also used in ROUTING-MATRIX.md). */
  id: string;
  // ── key ──
  resolvedFrom: KnownResolvedFrom;
  accessTierScope: AccessTierScope;
  /**
   * The OPEN `Ecosystem` union (W2/H2). npm|pypi are the seeded rows; a new
   * ecosystem row (java, nuget, …) is first-class and expressible here without
   * widening a type or adding a code branch — register its default installer in
   * {@link ECOSYSTEM_INSTALLER} and the directive resolves by data lookup.
   */
  ecosystem: Ecosystem;
  // ── output ──
  tokenRequirement: TokenRequirement;
  urlSource: UrlSource;
  installer: Installer;
  // ── docs ──
  /** one-line meaning. */
  meaning: string;
  /** the invariant that must hold for this combination. */
  invariant: string;
  /** a concrete example package. */
  example: string;
}

/**
 * THE MATRIX (SSOT). Canonical SEEDED rows (npm + pypi + generic) cover every
 * meaningful combination today — accessTier bifurcates `our-proxy` (Option 2)
 * and the GitLab GROUP registries (public ⇒ anonymous, non-public ⇒ PAT);
 * ecosystem is pinned by npmjs/pypi origins but ORTHOGONAL for `our-proxy` and
 * `gitlab-registry` (any registered ecosystem, incl. the ecosystem-neutral
 * `generic`). {@link resolveInstallDirective} computes exactly these by DATA
 * lookup — the rows are seed data, not an exhaustive closed set: a new ecosystem
 * (java, nuget, …) adds a row here + an {@link ECOSYSTEM_INSTALLER} entry, no
 * code edit.
 *
 * `generic` rows (0.5.2): the ecosystem-neutral raw-artifact/download archetype
 * routed via `our-proxy` (tier-bifurcated: public ⇒ anon, non-public ⇒
 * entitlement) or `gitlab-registry` (public ⇒ anon, non-public ⇒ gitlab-pat),
 * installer = `glpkg`, canonicalUrl = null. glpkg CONSUMES this directive and
 * synthesizes NO field.
 */
export const ROUTING_MATRIX: readonly RoutingRow[] = [
  {
    id: 'npmjs-public',
    resolvedFrom: 'npmjs-public',
    accessTierScope: 'any',
    ecosystem: 'npm',
    tokenRequirement: 'none',
    urlSource: 'canonical-npmjs',
    installer: 'npm',
    meaning: 'genuinely public npm package fetched straight from npmjs.',
    invariant: 'C1: token-less always; group=null ∧ url=NPMJS_PUBLIC_REGISTRY_URL (forced + verified).',
    example: '@glpkg/cli (published to npmjs)',
  },
  {
    id: 'pypi-public',
    resolvedFrom: 'pypi-public',
    accessTierScope: 'any',
    ecosystem: 'pypi',
    tokenRequirement: 'none',
    urlSource: 'canonical-pypi',
    installer: 'pip',
    meaning: 'genuinely public PyPI package fetched from the PyPI simple index.',
    invariant: 'C1: token-less always; group=null ∧ url=PYPI_PUBLIC_REGISTRY_URL (forced + verified, M2/0.2.2).',
    example: 'requests (from pypi.org)',
  },
  {
    id: 'our-proxy+public+npm',
    resolvedFrom: 'our-proxy',
    accessTierScope: 'public',
    ecosystem: 'npm',
    tokenRequirement: 'none',
    urlSource: 'proxy',
    installer: 'npm',
    meaning: 'private-repo npm content served FREE + anonymously via the proxy (Option 2).',
    invariant: 'O2: our-proxy+public ⇒ NO token injected; proxy is the anon authority.',
    example: '@ist/loggable-cli @public tier via proxy',
  },
  {
    id: 'our-proxy+public+pypi',
    resolvedFrom: 'our-proxy',
    accessTierScope: 'public',
    ecosystem: 'pypi',
    tokenRequirement: 'none',
    urlSource: 'proxy',
    installer: 'pip',
    meaning: 'private-repo pypi content served FREE + anonymously via the proxy (Option 2).',
    invariant: 'O2: our-proxy+public ⇒ NO token injected; proxy is the anon authority.',
    example: '@ist/py-tool @public tier via proxy',
  },
  {
    id: 'our-proxy+licensed+npm',
    resolvedFrom: 'our-proxy',
    accessTierScope: 'non-public',
    ecosystem: 'npm',
    tokenRequirement: 'entitlement',
    urlSource: 'proxy',
    installer: 'npm',
    meaning: 'entitlement-gated npm content via the proxy (authenticated/licensed/restricted).',
    invariant: 'O2: our-proxy+non-public ⇒ entitlement token (license-api); proxy 401/403 authoritative.',
    example: '@ist/pro-cli @licensed tier via proxy',
  },
  {
    id: 'our-proxy+licensed+pypi',
    resolvedFrom: 'our-proxy',
    accessTierScope: 'non-public',
    ecosystem: 'pypi',
    tokenRequirement: 'entitlement',
    urlSource: 'proxy',
    installer: 'pip',
    meaning: 'entitlement-gated pypi content via the proxy (authenticated/licensed/restricted).',
    invariant: 'O2: our-proxy+non-public ⇒ entitlement token (license-api); proxy 401/403 authoritative.',
    example: '@ist/pro-py @licensed tier via proxy',
  },
  {
    id: 'gitlab-direct+public',
    resolvedFrom: 'gitlab-direct',
    accessTierScope: 'public',
    ecosystem: 'npm',
    tokenRequirement: 'none',
    urlSource: 'gitlab-registry',
    installer: 'npm',
    meaning: 'PUBLIC npm package served anonymously from a GitLab GROUP package registry (group=registry).',
    invariant: 'GL/public: group-level registry serves public packages token-free ⇒ NO PAT; url is the gitlab group registry.',
    example: '@ist/public-cli from gitlab.com groups/<id> registry (anonymous)',
  },
  {
    id: 'gitlab-direct+private',
    resolvedFrom: 'gitlab-direct',
    accessTierScope: 'non-public',
    ecosystem: 'npm',
    tokenRequirement: 'gitlab-pat',
    urlSource: 'gitlab-registry',
    installer: 'npm',
    meaning: 'non-public npm package pulled directly from a private GitLab package registry.',
    invariant: 'GL/non-public: a GitLab PAT; url is the manifest gitlab registry entry.',
    example: '@ist/internal-cli from gitlab.com registry',
  },
  {
    id: 'gitlab-pypi+public',
    resolvedFrom: 'gitlab-pypi',
    accessTierScope: 'public',
    ecosystem: 'pypi',
    tokenRequirement: 'none',
    urlSource: 'gitlab-registry',
    installer: 'pip',
    meaning: 'PUBLIC pypi package served anonymously from a GitLab GROUP PyPI index (group=registry).',
    invariant: 'GL/public: group-level index serves public packages token-free ⇒ NO PAT; url is the gitlab group pypi index.',
    example: '@ist/public-py from gitlab.com groups/<id> pypi index (anonymous)',
  },
  {
    id: 'gitlab-pypi+private',
    resolvedFrom: 'gitlab-pypi',
    accessTierScope: 'non-public',
    ecosystem: 'pypi',
    tokenRequirement: 'gitlab-pat',
    urlSource: 'gitlab-registry',
    installer: 'pip',
    meaning: 'non-public pypi package pulled directly from a private GitLab PyPI index.',
    invariant: 'GL/non-public: a GitLab PAT; url is the manifest gitlab pypi index entry.',
    example: '@ist/internal-py from gitlab.com pypi index',
  },
  // ── generic (0.5.2): ecosystem-neutral raw-artifact/download, installer=glpkg ──
  {
    id: 'our-proxy+public+generic',
    resolvedFrom: 'our-proxy',
    accessTierScope: 'public',
    ecosystem: 'generic',
    tokenRequirement: 'none',
    urlSource: 'proxy',
    installer: 'glpkg',
    meaning: 'FREE + anonymous raw artifact/download served via the proxy (Option 2), no native package manager.',
    invariant: 'O2: our-proxy+public ⇒ NO token; proxy is the anon authority; installer=glpkg (ecosystem-neutral, generic pins no url).',
    example: 'a public model weight / binary blob @public tier via proxy',
  },
  {
    id: 'our-proxy+non-public+generic',
    resolvedFrom: 'our-proxy',
    accessTierScope: 'non-public',
    ecosystem: 'generic',
    tokenRequirement: 'entitlement',
    urlSource: 'proxy',
    installer: 'glpkg',
    meaning: 'entitlement-gated raw artifact/download via the proxy (authenticated/licensed/restricted), no native package manager.',
    invariant: 'O2: our-proxy+non-public ⇒ entitlement token (license-api); proxy 401/403 authoritative; installer=glpkg.',
    example: 'a licensed dataset / binary blob @licensed tier via proxy',
  },
  {
    id: 'gitlab-registry+public+generic',
    resolvedFrom: 'gitlab-registry',
    accessTierScope: 'public',
    ecosystem: 'generic',
    tokenRequirement: 'none',
    urlSource: 'gitlab-registry',
    installer: 'glpkg',
    meaning: 'PUBLIC raw artifact served anonymously from a GitLab GROUP generic package registry (group=registry).',
    invariant: 'GL/public: group-level registry serves public artifacts token-free ⇒ NO PAT; ecosystem-ORTHOGONAL origin (no [EC] pin); installer=glpkg.',
    example: 'a public release asset from gitlab.com groups/<id> generic registry (anonymous)',
  },
  {
    id: 'gitlab-registry+private+generic',
    resolvedFrom: 'gitlab-registry',
    accessTierScope: 'non-public',
    ecosystem: 'generic',
    tokenRequirement: 'gitlab-pat',
    urlSource: 'gitlab-registry',
    installer: 'glpkg',
    meaning: 'non-public raw artifact pulled directly from a private GitLab GROUP generic package registry.',
    invariant: 'GL/non-public: a GitLab PAT; ecosystem-ORTHOGONAL origin (no [EC] pin); url is the gitlab group generic registry; installer=glpkg.',
    example: 'an internal release asset from gitlab.com groups/<id> generic registry',
  },
] as const;

/**
 * DATA MAP (W2/H2): the default installer for each ecosystem. This replaces the
 * old 2-branch `if` — "npm is a DEFAULT, not a privilege": npm and pypi are just
 * the SEEDED entries. A new ecosystem becomes first-class by adding a map entry
 * (see {@link registerEcosystemInstaller}), never by editing a code branch.
 *
 * Seeded: npm ⇒ npm (npm-family), pypi ⇒ pip, generic ⇒ glpkg. Mutable-by-design
 * so callers / ecosystem adapters can register their installer at wire-up time.
 *
 * `generic ⇒ glpkg` (0.5.2): the ecosystem-neutral raw-artifact/download
 * archetype installs via the `glpkg` installer (already a known Installer value —
 * NO new installer value is minted). Seeded here (not via
 * {@link registerEcosystemInstaller}) so generic routing is ALWAYS available
 * without a wire-up call. glpkg CONSUMES the resolved directive; it synthesizes
 * no field.
 */
export const ECOSYSTEM_INSTALLER: Map<Ecosystem, Installer> = new Map<Ecosystem, Installer>([
  ['npm', 'npm'],
  ['pypi', 'pip'],
  ['generic', 'glpkg'],
]);

/**
 * Register (or override) the default installer for an ecosystem. This is the
 * DATA-driven extension point: a java/nuget/… ecosystem is routed as a
 * first-class equal after one call — no `resolveInstallDirective` code branch.
 */
export function registerEcosystemInstaller(ecosystem: Ecosystem, installer: Installer): void {
  ECOSYSTEM_INSTALLER.set(ecosystem, installer);
}

/** Default installer per ecosystem, by DATA lookup; fail-loud on an unregistered ecosystem. */
function defaultInstaller(ecosystem: Ecosystem): Installer {
  const installer = ECOSYSTEM_INSTALLER.get(ecosystem);
  if (installer === undefined) {
    throw new RoutingMatrixError(
      `routing-matrix: unmodeled ecosystem "${ecosystem}" — register its installer in ` +
        `ECOSYSTEM_INSTALLER (registerEcosystemInstaller) before routing it; no ecosystem is hard-branched.`,
    );
  }
  return installer;
}

/** Fail-loud error for an unmodeled/inconsistent routing combination. */
export class RoutingMatrixError extends Error {
  readonly code = 'ROUTING_MATRIX' as const;
  constructor(message: string) {
    super(message);
    this.name = 'RoutingMatrixError';
    Object.setPrototypeOf(this, RoutingMatrixError.prototype);
  }
}

/** Assert the ecosystem is consistent with a resolvedFrom that pins it ([EC]). */
function assertEcosystem(resolvedFrom: string, expected: Ecosystem, ecosystem: Ecosystem): void {
  if (ecosystem !== expected) {
    throw new RoutingMatrixError(
      `routing-matrix: resolvedFrom="${resolvedFrom}" fixes ecosystem="${expected}", but got ` +
        `"${ecosystem}" (invariant [EC]). Fix the closure's ecosystem/resolvedFrom pairing.`,
    );
  }
}

/** The directive shape a public origin contributes (C1: token-less, canonical url). */
export interface PublicOriginSpec {
  /** the canonical public-registry url this origin forces (schema SSOT). */
  canonicalUrl: string;
  /** the ecosystem this public origin PINS ([EC]). */
  ecosystem: Ecosystem;
  /** where the url label comes from for this origin. */
  urlSource: UrlSource;
}

/**
 * DATA TABLE (W2/H2): public origin → its forced directive. Replaces the old
 * per-origin `if (resolvedFrom === 'npmjs-public') … if (=== 'pypi-public') …`
 * branches in {@link resolveInstallDirective}. Canonical urls come from the
 * schema SSOT {@link PUBLIC_ORIGIN_URL} (not re-hardcoded here). A public origin
 * present in schema's PUBLIC_RESOLVED_FROMS but absent from this table fails loud.
 */
export const PUBLIC_ORIGIN: Record<string, PublicOriginSpec> = {
  'npmjs-public': {
    canonicalUrl: PUBLIC_ORIGIN_URL['npmjs-public'],
    ecosystem: 'npm',
    urlSource: 'canonical-npmjs',
  },
  'pypi-public': {
    canonicalUrl: PUBLIC_ORIGIN_URL['pypi-public'],
    ecosystem: 'pypi',
    urlSource: 'canonical-pypi',
  },
};

/**
 * DATA TABLE (W2/H2): GitLab-registry origins → the ecosystem each PINS ([EC]).
 * Replaces the hard-coded per-origin gitlab branches. `null` means the origin is
 * ecosystem-ORTHOGONAL (no [EC] pin): the 0.3.0 `gitlab-registry` origin, now
 * WIRED (0.5.2) — its ecosystem is carried by the separate `ecosystem` axis (npm
 * / pypi / generic / …) and drives only the installer, never a per-origin fork.
 * All entries resolve to the tier-bifurcated token (public ⇒ none, non-public ⇒
 * `gitlab-pat`) + a `gitlab-registry` url source.
 */
const GITLAB_ORIGIN_ECOSYSTEM: Map<string, Ecosystem | null> = new Map<string, Ecosystem | null>([
  ['gitlab-direct', 'npm'],
  ['gitlab-pypi', 'pypi'],
  ['gitlab-registry', null], // W3/0.5.2: ecosystem-orthogonal (no [EC] pin); ecosystem drives installer only
]);

/**
 * THE SSOT FUNCTION. Compute the {@link InstallDirective} for a package's
 * `resolvedFrom` × `accessTier` × `ecosystem`. This is the ONLY place credential
 * policy (token injection) and url source are decided — consumers must not
 * re-derive it. Mirrors {@link ROUTING_MATRIX} exactly; fails loud on an
 * unmodeled origin/ecosystem or an [EC] mismatch.
 *
 * @throws {RoutingMatrixError} on an unmodeled resolvedFrom, unmodeled ecosystem,
 *   or an ecosystem inconsistent with the resolvedFrom.
 */
export function resolveInstallDirective(input: {
  resolvedFrom: ResolvedFrom;
  accessTier: AccessTier;
  ecosystem: Ecosystem;
  /**
   * OPTIONAL (ADR0005 P2 / §A-3): the resolved proxy addressing. When supplied
   * AND the origin is `our-proxy`, a {@link TransportBinding} is attached to the
   * directive. Ignored for every non-proxy origin (inert — additive input).
   */
  proxy?: {
    /** authored proxy config id (a `manifest.proxies` key). */
    proxyRef: string;
    /** resolved endpoint url (from `manifest.proxies[proxyRef].endpoint`). */
    endpoint: string;
    /** OPAQUE credential-identity ref — never the token. Optional (public proxy = none). */
    tokenIdentityRef?: string;
    /** the explicit routing group for the (group,name) key. */
    group?: string;
  };
}): InstallDirective {
  const { resolvedFrom, accessTier, ecosystem, proxy } = input;

  // [C1] public origins: token-less always, canonical url — tier is IRRELEVANT.
  // Data lookup in PUBLIC_ORIGIN (installer derived from ecosystem by data).
  if (isPublicOrigin(resolvedFrom)) {
    const spec = PUBLIC_ORIGIN[resolvedFrom];
    if (spec === undefined) {
      // A public origin added to PUBLIC_RESOLVED_FROMS but not modeled here.
      throw new RoutingMatrixError(
        `routing-matrix: "${resolvedFrom}" is a public origin with no modeled directive — add a ` +
          `PUBLIC_ORIGIN entry (canonical url + ecosystem) before routing it.`,
      );
    }
    assertEcosystem(resolvedFrom, spec.ecosystem, ecosystem);
    return {
      tokenRequirement: 'none',
      urlSource: spec.urlSource,
      installer: defaultInstaller(ecosystem),
      canonicalUrl: spec.canonicalUrl,
    };
  }

  // [O2] our-proxy: bifurcates on accessTier (public ⇒ anon, else ⇒ entitlement);
  // installer derived from ecosystem by data (any registered ecosystem).
  if (resolvedFrom === 'our-proxy') {
    const directive: InstallDirective = {
      tokenRequirement: accessTier === 'public' ? 'none' : 'entitlement',
      urlSource: 'proxy',
      installer: defaultInstaller(ecosystem),
      canonicalUrl: null,
    };
    // §A-3: attach the resolved transport binding ONLY when the caller supplied
    // the proxy addressing. Absent input ⇒ directive stays exactly as before (inert).
    if (proxy !== undefined) {
      const transportBinding: TransportBinding = { proxyRef: proxy.proxyRef, endpoint: proxy.endpoint };
      if (proxy.tokenIdentityRef !== undefined) transportBinding.tokenIdentityRef = proxy.tokenIdentityRef;
      if (proxy.group !== undefined) transportBinding.group = proxy.group;
      directive.transportBinding = transportBinding;
    }
    return directive;
  }

  // [GL] GitLab GROUP package registries (gitlab-direct / gitlab-pypi /
  // gitlab-registry): bifurcate on accessTier (group=registry model). A
  // PUBLIC-tier GitLab GROUP registry is anonymously readable — the group-level
  // npm/pypi/generic endpoint serves public packages token-free — so public ⇒ NO
  // token (first-install anonymous routing via gitlabGroupId). Non-public ⇒ a
  // GitLab PAT, exactly as before (no regression). Data lookup in
  // GITLAB_ORIGIN_ECOSYSTEM: a pinned ecosystem ⇒ [EC] check; a `null` pin
  // (gitlab-registry) is ecosystem-ORTHOGONAL ⇒ [EC] skipped; installer by data.
  if (GITLAB_ORIGIN_ECOSYSTEM.has(resolvedFrom)) {
    const pinned = GITLAB_ORIGIN_ECOSYSTEM.get(resolvedFrom) ?? null;
    if (pinned !== null) assertEcosystem(resolvedFrom, pinned, ecosystem);
    return {
      tokenRequirement: accessTier === 'public' ? 'none' : 'gitlab-pat',
      urlSource: 'gitlab-registry',
      installer: defaultInstaller(ecosystem),
      canonicalUrl: null,
    };
  }

  // Open-union tail: fail loud rather than guess a credential policy.
  throw new RoutingMatrixError(
    `routing-matrix: unmodeled resolvedFrom="${resolvedFrom}" — add an explicit row to ` +
      `ROUTING_MATRIX + a branch in resolveInstallDirective before routing it (no guessed ` +
      `credential policy for an unknown origin).`,
  );
}
