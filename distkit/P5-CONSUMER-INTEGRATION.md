# distkit — P5 Consumer Integration Interface Spec (DRAFT)

> **Status:** DRAFT for distkit-mgr review → then peer-manager (skit-mgr / snapshot-mgr) convening.
> **Scope:** design document only — **no code changes**. Every symbol/signature below is
> transcribed from the ACTUAL published/committed source (schema 0.2.2 `dist/*.d.ts`,
> core `src/index.ts` + `src/adapters/index.ts`, `src/routing-matrix.ts`), not inferred.
> **Baseline:** ADR `decisions/0001-unified-distribution-release-lock.md`; shared schema v2 =
> CONFIRMED; consumer contract inviolable. Companion: `ROUTING-MATRIX.md`.

**One-line goal of P5:** snapshot·skit stop re-implementing the distribution/release pipeline
and adopt distkit — the "owner = only distributor" assumption is removed from code; any author
distributes via their own group/proxy/auth/ecosystem.

---

## 0. Package map

| Package | npm name | Visibility | Role for consumers |
|---|---|---|---|
| schema | `@microwiseai/distkit-schema` **0.2.2** (latest) | **public** (published) | shared type/const/helper/guard SSOT. Direct dep for consumers. |
| core | `@microwiseai/distkit` **0.1.0** | **private, UNPUBLISHED** | writer/reader/resolver/routing-matrix/release engine + `./adapters`. Published only after P5 seam validation. |

Core re-exports the entire schema vocabulary, so **a consumer depending on core need not
also depend on schema** (but may, for types-only use). Core has exactly one runtime dep:
`@microwiseai/distkit-schema@^0.2.2`. The `.` entry is zero-I/O; `./adapters` is the only I/O
boundary (enforced by `adapters-import-boundary.test.ts`).

---

## 1. What distkit EXPOSES (consumer-facing API, exhaustive)

### 1.A `@microwiseai/distkit-schema@0.2.2`

#### Types (`export type`)
| Symbol | Signature (1-line) | Purpose |
|---|---|---|
| `LockfileV2` | `{ lockfileVersion: 2; generatedFor: string; manifestDigest: string; packages: LockEntry[] }` | the v2 lockfile artifact (on-disk shape). |
| `LockEntry` | `{ name; version; installer: Installer; resolvedFrom: ResolvedFrom; group: string\|null; url: string; installTarget: InstallTarget; accessTier: AccessTier; isDirect: boolean; requestedBy: string[] }` | one resolved package (direct+transitive). |
| `RegistryModel` | `Record<string, RegistryEntry>` | scope (`"@ist"`) → routing entry (single-owner default map). |
| `RegistryEntry` | `{ group: string; url?: string; ecosystem?: Ecosystem }` | one scope's routing (ROUTING only; `url` optional; ecosystem omitted ⇒ `'npm'`). |
| `PackageOrigin` | `{ scope: string; name: string; group: string; url?: string; ecosystem?: Ecosystem }` | per-package origin override (decentralization); priority over scope-map. |
| `ResolveFromFn` | `(name: string, source: DependencySource, ecosystem?: Ecosystem) => ResolvedFrom` | **consumer-INJECTED** map from (name, source[, ecosystem]) → install-origin. |
| `DependencySource` | `KnownDependencySource \| (string & {})`; known = `'npm'\|'proxy'\|'gitlab'` | consumer-side per-dep routing INTENT (input to ResolveFromFn; never stored). |
| `Ecosystem` | `KnownEcosystem \| (string & {})`; known = `'npm'\|'pypi'` | package ecosystem axis (drives installer). |
| `AccessTier` | `'public'\|'authenticated'\|'licensed'\|'restricted'` (**CLOSED**) | observed access tier (observation only; authority = license-mgr). |
| `Installer` | `KnownInstaller \| (string & {})`; known = `'npm'\|'glpkg'\|'skit'\|'pip'` | which tool installs. |
| `ResolvedFrom` | `KnownResolvedFrom \| (string & {})`; known = `'npmjs-public'\|'our-proxy'\|'gitlab-direct'\|'pypi-public'\|'gitlab-pypi'` | install-origin (replaces ambiguous `source`). |
| `InstallTarget` | `'cli-global'\|'project-local'` | intended install location. |
| `KnownEcosystem`/`KnownInstaller`/`KnownResolvedFrom`/`KnownDependencySource` | closed unions of the known values | drift-protected known sets. |
| `NpmDependencySource` | `= DependencySource` | **@deprecated 0.2.0** alias (use `DependencySource`). |

#### Constants (`export const`)
| Symbol | Value | Purpose |
|---|---|---|
| `LOCKFILE_VERSION` | `2` | frozen lock version (C2). |
| `NPMJS_PUBLIC_REGISTRY_URL` | `"https://registry.npmjs.org/"` | npmjs-public invariant url. |
| `PYPI_PUBLIC_REGISTRY_URL` | `"https://pypi.org/simple/"` | pypi-public invariant url (0.2.2/M2). |
| `PUBLIC_RESOLVED_FROMS` | `["npmjs-public","pypi-public"]` | token-free public origins (C1 SSOT). |
| `ECOSYSTEMS` | `["npm","pypi"]` | known ecosystems. |
| `INSTALLERS` | `["npm","glpkg","skit","pip"]` | known installers. |
| `RESOLVED_FROMS` | `["npmjs-public","our-proxy","gitlab-direct","pypi-public","gitlab-pypi"]` | known origins. |
| `DEPENDENCY_SOURCES` | `["npm","proxy","gitlab"]` | known source intents. |
| `INSTALL_TARGETS` | `["cli-global","project-local"]` | known targets. |
| `ACCESS_TIERS` | `["public","authenticated","licensed","restricted"]` | known tiers. |
| `NPM_DEPENDENCY_SOURCES` | `["npm","proxy","gitlab"]` | **@deprecated 0.2.0** alias. |

#### Helpers (`export function`)
| Symbol | Signature | Purpose |
|---|---|---|
| `resolveGroupAndUrl` | `(resolvedFrom, group: string\|null, url: string) => { group: string\|null; url: string }` | forces public-origin invariant (npmjs/pypi ⇒ group=null + canonical url); else passthrough. |
| `resolvePackageOrigin` | `(scope, name, registry: RegistryModel, origins?: PackageOrigin[]) => { group: string; url?: string; ecosystem: Ecosystem } \| null` | origin-vs-scope-default precedence; `null` when unresolved. |
| `sortLockPackages` | `(packages: readonly LockEntry[]) => LockEntry[]` | total-order sort for determinism. |
| `dedupeRequestedBy` | `(requestedBy: readonly string[]) => string[]` | sort+dedupe parent names. |

#### Guards (`export`)
`isInstaller`, `isResolvedFrom`, `isDependencySource`, `isEcosystem`, `isInstallTarget`,
`isAccessTier` — all `(v: unknown) => v is T`. `isPublicOrigin(resolvedFrom: string) => boolean`.
`isPackageOrigin(v) => v is PackageOrigin`, `isLockEntry(v) => v is LockEntry`,
`isLockfileV2(v) => v is LockfileV2`. `isNpmDependencySource` = **@deprecated** alias.
> `isLockEntry`/`isLockfileV2` enforce the public-origin invariant on READ (npmjs-public AND
> pypi-public: group=null ∧ canonical url) — a mis-pinned public entry is rejected.

---

### 1.B `@microwiseai/distkit` (core) — `.` entry (`src/index.ts`)

#### Resolver (author-parameterized ROUTING only — no bundled owner group / proxy url)
| Symbol | Signature | Purpose |
|---|---|---|
| `resolveRoutingForPackage` | `(name: string, registryModel: RegistryModel, opts?: { requireUrl?: boolean; origins?: readonly PackageOrigin[] }) => PackageRouting` | model-level per-package router; returns `{ scope; group; url?; ecosystem }`. Throws on unscoped/unresolved/empty-group/(requireUrl & no url). |
| `deriveRoutingScopes` | `(registryModel: RegistryModel, extraScopes?: readonly string[], origins?: readonly PackageOrigin[]) => string[]` | deterministic scope set = registry ∪ overlay ∪ origins (deduped, sorted, shape-filtered). **The model-level SSOT that skit's `deriveProxyRoutingScopes` (.npmrc layer) adapts.** |
| `resolveRegistryEntry` | `(name, registryModel, opts?: { requireUrl?: boolean }) => { scope; group; url }` | **@deprecated** (Round2) thin wrapper; v0.1.x shape (no `ecosystem`), ignores origins. |
| `scopeOf` | `(pkgName: string) => string \| null` | extract `"@scope"` verbatim (no case/NFC normalization); `null` if unscoped/malformed. |
| type `PackageRouting` | `{ scope: string; group: string; url: string \| undefined; ecosystem: Ecosystem }` | resolver output (routing + ecosystem; never access tier / resolvedFrom). |
| types `ResolveRoutingOptions`, `ResolveRegistryOptions`, `ResolvedRegistryRouting` | option/return shapes | — |

#### Lock reader / writer / serialization
| Symbol | Signature | Purpose |
|---|---|---|
| `writeLock` | `(inputs: readonly ResolvedPackageInput[], opts: WriteLockOptions) => LockfileV2` | deterministic lock producer; merges (name,version) dups (requestedBy union), forces public-origin invariant, fail-loud on non-public missing url / ambiguous identity. |
| `parseLock` | `(input: string \| unknown) => FrozenLockfileV2` | parse+validate via `isLockfileV2`; returns `Readonly<LockfileV2>`. Throws on invalid. |
| `verifyAgainstManifest` | `(lock: LockfileV2, manifest: ManifestInput) => void` | throws if `manifestDigest` ≠ recomputed digest. |
| `readLock` | `(input: string \| unknown, manifest: ManifestInput) => FrozenLockfileV2` | `parseLock` + `verifyAgainstManifest`. |
| `serializeLock` | `(lock: LockfileV2) => string` | canonical JSON string (byte-identical for identical input). |
| `serializeLockfile` | `= serializeLock` | alias. |
| `canonicalStringify` | `(value: unknown) => string` | canonical JSON primitive. |
| `computeManifestDigest` | `(manifest: ManifestInput) => string` | `"sha256:…"` over canonical manifest. |
| type `FrozenLockfileV2` | `Readonly<LockfileV2>` | — |
| type `ResolvedPackageInput` | `{ name; version; installer; source: DependencySource; group?; url?; installTarget; accessTier; isDirect; requestedBy[] }` | **writer input** (consumer supplies). |
| type `WriteLockOptions` | `{ generatedFor: string; manifestDigest: string; resolveFrom: ResolveFromFn }` | writer options (consumer injects `resolveFrom`). |
| type `ManifestInput` | `string \| Record<string, unknown> \| readonly unknown[]` | manifest for digesting. |

#### Routing matrix (AI-legible SSOT — see `ROUTING-MATRIX.md`)
| Symbol | Signature | Purpose |
|---|---|---|
| `resolveInstallDirective` | `({ resolvedFrom: ResolvedFrom; accessTier: AccessTier; ecosystem: Ecosystem }) => InstallDirective` | **the single credential/url-source policy decision.** Fail-loud on unmodeled origin/ecosystem or [EC] mismatch. |
| `ROUTING_MATRIX` | `readonly RoutingRow[]` (8 canonical rows) | the structured table (drift-guarded by test). |
| `RoutingMatrixError` | `Error & { code: 'ROUTING_MATRIX' }` | fail-loud error. |
| type `InstallDirective` | `{ tokenRequirement: 'none'\|'entitlement'\|'gitlab-pat'; urlSource: 'canonical-npmjs'\|'canonical-pypi'\|'proxy'\|'gitlab-registry'; installer: Installer; canonicalUrl: string \| null }` | the resolved directive. |
| types `RoutingRow`, `TokenRequirement`, `UrlSource`, `AccessTierScope` | matrix row/enum shapes | — |

#### Release engine (`.` entry — pure logic + injection ports)
| Symbol | Signature | Purpose |
|---|---|---|
| `publishRelease` | `(input: ReleaseInput, ports: ReleasePorts) => Promise<ReleaseResult>` | full release flow (version plan → exact-version gate → anon preflight → tarball → idempotency → gated upload → git → access-sync). |
| `planVersionBump` | `(opts: PlanVersionBumpOptions) => VersionBumpPlan` | pure forward-only version plan. |
| `applyReleasePlan` | `(plan: VersionBumpPlan, git: GitPort) => Promise<void>` | commit→tag→push via GitPort. |
| `applyManifestVersion` | `<T>(manifest: T, nextVersion: string) => T` | pure manifest version set. |
| `assertExactVersions` | `(specs: readonly VersionSpec[]) => void` | exact-version gate (no range/latest). |
| `preflightClosure` | `(closure: readonly PreflightEntry[], registry: PreflightRegistryPort, opts?: PreflightOptions) => Promise<void>` | anonymous closure probe; 401/404/prerelease/range → block. |
| `checkIdempotency` | `(ref, localDigest, registry: GenericRegistryPort) => Promise<IdempotencyOutcome>` | immutable-publish check. |
| `syncAccess` | `(request: AccessSyncRequest, license: LicenseAccessPort) => Promise<void>` | access-sync; any failure → `AccessSyncCoordinationError` (surfaced). |
| semver: `parseSemver`,`isExactVersion`,`classifySpec`,`compareSemver`,`satisfiesRange`,`bumpVersion` | see `semver.ts` | version primitives. |
| errors: `ReleaseError`,`SemverError`,`PublishGateError`,`ImmutablePublishError`,`AccessSyncCoordinationError` | branch on `.code` | fail-loud typed errors. |
| `genericArtifactPath` | `(ref: GenericArtifactRef) => string` | `/generic/{pkg}/{version}/{file}` path contract. |
| ports (interfaces): `GitPort`,`PreflightRegistryPort`,`GenericRegistryPort`,`TarballPort`,`LicenseAccessPort`,`ManifestWritePort`,`AuthProvider` | injection seams | consumers/adapters implement. |
| key input/output types | `ReleasePorts`,`ReleaseInput`,`ReleaseResult`,`VersionSpec`,`PreflightEntry`,`AccessSyncRequest`,`BumpAction`,`VersionBumpPlan` | — |

`BumpAction` = `{type:'major'}\|{type:'minor'}\|{type:'patch'}\|{type:'prerelease';preid?}\|{type:'explicit';version}`.

#### `AuthProvider` seam
`AuthProvider = { headersFor(target: AuthTarget): Record<string,string> \| Promise<…> }`,
`AuthTarget = { group?: string; url?: string }`. Upload path only — **never** the anonymous preflight.

---

### 1.C `@microwiseai/distkit/adapters` (real I/O — the only I/O boundary)

| Adapter / export | Shape | Purpose |
|---|---|---|
| `runRelease` | `(input: ReleaseInput, adapters: RunReleaseAdapters, opts: RunReleaseOptions) => Promise<RunReleaseResult>` | assembly: ReleaseMode (`'plan'\|'dry-run'\|'execute'`) + gates `allowPush`/`allowPublish` (default **false**) + L1 manifest-write ordering. |
| `ReleaseModeGateError` | `Error & { code:'RELEASE_MODE_GATE' }` | thrown when a gated push/publish is attempted while disallowed. |
| `DeterministicTarballAdapter`, `buildTarball` | `TarballPort` impl | hand-rolled deterministic tar.gz + sha256 (zero-dep). |
| `GitPortAdapter` (+`GitTagConflictError`,`GitCommandError`,`GitAdapterOptions`) | `GitPort` impl | real git (child_process); tag idempotency (M1). |
| `FsManifestWriteAdapter` (+`replaceManifestVersion`,`ManifestVersionFieldMissingError`) | `ManifestWritePort` impl | fs manifest version write (format-preserving). |
| `AnonymousAuth`,`BearerTokenAuth`,`EnvTokenAuth` (+`TokenSource`,`BearerAuthOptions`,`EnvAuthOptions`) | `AuthProvider` impls | upload-path credentials (injected token source). |
| `FetchPreflightRegistryAdapter` (+`FetchPreflightOptions`,`ProbeUrlBuilder`) | `PreflightRegistryPort` impl | **structurally anonymous** HEAD-first probe (no AuthProvider field). |
| `FetchGenericRegistryAdapter` (+`FetchGenericOptions`,`GenericUrlResolver`,`GenericTokenSource`) | `GenericRegistryPort` impl | HEAD via read-proxy; PUT via GitLab publish host (split). |
| `resolveGitlabProjectIdByPath`,`gitlabGenericArtifactUrl`,`makeGitlabGenericPutResolver` (+`GitlabProjectIdOptions`,`GitlabPutResolverOptions`) | helpers | group-path → numeric project id (memoized) + GitLab generic PUT url. |
| `FetchLicenseAccessAdapter` (+`FetchLicenseAccessOptions`,`PatSource`,`WithDepsResponse`,`LicenseAccessErrorCode`) | `LicenseAccessPort` impl | real `POST /api/admin/package-access/with-deps` (Bearer PAT injected); 201+skippedDeps surfaced. |
| `PlaceholderLicenseAccessPort`,`NoopLicenseAccessPort`,`LicenseAccessNotImplementedError`,`LicenseAccessRequestError`,`LicenseAccessSkippedDepsError`,`splitScopedName`,`DEFAULT_LICENSE_API_BASE_URL`,`PACKAGE_ACCESS_WITH_DEPS_PATH` | placeholders/errors/consts | license seam support. |
| `PipInstallAdapter` (+`PipInstallError`,`redactUrlCredentials`,`PipInstallRequest`,`PipAdapterOptions`) | thin pip-install I/O | `pip install` (injected cmd/cwd/env/index-urls; credential redaction). **install only.** |
| types `ReleaseMode`,`RunReleaseAdapters`,`RunReleaseOptions`,`RunReleaseEffects`,`RunReleaseResult` | — | assembly shapes. |

---

## 2. What CONSUMERS must WIRE (per role)

### 2.A skit (first adopter)
1. **Implement its own `ResolveFromFn` (with the `ecosystem` param)** that knows skit's
   `NPMJS_NATIVE_SCOPES` → returns `ResolvedFrom` (e.g. native scope + source `'npm'` ⇒
   `'npmjs-public'`; ecosystem `'pypi'` + source `'npm'` ⇒ `'pypi-public'`; source `'proxy'` ⇒
   `'our-proxy'`; source `'gitlab'` ⇒ `'gitlab-direct'`/`'gitlab-pypi'`). **Inject into
   `writeLock` via `WriteLockOptions.resolveFrom`.** (Signature target: `(name, source, ecosystem?) => ResolvedFrom`.)
2. **Convert skit's existing `deriveProxyRoutingScopes` (.npmrc layer) into an ADAPTER over
   core `deriveRoutingScopes` (model layer)** — keep the naming layer-split (core = model
   SSOT `resolveRoutingForPackage`/`deriveRoutingScopes`; skit-cli = `.npmrc` projection
   `deriveProxyRoutingScopes`). skit stops owning the scope-union algorithm.
3. **Adopt core lock reader/writer** (`writeLock`/`serializeLock`/`parseLock`/`readLock`/
   `computeManifestDigest`) → produce **byte-identical** lockfiles; retire skit's re-impl.
4. **Install-time token decision = `resolveInstallDirective`** (Option 2): `our-proxy+public`
   ⇒ `tokenRequirement:'none'` (anonymous), `our-proxy+non-public` ⇒ `'entitlement'`;
   public origins always `'none'` (C1); gitlab-* ⇒ `'gitlab-pat'`. skit injects the token per
   the returned directive (currently skit decides ad hoc).
5. (Optional now) drive `pip` installs via `PipInstallAdapter` for `ecosystem:'pypi'` closures.

### 2.B snapshot
1. **Adopt core lock writer + resolver** (`writeLock` + `resolveRoutingForPackage`/
   `resolveGroupAndUrl` via the writer) → replace snapshot's self-reimplemented lock/routing
   production. Snapshot supplies `ResolvedPackageInput[]` + its own `ResolveFromFn`.
2. Reuse the same `computeManifestDigest`/`serializeLock` for integrity + determinism.
3. Tier assignment stays snapshot-mgr's domain (fed as `accessTier` observation into inputs).

---

## 3. Invariants / gates (must uphold on adoption)

- **C1 — token-free public path, no regression.** `PUBLIC_RESOLVED_FROMS`/`isPublicOrigin`/
  `resolveInstallDirective` (public ⇒ `none`) are the SSOT. **Adopting requires a one-time
  no-token-regression QA (C5)** — verify anonymous public install still works after cutover.
- **C2 — `lockfileVersion` stays `2`.** No `v3`. Model opening (0.2.0/0.2.2) is additive; the
  on-disk shape is unchanged.
- **C3 — `RegistryModel` single-owner default-map remains valid.** Legacy `{group,url?}`
  entries and 2-arg `ResolveFromFn` call sites are unchanged; origins are additive.
- **C4 — `ecosystem` omitted ⇒ `'npm'`; `AccessTier` CLOSED.** Ecosystem/Installer/ResolvedFrom/
  DependencySource are open-tail; AccessTier/InstallTarget are fixed.
- **Gates:** real publish (`putGeneric`) / real push / real PAT injection / version bump /
  new-repo creation = **OWNER GATE**. `runRelease` keeps `allowPush=false`,`allowPublish=false`
  by default; real actions sit behind explicit flags + owner approval. CI/unqualified =
  mock/fixture only (real network is `DISTKIT_E2E=1` opt-in).

---

## 4. Migration sequence

1. ✅ schema `0.2.2` published (latest); core ready (private, `^0.2.2`).
2. **skit adopts first** (§2.A) → validate the seam:
   - byte-identical lockfile vs skit's current output (diff = 0),
   - **C1 no-token public-install regression QA (mandatory, C5)**,
   - `resolveInstallDirective` token decisions match skit's current behavior for each
     resolvedFrom×tier.
3. **snapshot adopts** (§2.B) after skit seam is green.
4. **Publish core** (`@microwiseai/distkit`) — owner gate; only once both first-adopters
   validate the interface (incident-safe: prepack build + local dist grep + `npm pack` double-check).

---

## 5. Ownership boundaries + open items to confirm at each

| Boundary | Owner | Open item to confirm before wiring |
|---|---|---|
| proxy (host / serve semantics) | **skit-mgr** | the real **proxy index-url path** (`urlSource:'proxy'` concrete URL) for both npm + pypi; how `deriveProxyRoutingScopes` maps onto `.npmrc`. |
| access rule (tier → token, 401/403) | **license-mgr** | the **entitlement token real injection format** (`tokenRequirement:'entitlement'`): header vs index-url-embed vs env; token issuance endpoint for install-time. |
| current tier assignment | **snapshot-mgr** | which packages are `public` vs `licensed` (feeds `accessTier` observation). |
| schema / core | **distkit-mgr** | routing-matrix as SSOT; lock/reader/writer/resolver contracts. |
| **gitlab-pypi PUBLISH gap** | skit-mgr + snapshot-mgr | `twine → GitLab PyPI` publish is **NOT implemented** (pip adapter = install only; see `adapters/pip.ts` `TODO(gitlab-pypi publish)`). Who owns pypi-format artifact production + upload, and does it reuse the ReleaseMode publish gate? |

---

## 6. Open questions for peer managers

**To skit-mgr:**
1. Does skit's CURRENT `ResolveFromFn` signature match core's
   `(name, source, ecosystem?) => ResolvedFrom` — specifically, is the `ecosystem` param
   present/threaded, and do skit's returned values map onto the 5 `KnownResolvedFrom` (incl.
   `pypi-public`/`gitlab-pypi`)?
2. Does skit's current `deriveProxyRoutingScopes` signature/semantics reduce to a projection of
   core `deriveRoutingScopes(registryModel, extra?, origins?)` (union, dedupe, sort, shape-filter)?
   Any divergence (case/NFC normalization, extra inputs)?
3. Will skit adopt `resolveInstallDirective` as the install-time token authority, or keep its own?
   If keeping, can we assert equivalence per row (Option 2)?
4. Entitlement token injection format at install time (aligns with license-mgr §5)?
5. Real proxy index-url path(s) for npm + pypi (the `urlSource:'proxy'` resolution)?

**To snapshot-mgr:**
1. Is snapshot's CURRENT lock production `lockfileVersion: 2` and byte-compatible with
   `writeLock`/`serializeLock` (field set, ordering, requestedBy dedupe, public-origin invariant)?
2. Does snapshot produce any `pypi`/`pypi-public` entries today, or npm-only (affects M2 exercise)?
3. Will snapshot inject its own `ResolveFromFn`, or reuse skit's convergence pattern?
4. Confirm tier→`accessTier` observation feed (which authority stamps it into inputs).

**To license-mgr (via distkit-mgr):**
1. Install-time entitlement token: issuance endpoint + injection format (header vs URL-embed).
2. Confirm proxy 401/403 semantics align with `resolveInstallDirective` tokenRequirement.
