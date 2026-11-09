# distkit — Ecosystem-Neutrality Audit + Closure SSOT Gap Analysis (Phase 1)

> **Status:** ANALYSIS / DESIGN only — **zero code changes**. For distkit-mgr review.
> **Mandate:** owner decision `distkit-mgr-DECISION-distkit-ecosystem-neutral-lock-SSOT-2026-08-09`.
> Principle: **npm is a DEFAULT, not a privilege.** All ecosystems (npm/pypi/java/c#) are
> first-class equals; the lockfile is the shared artifact for skit/snapshot/glpkg; distkit is
> the single lock-tooling SSOT (schema + lock reader/writer + resolver + routing-matrix +
> release + closure tools + ecosystem adapters).
> **Audit criterion:** is another ecosystem treated as an equal first-class citizen, or does
> npm get a special path / hard branch / implicit assumption? *A replaceable default is fine;
> a privilege / baked-in assumption is not.*
> **Scope audited:** `packages/schema/src/*` + `packages/core/src/*` (non-test). All file:line
> refs are from the committed source at audit time (HEAD `2ef32b2`).

---

## Part A — npm-privileging audit

Legend — **bias type**: `version-model` (npm's semver assumed universal) · `closed-vocab`
(only npm/pypi expressible) · `hard-branch` (per-origin `if npm…`) · `default-literal`
(npm literal baked into a shared path) · `naming` (npm label with a broader meaning) ·
`cosmetic` (ordering, no behavioral privilege).

| # | Prio | File:line | Bias type | Why it privileges npm | Neutralization |
|---|---|---|---|---|---|
| **H1** | **High** | `core/src/semver.ts` (whole module: `SEMVER_RE` L37–38, `parseSemver` L48, `isExactVersion` L66–68, `compareSemver` L116, `satisfiesRange` L141–195, `bumpVersion` L218+) → consumed by `core/src/version.ts:75` (`bumpVersion`), `core/src/preflight.ts:17,149,163` (`parseSemver`/`satisfiesRange`), `core/src/publish.ts:29` + `assertExactVersions`; schema `types.ts:191` (`version` = "exact semver") | version-model | The **version scheme is hard-wired to semver**, which is npm-native. The exact-version gate, forward-only bump, prerelease-promotion + range checks all assume `major.minor.patch(-pre)(+build)`. PyPI (PEP 440: `1.0rc1`, `2023.1`, epochs `1!2.0`), Maven, NuGet versions are **rejected** by `parseSemver` → a non-npm release cannot pass the gate. This is the single deepest bias. | Introduce a pluggable **`VersionSchemePort`** (`parseExact`, `compare`, `bump`, `satisfies`, `classifySpec`) injected per ecosystem. Ship a `semverScheme` adapter as the **default** (npm), plus a `pep440Scheme` for pypi. `bumpVersion`/preflight/exact-gate call the port, never `semver.ts` directly. Lock stays version-string-neutral (already: `isLockEntry` only checks `typeof version === 'string'`). |
| **H2** | **High** | `core/src/routing-matrix.ts`: `RoutingRow.ecosystem: Extract<Ecosystem,'npm'\|'pypi'>` L100; `defaultInstaller` L219–224 (only npm→npm, pypi→pip, else throw); `assertEcosystem` L239; `resolveInstallDirective` branches L267–305; `our-proxy`/`gitlab-*` rows hard-code `ecosystem:'npm'` L149/L173/L197 | closed-vocab / hard-branch | The routing matrix is **structurally closed to npm+pypi**. `RoutingRow.ecosystem` is a 2-value `Extract`, `defaultInstaller` is a 2-branch `if`, and `resolveInstallDirective` enumerates only 5 known origins. A java (`gitlab-maven`, `maven-central`) or c# (`nuget-public`) package cannot be expressed as first-class — it fails loud. npm/pypi are the only "real" ecosystems. | Make the matrix **data-driven**: an `ECOSYSTEM_INSTALLER` map (ecosystem → default installer) + a `PUBLIC_ORIGIN` table (origin → {canonicalUrl, ecosystem}) instead of `if`-chains. `RoutingRow.ecosystem: Ecosystem` (open). Keep npm/pypi as seeded rows; new ecosystems register a row/adapter, not a code edit. (Partly gated on H2-schema below.) |
| **H2-schema** | **High** | `schema/src/constants.ts`: `RESOLVED_FROMS` L57–63 (`npmjs-public`,`our-proxy`,`gitlab-direct`,`pypi-public`,`gitlab-pypi`); `INSTALLERS` L50–55; `DEPENDENCY_SOURCES` L65–69 | closed-vocab | The **known-origin vocabulary is npm+pypi-shaped**: `gitlab-direct` is implicitly npm, `gitlab-pypi` is pypi; there is **no `gitlab-maven`/`gitlab-nuget`/`maven-central`/`nuget-public`**. The gitlab origin was "forked" per-ecosystem for pypi but nothing else, so npm+pypi are privileged over java/c#. | Two options: (a) **orthogonalize** — a single `gitlab-registry` origin + the separate `ecosystem` field (drop the per-ecosystem origin fork), so `resolvedFrom × ecosystem` is truly 2 axes; or (b) keep per-ecosystem origins but **generate** them from `ECOSYSTEMS` so every ecosystem gets symmetric `gitlab-{eco}` / `{eco}-public`. Prefer (a) — fewer values, no fork asymmetry. Additive (open tail already allows new values). |
| **H3** | **High** | *(gap, not a line)* — no closure resolver in `core/src`; `writeLock` (`core/src/writer.ts`) consumes a pre-computed `ResolvedPackageInput[]`; `preflightClosure` consumes a pre-computed `PreflightEntry[]` | SSOT-gap | Transitive **closure resolution lives entirely in consumers** (snapshot & skit each reimplement the tree walk + version resolution). This violates decision principle (3) "lock tooling = single SSOT, no per-consumer reimplementation" and is where npm-shaped resolution logic hides in each consumer. | See **Part B** (closure resolver). Own the walk in distkit behind an ecosystem-adapter contract. |
| **M1** | Med | `schema/src/helpers.ts:79–91` (`resolveGroupAndUrl`: `if npmjs-public` L84, `if pypi-public` L87) | hard-branch | Public-origin invariant is applied via **per-origin `if` branches**. It's currently balanced (npmjs + pypi symmetric), but adding a 3rd public origin needs a code edit; the two public origins are special-cased rather than table-driven. | Drive from a `PUBLIC_ORIGIN_URL: Record<ResolvedFrom, string>` map (keyed by the `PUBLIC_RESOLVED_FROMS` members). `resolveGroupAndUrl` becomes: `if (map[resolvedFrom]) return {group:null, url:map[resolvedFrom]}`. Same for `isLockEntry` (guards.ts L115–126). Removes the fork, keeps every public origin equal + extensible. |
| **M2** | Med | `core/src/writer.ts:98` (`input.url ?? NPMJS_PUBLIC_REGISTRY_URL`) | default-literal | The **npmjs URL is the generic fallback** in the shared write path — even for a `pypi-public` entry (it is overridden by `resolveGroupAndUrl`, so harmless behaviorally, but symbolically npm-privileging: npm's URL is "the default url" for all origins). | Pass a neutral sentinel (e.g. `''`) since public origins override it and non-public origins are guaranteed non-empty by the guard above the call; or refactor `resolveGroupAndUrl` so public origins don't require a `url` argument at all. |
| **M3** | Med | `schema/src/types.ts:140` (`KnownDependencySource='npm'\|'proxy'\|'gitlab'`), L143–152 (doc: "`npm` … read it as native-registry"); `schema/src/constants.ts:65–69` | naming | The `DependencySource` value **literally named `'npm'` means "the ecosystem's NATIVE registry"** (npmjs for npm, PyPI for pypi). The name privileges npm as the archetype of "native registry". Consumers writing pypi closures pass `source:'npm'` to mean PyPI — confusing and npm-centric. | Introduce a neutral value `'native'` (or `'native-registry'`) as the first-class name; retain `'npm'` as a **deprecated alias** (open union already tolerates it). Update docs so the archetype is ecosystem-neutral. Low code risk (open union), consumer-facing rename. |
| **M4** | Med | `core/src/publish.ts:96–98` (`defaultArtifactFileName` → `${safe}-${version}.tgz`) | default-literal | The default generic-artifact filename ends in **`.tgz`** (npm's tarball extension). Even though the generic artifact is distkit's own container (tar.gz holding manifest+lock+artifacts), the `.tgz` default reads as an npm assumption for non-npm packages. | The container extension is distkit's own → acceptable, BUT make it explicit/ecosystem-neutral (e.g. `.distkit.tgz` or an injected `artifactFileName`, already supported at `publish.ts:66`). Downgrade to note if owner deems the container npm-agnostic. |
| **L1** | Low (accept) | `schema/src/helpers.ts:123,127` + `types.ts:66,104` + `core/src/resolver.ts:86,154` (`ecosystem ?? 'npm'`, C4) | default-literal | `ecosystem` defaults to `'npm'` when unspecified. | **Acceptable per principle** (npm as replaceable default). Keep — but verify no *downstream* code treats the defaulted-npm as a privilege (it doesn't today; the value flows into the open `Ecosystem`). Document as an intentional default, not a privilege. **✅ W9 (Phase-1):** documented as an INTENTIONAL replaceable default (not a privilege) — any entry may set `ecosystem` explicitly to route as a first-class equal; the defaulted value flows into the open `Ecosystem` with no downstream special-casing. Doc comments at the `resolver.ts:154` / `resolve.ts` / `walk.ts:46` C4 sites. |
| **L2** | Low (accept) | `core/src/version.ts:70` (`tagPrefix='v'`) | cosmetic | Git tag prefix defaults to `v`. | Git convention, ecosystem-agnostic, injectable. No action. |
| **L3** | Low | `schema/src/constants.ts:50–55,57–63` (arrays list npm-family first) | cosmetic | npm values appear first in `INSTALLERS`/`RESOLVED_FROMS`. | Ordering only, no behavioral privilege. No action (or sort for neutrality optics). |
| **L4** | Low | `core/src/routing-matrix.ts:122–132` (npmjs-public is row #1) | cosmetic | The matrix lists npmjs-public first. | Presentation only. No action. |

### Part A summary
- **High: 4** (H1 version-model, H2 routing-matrix closed-vocab, H2-schema origin vocab, H3 closure gap).
- **Med: 4** (M1 public-origin branches, M2 npmjs fallback literal, M3 `npm` source label, M4 `.tgz` default).
- **Low/accept: 4** (L1 C4 default, L2 tagPrefix, L3/L4 ordering).
- **Core bias theme:** the LOCK format is already ecosystem-neutral (version is an opaque string;
  `isLockEntry` imposes no scheme). The privileging concentrates in the **RELEASE/RESOLVE layer**:
  (1) the **version scheme** (semver assumed universal — H1) and (2) the **origin/installer
  vocabulary + routing matrix** (hard-wired to npm+pypi — H2/H2-schema). Fixing those two makes
  distkit genuinely ecosystem-plural.

---

## Part B — Closure resolver gap analysis

### B.1 Current state (what exists / what's missing)

**Exists in distkit today:**
- `writeLock(inputs: ResolvedPackageInput[], opts)` — merges/dedups/sorts a **pre-resolved**
  closure into a `LockfileV2`. Deterministic, version-scheme-neutral.
- `resolveRoutingForPackage(name, registryModel, opts)` — routing for **one** package
  (`{group,url,ecosystem}`); no tree walk.
- `resolveGroupAndUrl` / `resolvePackageOrigin` — per-package origin resolution helpers.
- `preflightClosure(closure: PreflightEntry[], …)` — probes a **pre-supplied** closure.

**Missing in distkit (the gap):**
- No manifest **dependency parsing** (which deps does `@ist/beta` declare?).
- No **version resolution** (spec `^1.2` → exact `1.2.7` against a registry).
- No **transitive tree walk** (expand deps-of-deps, detect cycles, dedupe).
- No **ecosystem adapter** abstraction to do the above per ecosystem.

→ Consequence: every consumer (snapshot, skit) currently owns its own closure resolver. That is
exactly the per-consumer reimplementation the owner decision forbids, and it is where npm-shaped
resolution logic hides.

### B.2 Options

**Option 1 — distkit OWNS an ecosystem-adapter-based closure resolver.**
distkit defines an `EcosystemAdapter` port and a generic transitive walker; each ecosystem
(npm, pypi, …) is an adapter. Sketch (design only):
```
interface EcosystemAdapter {
  ecosystem: Ecosystem
  parseDependencies(manifest): DeclaredDep[]        // deps + specs from a manifest
  resolveVersion(name, spec): Promise<string>       // spec -> exact (uses VersionSchemePort)
  fetchDependencies(name, version): Promise<DeclaredDep[]>  // transitive metadata
}
// distkit owns: walk(roots, adapters) -> ResolvedPackageInput[]  (+ cycle detect, dedupe)
```
- **Neutrality:** ✅ highest — npm is one adapter among equals; the walk/dedup/lock pipeline is
  shared SSOT; H1 (version scheme) plugs in via the adapter.
- **Effort:** ✅✅✅ high — needs real per-ecosystem adapters (npm registry API, PyPI JSON API,
  version resolution per scheme), network I/O (→ `./adapters` boundary), caching, error taxonomy.
- **Risk:** medium-high — version resolution semantics differ per ecosystem; must not regress
  snapshot/skit’s existing resolvers; network + determinism concerns.

**Option 2 — distkit provides the unified INTERFACE + adapter CONTRACT; consumers still supply
the closure.** Formalize today's implicit arrangement: distkit owns the closure **type contract**
(`ResolvedPackageInput[]`, already), the **merge/dedup/sort/validate** (already), and defines the
`EcosystemAdapter` **interface** — but consumers implement the walk/resolution and hand distkit
the result.
- **Neutrality:** ⚠️ partial — the *contract* is neutral, but the resolution logic (where npm bias
  lives) stays in each consumer; principle (3) only half-satisfied.
- **Effort:** ✅ low — mostly documenting/typing the contract that exists.
- **Risk:** low — no behavioral change.

### B.3 Recommendation — phased hybrid (Option 2 interface → Option 1 ownership)

1. **Phase 1a (now, low risk):** land the `EcosystemAdapter` + `VersionSchemePort` **interfaces**
   in distkit (Option 2 shape) and the neutralization worklist below. This fixes the *contract*
   and unblocks H1/H2 without a big resolver build.
2. **Phase 1b:** extract a **generic transitive walker** in distkit (`walk(roots, adapters)`),
   version-scheme-neutral, driving injected adapters. distkit owns the algorithm; adapters own
   node-expansion. This is Option 1's skeleton.
3. **Phase 2 (consumer adoption):** implement the **npm adapter** by **promoting snapshot's
   existing closure resolver** into distkit as the reference `EcosystemAdapter<npm>` (see B.4),
   then a pypi adapter. Consumers stop reimplementing; they inject/consume distkit's walker.

Rationale: Option 1 is the north star per the decision (centralize closure logic), but a
big-bang resolver is high-risk. The hybrid delivers neutrality (interfaces + walker owned by
distkit, npm = just an adapter) while staging the expensive per-ecosystem work behind stable
contracts.

### B.4 snapshot promote note
snapshot already has a working closure resolver (separate recon pending). It is the natural
**reference npm `EcosystemAdapter`**: promote its tree-walk + version-resolution into distkit,
splitting the ecosystem-neutral walk skeleton (→ core) from the npm-specific node expansion
(→ npm adapter). Confirm with snapshot-mgr in Phase 2: (a) is its resolver npm-only or already
multi-source, (b) does it emit `ResolvedPackageInput[]`-compatible output, (c) network/caching
assumptions. This turns a consumer reimplementation into the SSOT reference adapter.

---

## Part C — Neutralization worklist (prioritized)

| ID | Prio | Item | Difficulty | Depends on / notes |
|---|---|---|---|---|
| W1 | **High** | Extract `VersionSchemePort` (parse/compare/bump/satisfies/classify); make `semver.ts` the default `semverScheme` adapter; route `version.ts`/`preflight.ts`/exact-gate through the port | **Hard** | H1. Add `pep440Scheme` later. Lock already neutral. Breaking-ish to release-engine call sites (internal). |
| W2 | **High** | Make routing-matrix data-driven + ecosystem-open: `ECOSYSTEM_INSTALLER` map, `PUBLIC_ORIGIN` table, `RoutingRow.ecosystem: Ecosystem` | Medium | H2. Coordinated with W3. Keep drift-guard test. |
| W3 | **High** | Orthogonalize origin vocabulary: single `gitlab-registry` + separate `ecosystem` (drop `gitlab-pypi` fork) OR generate `gitlab-{eco}`/`{eco}-public` from `ECOSYSTEMS` | Medium | H2-schema. Additive; keep deprecated aliases for `gitlab-pypi`. Needs skit-mgr (proxy) + snapshot-mgr sign-off (Phase 2). |
| W4 | **High** | Define `EcosystemAdapter` + closure `walk()` interfaces in distkit (Option 2 shape) | Medium | H3 / Part B.3 step 1. |
| W5 | Med | Table-drive `resolveGroupAndUrl` + `isLockEntry` public-origin invariant via `PUBLIC_ORIGIN_URL` map | Easy | M1. Pure refactor; guard tests cover. |
| W6 | Med | Replace `writer.ts:98` npmjs fallback with a neutral sentinel / signature refactor | Easy | M2. Cosmetic-behavioral. |
| W7 | Med | Add neutral `DependencySource` value (`'native'`), deprecate `'npm'` label | Easy | M3. Consumer-facing; coordinate rename window with skit/snapshot. |
| W8 | Med | Make default artifact filename ecosystem-neutral / explicit container ext | Easy | M4. **✅ DONE (Phase-1):** default is now `<pkg>-<version>.distkit.tgz` (`DISTKIT_ARTIFACT_EXT`, `publish.ts`) — distkit's OWN container, not npm's `.tgz`; injected `artifactFileName` remains the primary explicit path. |
| W9 | Low | Document C4 npm-default as intentional (not a privilege); optional array/row reorder | Easy | L1–L4. Docs only. **✅ DONE (Phase-1):** C4 `?? 'npm'` documented as an intentional replaceable default (see L1 note) at `resolver.ts` / `resolve.ts` / `walk.ts` C4 sites. |
| W10 | High | Phase 1b: generic transitive `walk(roots, adapters)` in core; Phase 2: promote snapshot resolver as npm adapter | Hard | H3 / Part B.3 steps 2–3. Cross-manager (snapshot). |

**Suggested Phase-1 order:** W5 → W6 → W2 → W3 (vocabulary + matrix neutral, low/medium risk) →
W4 (interfaces) → W1 (version port, deepest) → W10-1b (walker). W7/W8/W9 opportunistic.
W10-Phase2 + W3 sign-off are Phase-2 (peer managers currently on HOLD per the decision).

---

## Appendix — audit method
- Grepped `packages/{schema,core}/src/**.ts` (non-test) for `npm`/`npmjs`/`semver`/`.tgz`/
  `?? 'npm'`/default literals; read each hit in context. Cross-checked the lock format
  (`isLockEntry`/`isLockfileV2`) to confirm the on-disk artifact is already scheme-neutral, so
  the audit focus is the release/resolve layer, not the lock schema. No code was modified.
