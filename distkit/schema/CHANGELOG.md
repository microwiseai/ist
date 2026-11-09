# Changelog

All notable changes to `@microwiseai/distkit-schema` are documented here.

This project adheres to [Semantic Versioning](https://semver.org/).

## [0.5.2] — 2026-09-11

**`generic` ecosystem (ADR 0005 Phase 4 · minor-additive).** Adds the
ecosystem-neutral `generic` archetype so distkit can route raw
artifact/download packages that belong to no native package manager
(npm/pypi/…). Purely additive to the open `Ecosystem` union — no lock-format
change (C2 frozen at v2), no new `Installer` value (routes via the existing
`glpkg` installer). Unblocks glpkg `execFetchGeneric`, which now CONSUMES a
fully-formed `InstallDirective` and synthesizes no field.

### Added

- **`generic` in `KnownEcosystem` / `ECOSYSTEMS`** — the ecosystem-neutral
  raw-artifact/download archetype. `isEcosystem('generic') === true`;
  `_assertEcosystems` drift-protection covers it automatically.
- Routing is driven by origin + `accessTier` only: `our-proxy` (public ⇒ anon,
  non-public ⇒ entitlement) or `gitlab-registry` (public ⇒ anon, non-public ⇒
  gitlab-pat); installer = `glpkg`; `canonicalUrl` = null (pins no native
  registry url). See distkit-core `ROUTING_MATRIX` (4 new `generic` rows) and
  `resolveInstallDirective` (`gitlab-registry` origin now wired).

## [0.4.0] — unreleased

**Ecosystem-neutral (group, name) identity (ADR 0003).** The authority identity
of a package is now the ecosystem-neutral **(group, name)**; `scope` is demoted
to an npm-only projection (the `@scope/name` prefix + `.npmrc` registry key), so
pypi/go/unscoped-npm packages route without a scope. **Lock format frozen at
`v2` (C2)** — `scope` lives only on `PackageOrigin` (authoring layer), never on
`LockEntry`/`LockfileV2`, so lockfiles are byte-identical. Purely additive except
one TS type widening (see Migration). Backs owner Task-5 (2026-08-13, 0.4.0
MINOR + Phase 1+2).

### Added

- **`packageOriginKey(o)`** — canonical `${group}\0${name}` identity key
  (NUL-separated, collision-free) so every producer dedupes/sorts origins by the
  same ecosystem-neutral key.
- **`resolvePackageOriginByIdentity(scope?, name, registry, origins?)`** — the
  neutral successor to `resolvePackageOrigin`. npm names (`scope` defined) match
  by `(scope, name)` with the scope-map as npm-local fallback; ecosystem-neutral
  names (`scope` undefined) match scope-less origins by the `(group, name)`
  identity. An ambiguous unscoped identity (same name, differing groups) **throws
  (fail-loud)** — no guessing (C1).

### Changed

- **`PackageOrigin.scope`** is now **OPTIONAL** (`scope?: string`). `group` and
  `name` remain required (the authority axes).
- **`isPackageOrigin`** relaxed (additive): a scope-less `{ group, name }` origin
  is now VALID. Every origin valid before 0.4.0 stays valid.
- **`resolvePackageOrigin`** is **`@deprecated`** — it now delegates to
  `resolvePackageOriginByIdentity`'s npm branch. Its signature, return, and
  (no-)throw semantics are byte-for-byte unchanged for v0.1.x/skit sidecar
  back-compat.

### Migration

- **Lock format / runtime unchanged** — existing manifests (scope-bearing
  origins + scope-map) resolve identically via the npm branch.
- **Only breaking candidate = TS type widening** `PackageOrigin.scope:
  string → scope?: string`. A strict consumer reading `origin.scope` as a bare
  `string` now sees `string | undefined` — guard with `?.` / a presence check.
  The only in-ecosystem consumer is the skit sidecar (Phase 3 lockstep).

## [0.3.0] — unreleased

**Ecosystem-neutralization (Phase 1, schema)** — "npm is a DEFAULT, not a
privilege." Removes npm-shaped forks/labels from the shared vocabulary so every
ecosystem (npm/pypi/java/c#/…) is a first-class equal. **Purely additive** — no
existing symbol/semantics changed, lock format still `v2` (C2), `AccessTier` /
`InstallTarget` stay closed, and the `npmjs-public` / `pypi-public` C1 hard
public-url invariant is preserved. Backs the owner decision
`distkit-mgr-DECISION-distkit-ecosystem-neutral-lock-SSOT-2026-08-09` (audit:
`packages/core/ECOSYSTEM-NEUTRALITY-AUDIT.md`).

### Added

- **W3 — orthogonal GitLab origin.** `ResolvedFrom` gains `'gitlab-registry'`:
  a single, ecosystem-ORTHOGONAL GitLab registry origin. The ecosystem of a
  `gitlab-registry` package is carried by the separate `ecosystem` axis
  (`RegistryEntry.ecosystem` / `PackageOrigin.ecosystem` / `ResolveFromFn`'s
  ecosystem param) and the entry's `installer` — not by forking the origin name.
  A new gitlab-hosted ecosystem needs no new origin value.
- **W5 — public-origin invariant table.** `PUBLIC_ORIGIN_URL`
  (`Record<PublicOrigin, string>`) — the single SSOT mapping each token-free
  public origin to its canonical url. `resolveGroupAndUrl` (production) and
  `isLockEntry` (guard) are now driven by this table instead of per-origin `if`
  branches; every public origin is treated equally and extensible by one map
  entry. The `Record` shape makes a missing canonical url a compile-time error.
- **W7 — neutral native label.** `DependencySource` gains `'native'`, the
  ecosystem-neutral archetype meaning "the ecosystem's native public registry"
  (npm=npmjs, pypi=PyPI, java=Maven Central, …).

### Deprecated

- **W3** — `'gitlab-direct'` and `'gitlab-pypi'` (`ResolvedFrom`): superseded by
  `'gitlab-registry'` + the `ecosystem` axis. **Retained as known values** (the
  guards still accept them) so existing lockfiles/consumers do not regress; new
  producers should emit `'gitlab-registry'`.
- **W7** — `'npm'` (`DependencySource` value): a deprecated alias of `'native'`.
  It privileged npm as the archetype of "native registry"; retained (open union,
  `isDependencySource('npm')` stays true) for backward compatibility. Existing
  `NpmDependencySource` / `NPM_DEPENDENCY_SOURCES` / `isNpmDependencySource`
  aliases are unchanged and transparently gain `'native'`.

### Design notes (for distkit-mgr review — NOT implemented)

- **native-public orthogonalization (W3 follow-up).** `npmjs-public` /
  `pypi-public` are kept as distinct per-ecosystem public origins this round
  (each is a canonical-URL-bound native public registry with a hard fixed-url
  invariant). They *could* be further orthogonalized into a single
  `native-public` origin + `ecosystem`, deriving the canonical URL from
  (origin, ecosystem). Flagged in `constants.ts` (`RESOLVED_FROMS` doc) for a
  distkit-mgr decision; deferred to avoid touching the C1 invariant this round.

### Backward compatibility

- Lockfile `v2` unchanged (`LOCKFILE_VERSION` stays `2`, `LockEntry` field set
  identical). All new values are additive to open unions; every prior guard,
  constant, alias, and helper behaves identically. `npmjs-public` / `pypi-public`
  token-free anonymous install paths cannot regress (C1). Version bumped
  `0.2.2 → 0.3.0` (minor — additive).

## [0.2.2] — unreleased

**M2 landed** — the `pypi-public` public-url invariant, deferred in 0.2.0, is now
enforced **symmetrically** with `npmjs-public`. **Additive** (no breaking change,
lock format still `v2`, no existing symbol/semantics changed).

### Added

- **`PYPI_PUBLIC_REGISTRY_URL`** (`'https://pypi.org/simple/'`) — the canonical
  PyPI simple-index URL, the pypi analogue of `NPMJS_PUBLIC_REGISTRY_URL`.

### Changed

- **`resolveGroupAndUrl` (production) now applies the `pypi-public` invariant.**
  When `resolvedFrom === 'pypi-public'` it forces `group: null` and
  `url: PYPI_PUBLIC_REGISTRY_URL`, exactly mirroring the `npmjs-public` rule.
  The `npmjs-public` branch and all other origins are unchanged.
- **`isLockEntry` (guard) now enforces the `pypi-public` invariant.** A lock
  entry with `resolvedFrom: 'pypi-public'` is accepted only when `group === null`
  AND `url === PYPI_PUBLIC_REGISTRY_URL` (same trust-boundary reasoning as
  `npmjs-public`: enforcing only half would let a mis-pinned public entry point
  at a private index). `npmjs-public` validation is byte-for-byte unchanged.

### Resolved

- **M2 caveat (from 0.2.0) is now resolved.** Producing lock entries with
  `resolvedFrom: 'pypi-public'` is safe: the hard group=null ∧ pypi-url invariant
  is enforced on both the production and guard sides. `AccessTier` /
  `InstallTarget` stay closed; C1–C5 invariants preserved.

## [0.2.0] — unreleased

"Model opening" release: generalize the two npm-shaped closed axes (ecosystem
and routing) **before** they lock into v2. Owner-approved; skit-mgr ADR AGREE
(C1–C5). **Additive — the lockfile format is unchanged (still `v2`).**

### Added

- **Ecosystem axis.** `Ecosystem` (`'npm' | 'pypi' | (string & {})`) and
  `KnownEcosystem`. `ECOSYSTEMS` constant + `isEcosystem` guard.
- **`ResolveFromFn` ecosystem parameter** — optional third arg
  (`ecosystem?: Ecosystem`); omitted ⇒ `'npm'`. Existing two-argument
  implementations and call sites are unchanged (additive, C4).
- **First-class pip/pypi values.** `Installer` gains `'pip'`; `ResolvedFrom`
  gains `'pypi-public'` and `'gitlab-pypi'`.
- **Decentralization vocabulary.** `PackageOrigin` (`{ scope, name, group,
  url?, ecosystem? }`) + `resolvePackageOrigin(scope, name, registry, origins?)`
  helper — resolution precedence: per-package origin → scope-map default →
  `null`. `isPackageOrigin` guard. `RegistryEntry.ecosystem?` (optional,
  additive). The manifest sidecar file/field that carries `PackageOrigin[]` is
  owned & wired by the consumer (skit), aligned with skit-mgr (C5); this package
  ships only the vocabulary + the stable resolver signature.
- **Public-origin SSOT (C1).** `PUBLIC_RESOLVED_FROMS` +
  `isPublicOrigin(resolvedFrom)` — the enumerated token-free anonymous install
  origins.

### Changed

- **`Installer` / `ResolvedFrom` / `DependencySource` / `Ecosystem` are now open
  unions** of the form `Known | (string & {})`, so ecosystem adapters can
  introduce their own values without a breaking schema bump. Existing values are
  preserved. Runtime guards still validate membership of the **known** set (an
  adapter value is "not core-known" — the correct trust-boundary answer).
- **`NpmDependencySource` → `DependencySource`** (ecosystem-neutral rename, and
  opened). The three known values (`npm | proxy | gitlab`) are ecosystem-agnostic
  routing *mechanisms* (`npm` = native registry).

### Deprecated

- `NpmDependencySource` (type), `NPM_DEPENDENCY_SOURCES` (constant),
  `isNpmDependencySource` (guard) — kept as identical aliases of their
  `DependencySource` counterparts for v0.1.0 backward compatibility; to be
  removed in a future major.

### ⚠️ Migration caveats

- **M1 — open unions require a `default` case.** Because `Installer`,
  `ResolvedFrom`, `DependencySource`, and `Ecosystem` now admit unknown values,
  any consumer performing an **exhaustive `switch`** (e.g. a `never`-typed
  default branch) will no longer compile / will fall through for adapter values.
  **Action:** add a `default` case. Deprecated aliases
  (`NpmDependencySource` / `NPM_DEPENDENCY_SOURCES` / `isNpmDependencySource`)
  remain available and behave identically.
- **M2 — `pypi-public` has no url invariant yet.** The hard public-url invariant
  for `pypi-public` (the pypi analogue of the `npmjs-public` group=null / npmjs
  url rule) lands with the **pip adapter (a following round)**. Until then,
  **do not produce lock entries with `resolvedFrom: 'pypi-public'`** — the type
  admits it but the trust-boundary invariant is not yet enforced.

### Backward compatibility

- **Lockfile `v2` unchanged.** `LOCKFILE_VERSION` stays `2`; `LockEntry` and
  `LockfileV2` field sets are identical to v0.1.0 (asserted by an `Object.keys`
  test); the new types are **not referenced** by the lock artifact. Only the
  value-spaces of the existing `installer` / `resolvedFrom` string fields widen.
- **v0.1.0 consumers unbroken.** Legacy `registry[scope].group` /
  `{ group, url? }` shapes, all v0.1.0 guards, and the deprecated aliases are
  covered green by the test suite. `npmjs-public` invariant (group=null ∧ npmjs
  url) is unchanged, so the token-free anonymous npm install path cannot regress
  (C1).
- The published package `version` is bumped `0.1.0 → 0.2.0` (minor — additive).

## [0.1.0]

- Initial shared type SSOT for distkit unified distribution (manifest/lock
  schema v2): registry model, lock axes, `LockfileV2`, guards, deterministic
  helpers.
