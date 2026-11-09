# Phase-2b — snapshot cutover onto distkit's npm `EcosystemAdapter` (B2)

> **Status:** DESIGN / HANDOFF SPEC — no code. Prepares the concrete ask for
> **snapshot-mgr** (+ **proxy** / **license-mgr** owners) for when the owner
> un-HOLDs Phase-2b. **This doc does not notify anyone** — it is the spec to hand
> over.
> **Location note:** placed under `packages/core/` next to the other distkit SSOT
> docs (`ECOSYSTEM-NEUTRALITY-AUDIT.md`, `ROUTING-MATRIX.md`) so the adapter
> contract + its adoption spec live together. Mirror into
> `architecture/notes/` if the owner prefers cross-repo visibility.
>
> **Basis:**
> - P2-1 recon (snapshot's npm resolution lives in **registry-proxy
>   `/resolve-deps`**, not snapshot's TS).
> - B2 adapter committed **`a7a31fe`** — `packages/core/src/adapters/npm.ts`
>   (`PackumentPort`, `createNpmAdapter`, `createFetchPackumentPort`) +
>   `createClosureResolver` / `walkClosure` (`src/closure.ts`, `src/walk.ts`).
> - ADR 0002 (2-layer authored manifest → generated lock) + the `closure.ts`
>   `EcosystemAdapter` contract.
> - Owner decision **B2**: distkit owns npm closure resolution **client-side**;
>   access-gating stays at **fetch/install** time (proxy/license-mgr).

---

## 0. TL;DR

Today snapshot **delegates** npm transitive resolution to the server
(`POST {registry-proxy}/resolve-deps`). Under B2, distkit resolves the npm
closure **client-side** via the injected `PackumentPort` + `walkClosure`. snapshot
keeps ONLY what is genuinely snapshot-domain (its snapshot/skit graph traversal),
turns that into `ClosureRoot[]`, and hands it to distkit's walker. The proxy stops
being a *resolver* and becomes (a) a **packument source** (`GET {registry}/{name}`)
and (b) the **entitlement gate at fetch/install** — unchanged in that role.

```
BEFORE (snapshot owns a client that delegates resolution to the proxy):
  snapshot.traverse* ──► flat npm pin list ──► POST proxy/resolve-deps ──► flat closure
                                                     (server walks + versions + dedupe)

AFTER (B2 — distkit owns resolution; proxy = packument source + fetch gate):
  snapshot.collectRoots ──► ClosureRoot[] ──► distkit walkClosure(roots,{npm}) ──► ResolvedPackageInput[]
                                                   │ npmAdapter.resolveVersion/fetchDependencies
                                                   └─ PackumentPort.fetchPackument ─► GET {registry}/{name}
                                              ──► writeLock / resolveManifestToLock ──► LockfileV2
```

---

## 1. What snapshot changes

### 1.1 KEEP + REFRAME — `traverse*` → a `ClosureRoot[]` collector (snapshot-owned)
snapshot's `traverseSnapshot` / `traverseSkit`
(`packages/core/src/lib/transitive-resolver.ts:149,258`) walk the **snapshot/skit
domain graph** (`extends`, `skits`, `install`, `packages`, `registry`, and
skit.json `dependencies.{npm,skit,cli}`). That is genuinely snapshot-domain and
**stays in snapshot** — but its output changes shape.

- **New responsibility:** produce **`ClosureRoot[]`** (distkit `closure.ts`), one
  root per directly-declared *entry* package, each carrying:
  `{ name, version, ecosystem, manifest, installer?, installTarget?, accessTier? }`.
  - `manifest` = the ecosystem-native manifest the adapter will parse. For npm
    roots this is the `package.json`-shaped object (deps/optional/dev/peer).
    (snapshot currently reads the `skit` field of a packument via
    `fetchSkitManifest` — for npm roots it should provide the package.json shape
    the npm adapter's `parseDependencies` expects.)
  - `ecosystem` = `'npm'` for the npm lane (skit/glpkg lanes → §4).
- **Drop** the flat-pin-list → proxy delegation entirely (see 1.2).

> snapshot's existing cycle guard (`visited*` Sets) + first-writer dedup Maps are
> **superseded** by distkit's walker (which owns cycle-safety + multi-parent
> dedup). Do not port them — they become redundant.

### 1.2 REPLACE — proxy `/resolve-deps` delegation → distkit `walkClosure`
Delete/retire the resolution role of:
- `resolveNpmTransitiveDeps` (`transitive-resolver.ts:351`) — `POST proxy/resolve-deps`.
- `resolveDepsFromLicenseAPI` (`transitive-resolver.ts:520`) — same endpoint via license-api.
- the `resolveTransitive` branch of `resolveAllDependencies` (`:435`).

Replace with:
```ts
import { createClosureResolver } from '@microwiseai/distkit';
import { createNpmAdapter, createFetchPackumentPort } from '@microwiseai/distkit/adapters';

const npm = createNpmAdapter(createFetchPackumentPort({ registryUrl, token }));
const resolve = createClosureResolver({ npm /*, skit, glpkg — §4 */ });
const closure: ResolvedPackageInput[] = await resolve(roots, { includeDev: false });
```
distkit's walker owns: BFS transitive expansion, cycle-safety, multi-parent
`requestedBy[]` merge, deterministic order, fail-loud on a missing adapter/version.

### 1.3 MAP — `ResolvedPackage` → `ResolvedPackageInput`
snapshot's `ResolvedPackage` (`transitive-resolver.ts:29`) is
`{ name, version, isDirect, source:'snapshot'|'skit'|'transitive', requestedBy?: string }`.
distkit's `ResolvedPackageInput` (`core/src/types.ts`) is
`{ name, version, installer, source:DependencySource, group?, url?, installTarget, accessTier, isDirect, requestedBy: string[] }`.

The walker already emits `ResolvedPackageInput` (installer from `ECOSYSTEM_INSTALLER`,
`requestedBy: string[]` merged, `isDirect` correct). snapshot must supply the
**intent** the walker can't infer, via the injected `deriveIntent` hook (or the
N3 `resolveManifestToLock` pipeline, which reads it from a `DistkitManifest`):

| `ResolvedPackageInput` field | Source under B2 |
|---|---|
| `name`, `version`, `isDirect`, `requestedBy: string[]` | distkit walker (multi-parent merged) — **gap closed** vs snapshot's single-parent `requestedBy?`. |
| `installer` | ecosystem default (`npm→npm`) or root/intent override. |
| `source` (`DependencySource`: native/proxy/gitlab) | manifest `resolvedFromIntent` (D3) — **remaps** snapshot's provenance-`source`. |
| `group` / `url` | manifest `registry` scope-map / `packageOrigins` (via `resolveRoutingForPackage`). snapshot has `scopeGroups` (`transitive-resolver.ts:44`) → feed into the manifest `registry`. |
| `installTarget` | root hint / manifest (default `cli-global`). |
| `accessTier` | N4: manifest `accessTier` (publisher declaration) — observation only. |

Cleanest path: snapshot builds a **`DistkitManifest`** (ADR 0002) from its
snapshot/registry data and calls **`resolveManifestToLock(manifest, roots, {npm})`**
(N3) — that joins intent + closure → a digest-bound `LockfileV2` in one call.

### 1.4 ADOPT fail-loud (drop silent degrade)
snapshot currently **swallows** proxy failures and degrades to direct-only
(`transitive-resolver.ts:388-412`, `console.warn`). distkit's walker + adapter are
**fail-loud** (`PackumentResolutionError`, `AdapterMissingError`). snapshot must
surface these as hard errors (a partial closure → a wrong lock). Audit any caller
that relied on partial results.

---

## 2. `PackumentPort` wiring (the injected registry seam)

The adapter is **URL-agnostic**; `createFetchPackumentPort({ registryUrl, token?, fetchImpl? })`
carries the URL + auth. `GET {registryUrl}/{encoded-name}` → the packument
(`{ 'dist-tags', versions }`). Same adapter, three targets:

| Target | `registryUrl` | `token` | Notes |
|---|---|---|---|
| **public npmjs** | a public npm registry base | none | anonymous packument reads (C1 public origins). |
| **our-proxy** | `REGISTRY_PROXY_URL` (`config.ts:11`) | IST session/PAT (`getLicenseKey`) | proxy serves packuments + **gates** (401 unentitled reads — §3a). |
| **gitlab registry** | gitlab npm registry base | GitLab PAT | private group registry. |

**Endpoint confirmation:** the packument shape (`GET {registry}/{name}` →
`{ 'dist-tags', versions }`) is **already served** — snapshot's
`createNpmPackumentResolver` (`packages/install-preflight/src/resolvers.ts:35`) and
`fetchSkitManifest`/`fetchPackageMetadata` already `GET {REGISTRY_PROXY_URL}/{name}`
and read `dist-tags` + `versions`. So the proxy needs **no new endpoint** for
resolution — the adapter consumes the *same* packument the proxy already returns.
What changes is **who walks it** (distkit, not the proxy `/resolve-deps`).

> One shape note for the proxy: the npm adapter's `fetchDependencies` reads
> `versions[version].dependencies` (+ `optionalDependencies`, `peerDependencies`).
> The packument the proxy returns must include per-version `dependencies` maps
> (the standard npm packument does). Confirm the proxy does not strip them.

---

## 3. ★ SIGN-OFF ITEMS — proxy / license-mgr owners

B2 moves npm **closure resolution** client-side. The following boundary decisions
must be confirmed before snapshot cuts over:

- **(a) Entitlement / access-gating stays at FETCH/INSTALL.** Under B2 the adapter
  READS packuments to resolve. Confirm the model: **the proxy still 401s an
  unentitled *packument read*** for a gated package, AND the install/fetch step is
  the authoritative gate. → The **session/PAT token must flow into the
  `PackumentPort`** (`createFetchPackumentPort({ token })`) so gated reads
  authenticate; an unentitled read must **fail-loud** (the adapter already
  surfaces a non-2xx as `PackumentResolutionError`), never silently resolve a
  public subset. **Decision needed:** is metadata (packument) read itself gated,
  or only the artifact fetch? If only the artifact, resolution can read
  anonymously and the gate is purely at install — simpler, but confirm no
  private-metadata leak.
- **(b) Determinism target.** Are transitive deps **exact-pinned** at authoring
  time (so the adapter only ever sees exact versions), or does the adapter
  **resolve ranges live** against the current packument? B2 supports both (exact
  passes through; range → deterministic max-satisfying), **but live range
  resolution is only reproducible if the registry version set is stable** (new
  publishes can change max-satisfying over time). **Recommendation:** pin exact in
  the generated lock (ADR 0002 D4 "2× identical bytes"); re-resolve only on an
  explicit manifest change. Confirm whether snapshot wants a "resolve once → lock
  → frozen install" cadence (recommended) vs live re-resolution.
- **(c) `peerDependencies` modeling.** B2 treats peers as **optional** deps when
  `includePeer` (default on) — a peer miss never fails the walk; no peer-version
  *conflict* resolution. Confirm this matches snapshot's expectation (the proxy
  `/resolve-deps` returned `peerDependencies` separately with `includePeer`).
  Decision: keep peers in the closure (optional) or exclude (`includePeer:false`)?
- **(d) Fate of `/resolve-deps`.** Once resolution is client-side, is
  `POST /resolve-deps` **fully retired for resolution**, or retained for anything
  (e.g. a server-side entitlement pre-check, or non-npm lanes)? Confirm so the
  proxy team can plan deprecation. (Recon: it currently does version-resolve +
  tree-walk + dedupe server-side — all of which B2 subsumes.)

---

## 4. skit / glpkg lanes → their own `EcosystemAdapter`s (follow-up scope)

snapshot already resolves **multiple lanes** — `npm` / `skit` / `glpkg`
(`SkitManifest.dependencies.{npm,skit,cli}`; `installerNameToPackageType`,
`package-resolver.ts:203`). This maps directly onto distkit's **multi-ecosystem
adapter registry**: `createClosureResolver({ npm, skit, glpkg })`.

- **`skit` adapter:** parse a skit's `skit.json`/`skit` field → its `skit`+`npm`
  deps; version-resolve via the same packument port; ecosystem `'skit'` (installer
  `skit`). snapshot's `traverseSkit` logic is the reference for `parseDependencies`.
- **`glpkg` adapter:** generic/gitlab group registry lane.

**Scope:** this doc covers the **npm** lane cutover (B2). The skit/glpkg adapters
are a **separate Phase-2c** follow-up — flagged here so snapshot-mgr sees the full
multi-ecosystem target (npm is the reference; the others follow the same seam).
The skit lane also touches **sidecar ownership** (ADR 0002 D1 `PackageOrigin`
skit→distkit) — peer-gated, coordinate with skit-mgr.

---

## 5. Sequencing + gates

1. **Owner un-HOLD** snapshot-mgr (+ loop in proxy / license-mgr for §3). Nothing
   below starts before this.
2. **Confirm §3 sign-off items** (proxy/license-mgr). Gate for everything else —
   especially (a) token-in-port + (b) determinism cadence.
3. **snapshot: build `ClosureRoot[]` collector** (refactor `traverse*`; §1.1) —
   snapshot-side, QA'd independently. No behavior change to installs yet.
4. **snapshot: wire distkit walker** behind a flag; produce a lock; **diff the
   closure vs the current `/resolve-deps` output** on real snapshots (parity gate).
5. **Map → `ResolvedPackageInput` / `resolveManifestToLock`** (§1.3); adopt
   fail-loud (§1.4).
6. **Cut over**; retire `/resolve-deps` for resolution per §3(d).

**Hard gates (every step):**
- **QA on each side** (distkit adapter QA is in flight; snapshot QA per step).
- **No publish / push / version-bump without owner** (distkit's schema 0.3.0 is
  still unpublished — see the standing carry-over; snapshot must not ship against
  an unpublished distkit either).
- **C1 anonymous-install regression:** public packages must still resolve +
  install **token-less** (routing-matrix C1). The packument port for public
  origins must send **no credential**; verify a public-only closure resolves
  anonymously end-to-end (this is the highest-risk regression in moving reads
  client-side).
- **Determinism regression:** the generated lock must be **2× byte-identical** for
  an unchanged manifest (ADR 0002 D4) — a parity/fixture test on the snapshot side.

---

## 6. Open sign-off items (checklist to hand to owner)

- [ ] **§3(a)** Access-gating stays at fetch/install; token flows into
  `PackumentPort`; is *packument-read* itself gated or only the artifact fetch? — **proxy + license-mgr**
- [ ] **§3(b)** Determinism cadence: exact-pin-in-lock (frozen) vs live range
  resolution. — **snapshot-mgr + owner**
- [ ] **§3(c)** `peerDependencies` modeling: optional-in-closure (default) vs excluded. — **snapshot-mgr**
- [ ] **§3(d)** `/resolve-deps` retired for resolution, or retained for a pre-check / non-npm lanes? — **proxy**
- [ ] **§2** Proxy packument includes per-version `dependencies`/`optional`/`peer`
  maps (not stripped). — **proxy**
- [ ] **§4** skit/glpkg lanes as separate adapters (Phase-2c) + `PackageOrigin`
  sidecar ownership skit→distkit. — **skit-mgr (peer-gated)**
- [ ] **§5** C1 anonymous-install + determinism parity gates defined as CI on snapshot. — **snapshot-mgr**

---

*distkit side owns: the `EcosystemAdapter` contract, the `npm` adapter (`a7a31fe`),
the generic walker, and `resolveManifestToLock`. snapshot side owns: the
`ClosureRoot[]` collector (from its domain graph), the manifest it authors, and
the install/apply step. The proxy/license-mgr own: packument serving + the
fetch/install entitlement gate. No code changes in this doc.*
