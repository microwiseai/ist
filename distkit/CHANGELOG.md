# Changelog

All notable changes to `@microwiseai/distkit` (core) are documented here.

This project adheres to [Semantic Versioning](https://semver.org/).

## [0.6.2] — 2026-09-11

**`generic` ecosystem routing (ADR 0005 Phase 4 · minor-additive).** Wires the
ecosystem-neutral `generic` archetype introduced in `@microwiseai/distkit-schema`
0.5.2 into the routing matrix. Purely additive — no existing route changes, no
new `Installer` value (routes via the existing `glpkg` installer), lock format
frozen at v2 (C2).

### Added

- **`ROUTING_MATRIX`: 4 new `generic` SEED rows** — `our-proxy`×{public,
  non-public} and `gitlab-registry`×{public,non-public}. `generic` pins no
  native registry url (`canonicalUrl` = null); routing is driven purely by
  origin + `accessTier` (our-proxy: public ⇒ anonymous, non-public ⇒
  entitlement; gitlab-registry: public ⇒ anonymous, non-public ⇒ gitlab-pat).
- **`ECOSYSTEM_INSTALLER`: `generic ⇒ glpkg`** seed entry (no new installer
  value minted; `glpkg` is an existing `Installer`).

### Changed

- **`gitlab-registry` origin now WIRED** (was reserved since 0.3.0). Added to
  `GITLAB_ORIGIN_ECOSYSTEM` with a `null` pin = ecosystem-ORTHOGONAL: its
  ecosystem (npm / pypi / generic / …) is carried by the separate `ecosystem`
  axis and drives only the installer, never a per-origin fork. `[EC]` check is
  skipped for orthogonal origins; the `gitlab-registry` token is tier-bifurcated
  (public ⇒ none, non-public ⇒ gitlab-pat).
- `resolveInstallDirective` computes the new rows by DATA lookup — no code
  branch added. glpkg CONSUMES the resolved `InstallDirective` and synthesizes
  no field.

### Dependencies

- `@microwiseai/distkit-schema` floor raised to **`^0.5.2`** (the `generic`
  `KnownEcosystem`/`ECOSYSTEMS` surface this release routes against).
