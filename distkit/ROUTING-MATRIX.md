# distkit Routing Matrix

**Authoritative SSOT = [`src/routing-matrix.ts`](./src/routing-matrix.ts)** (executable:
`ROUTING_MATRIX` + `resolveInstallDirective`). This document renders the same rows for
human reading; if they ever disagree, the `.ts` wins. A test
(`src/routing-matrix.test.ts`) asserts `resolveInstallDirective` matches every row here.

> Owner principle (2026-08-09): *AI 이해 우선* — this matrix exists so a machine reader can
> answer "does this fetch need a token, and where's the url from?" from three orthogonal
> axes without re-deriving policy.

## Axes

| Axis | Values | Meaning |
|---|---|---|
| `resolvedFrom` | `npmjs-public` · `pypi-public` · `our-proxy` · `gitlab-direct` · `gitlab-pypi` | WHERE the artifact is actually fetched. |
| `accessTier` | `public` · `authenticated` · `licensed` · `restricted` | server-authoritative access class (license-mgr SSOT). |
| `ecosystem` | OPEN union — `npm` · `pypi` **seeded** | drives the installer. *"npm is a DEFAULT, not a privilege"*: a new ecosystem (java, nuget, …) is a first-class equal, added by **data** — see below. |

Output of `resolveInstallDirective(resolvedFrom, accessTier, ecosystem)`:
`{ tokenRequirement, urlSource, installer, canonicalUrl }`.

- **tokenRequirement**: `none` (anonymous) · `entitlement` (license-api token) · `gitlab-pat`.
- **urlSource**: `canonical-npmjs` · `canonical-pypi` · `proxy` · `gitlab-registry`.

## The matrix

| # | resolvedFrom | accessTier | eco | token | url source | installer | meaning · invariant · example |
|---|---|---|---|---|---|---|---|
| 1 | `npmjs-public` | any | npm | **none** | canonical-npmjs | npm | Public npm from npmjs. **C1**: token-less always; group=null ∧ url=NPMJS_PUBLIC_REGISTRY_URL (forced+verified). e.g. `@glpkg/cli`. |
| 2 | `pypi-public` | any | pypi | **none** | canonical-pypi | pip | Public PyPI from the simple index. **C1**: token-less always; group=null ∧ url=PYPI_PUBLIC_REGISTRY_URL (forced+verified, M2/0.2.2). e.g. `requests`. |
| 3 | `our-proxy` | **public** | npm | **none** | proxy | npm | Private-repo npm served FREE + anonymously via proxy. **O2**: our-proxy+public ⇒ no token. e.g. `@ist/loggable-cli` @public. |
| 4 | `our-proxy` | **public** | pypi | **none** | proxy | pip | Private-repo pypi served FREE + anonymously via proxy. **O2**: our-proxy+public ⇒ no token. e.g. `@ist/py-tool` @public. |
| 5 | `our-proxy` | **non-public** | npm | **entitlement** | proxy | npm | Entitlement-gated npm via proxy (authenticated/licensed/restricted). **O2**: our-proxy+non-public ⇒ entitlement token; proxy 401/403 authoritative. e.g. `@ist/pro-cli` @licensed. |
| 6 | `our-proxy` | **non-public** | pypi | **entitlement** | proxy | pip | Entitlement-gated pypi via proxy. **O2**: same as #5. e.g. `@ist/pro-py` @licensed. |
| 7 | `gitlab-direct` | any | npm | **gitlab-pat** | gitlab-registry | npm | npm from a private GitLab registry. **GL**: always a PAT; url from manifest. e.g. `@ist/internal-cli`. |
| 8 | `gitlab-pypi` | any | pypi | **gitlab-pat** | gitlab-registry | pip | pypi from a private GitLab PyPI index. **GL**: always a PAT; url from manifest. e.g. `@ist/internal-py`. |

*"any"* = the directive is independent of `accessTier` for that origin (only `our-proxy`
bifurcates on tier). Rows 3–6 encode Option 2 (proxy serves both public + licensed).

## Data-driven structure (W2 / H2 — ecosystem-open)

The eight rows above are **seed data**, not a closed npm+pypi switch. `resolveInstallDirective`
is a **table lookup**, not an `if`-chain — driven by two data structures in `routing-matrix.ts`:

| Table | Shape | Seed | Role |
|---|---|---|---|
| `ECOSYSTEM_INSTALLER` | `Map<Ecosystem, Installer>` | `npm→npm`, `pypi→pip` | default installer per ecosystem. An **unregistered** ecosystem fails loud; register a new one with `registerEcosystemInstaller(eco, installer)` — the extension point. |
| `PUBLIC_ORIGIN` | `Record<origin, {canonicalUrl, ecosystem, urlSource}>` | `npmjs-public`, `pypi-public` | the forced C1 directive per public origin. Canonical urls come from the schema SSOT `PUBLIC_ORIGIN_URL` (not re-hardcoded). |

Private GitLab origins are similarly a small `Map` (`gitlab-direct→npm`, `gitlab-pypi→pypi`);
`RoutingRow.ecosystem` is the **open `Ecosystem`** union so a `java`/`nuget` row type-checks.

**Adding an ecosystem is a DATA edit, not a code branch:** register its installer in
`ECOSYSTEM_INSTALLER`, add a seed row here + in the matrix, and (for a new public origin) a
`PUBLIC_ORIGIN` entry. No `resolveInstallDirective` branch is touched — proven by the tests
`[W2] a NEW ecosystem registers via DATA (no code branch)` in `routing-matrix.test.ts`.
The `[W2] NON-REGRESSION` block freezes the exact npm+pypi directives so the refactor stays
byte-identical.

> The 0.3.0 ecosystem-orthogonal `gitlab-registry` origin exists in the schema but is **not yet
> routed** here — it is reserved for W3.

## Hard invariants (fail-loud)

- **[C1] public origins are always token-less**, regardless of `accessTier`. `npmjs-public`
  / `pypi-public` force the canonical public url on both producer (`resolveGroupAndUrl`) and
  reader (`isLockEntry`) sides — a mis-pinned public entry pointing at a proxy/private url is
  rejected. No credential may ever be attached.
- **[O2] our-proxy** serves both classes: `+public` ⇒ anonymous; `+non-public` ⇒ entitlement
  token. The registry-proxy's 401/403 (backed by license-api `package_access`) is the single
  authority.
- **[GL] gitlab-direct / gitlab-pypi** are private GitLab registries ⇒ always a GitLab PAT.
- **[EC]** ecosystem must match the origin (`npmjs-public`/`gitlab-direct` ⇒ npm;
  `pypi-public`/`gitlab-pypi` ⇒ pypi; `our-proxy` ⇒ either). Mismatch fails loud.
- An **unmodeled `resolvedFrom`** (open-union tail, e.g. `crates-io`) fails loud — extend
  the matrix explicitly rather than guess a credential policy.

## Ownership boundaries (coordinate before wiring the concrete endpoints)

- **proxy** (host / serve semantics) = skit-mgr.
- **access rules** (tier → token, 401/403) = license-mgr.
- **current tier assignments** (which package is public/licensed) = snapshot-mgr.
- The **policy lock** (Option 2) is owner-confirmed; distkit only *models* the orthogonal
  axes and derives the directive.

## Known gap (out of scope here)

- **`gitlab-pypi` PUBLISH** (twine → GitLab PyPI index) is NOT implemented. The pip adapter
  covers *install* only; a `twine`-style publish adapter is a follow-up (see
  `src/adapters/pip.ts` header `TODO(gitlab-pypi publish)`).
