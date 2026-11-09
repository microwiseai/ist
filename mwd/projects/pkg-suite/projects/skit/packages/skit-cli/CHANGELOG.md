# Changelog

## Unreleased (0.1.44)

Changes since 0.1.44-dev.0. Read **Known limitations** before you upgrade.

### Fixed — an unspecified version installs the highest stable kit
- `skit install <kit>` (or `@latest`) now picks the highest non-prerelease
  version on every route. You get a prerelease only when you name it exactly
  (`@ist/tda-kit@0.11.0-dev.5`). A range never picks a prerelease unless the
  range names one. If a kit has no stable version, skit stops and lists the
  prereleases you can install.
- `--source gitlab` (and the gitlab fallback) read the whole GitLab package
  list. Before, they took the top entry of the first page, which installed
  `0.10.0-dev.0` for `@ist/tda-kit` (29 versions) instead of `0.10.1`.
- The proxy route picks from the full `versions` list and no longer trusts the
  server's `latest` field.
- When skit reads a GitLab package list (`skit browse` included), it asks for
  newest first (`order_by=created_at&sort=desc&per_page=100`) and reads another
  page only when the response says one exists (`x-next-page`).
- Bundled `@glpkg/cli` is pinned to exactly `0.14.9` (was `0.14.5`). Its
  generic adapter reads every page, so an exact version past the first page now
  installs. `skit install @ist/tda-kit@0.11.0-dev.5` used to fail with "Could
  not determine file name". skit makes every version choice itself with
  `semver`, because glpkg compares prerelease parts as text (so it puts dev.10
  before dev.5).

### Fixed — upgrade and uninstall no longer delete another kit's files
- Before deleting a file, skit checks the install registry. If another
  installed kit also records that path, the file stays. In 0.1.43, upgrading
  archkit from 0.3.0 to 0.4.0 deleted debug-kit's `prompts/global/arch-lint.md`.
- An upgrade writes the new files first. Then it deletes only the files the
  new version no longer ships, and never a path another kit records.
- `permission-packs.json` holds the packs of every kit, so skit never deletes
  it. The library `uninstallSkit` used to delete it.
- `skit uninstall` (CLI) and `uninstallSkit` (library) now remove files the
  same way.
- `skit install` (and `--dry-run`) warns when a target path is already recorded
  by another installed kit. It still overwrites the file (see Known
  limitations).

### Fixed — kit dependencies never downgrade an installed global tool
- With the default `--deps satisfied`, skit keeps an installed tool that is
  newer than the kit's range and prints `installed 0.5.0 is newer than kit range
  '^0.4.0' (<kit>) — kept`. Example: `git-nested` 0.5.0 stays when a kit asks
  for `^0.4.0`. To downgrade on purpose, use `--deps all`. It asks before a
  downgrade unless you pass `-y`.
- A tool below the range, or not installed, is installed as before.
- A prerelease counts as "in range" only when the range names a prerelease
  (D2). Before, `0.4.7-dev.1` counted as satisfying `^0.4.7` even though it is
  older than 0.4.7, so skit did not upgrade it.
  - A prerelease newer than the whole range is kept.
  - A prerelease older than the range is upgraded.
  - A prerelease inside the range, like `0.4.8-dev.1` for `^0.4.7`, is kept with
    a warning (see Temporary behavior).
- As a range, `latest` / `*` means any stable version.

### Changed — release scripts
- `publish:glpkg` is now a bare `glpkg publish`. It checks for a clean tree,
  then commits, tags and pushes like every other package. Before, it published
  without a git tag.
- `publish:npm` publishes a prerelease under its preid dist-tag (`dev`, `beta`,
  ...), so a prerelease never becomes npmjs `latest`. It publishes the version
  glpkg just published and never bumps, commits or tags.

### Changed — npm dependency route
- npm deps follow the install route. `--source gitlab` installs every
  GitLab-scoped dep straight from GitLab. `--source proxy` installs them through
  the proxy. With no `--source`, deps take the route the kit download used.
- A `registry` entry with only `{ "group": ... }` resolves to
  `https://<host>/api/v4/groups/<id>/-/packages/npm/`. skit looks up the group
  id once per run. `--group` also applies to deps.
- Every npm dep failure states the route (proxy/gitlab/npmjs) and the registry
  URL. Every `⚠` line (route retry, kept tool, shared path, pip) is printed
  even without `--verbose`.

### Temporary behavior (`TEMP(...)` in the code; replaced in 0.1.45+)
- **TEMP(D5)**: npm deps follow the install route, and `{ group }`-only
  registry entries are looked up. The D5 dependency-location package
  (ADR 0003) replaces this.
- **TEMP(D5)**: with no `--source`, a proxy 401/403 for npm deps is retried
  through GitLab when a GitLab token is set. Switching route conflicts with
  ADR 0002/0003, so skit always prints both routes and URLs. Whether to keep
  the retry needs an owner decision (it also touches D11, removing the proxy
  from front-end tools).
- **TEMP(D10)**: a prerelease inside the range is kept, not replaced. Replacing
  it could install an older stable (for example 0.4.7). The D10 dependency-plan
  package will check the registry first.
- `--deps all` is the way to downgrade on purpose. D10 design question DQ2
  proposes a separate allow-downgrade option instead.

### Known limitations
- **Shared prompt content**: several kits install the same path (6 on the
  reference machine: `quality-check`, `index`, `core`, `reference/cli-commands`,
  `overview`, `cli-usage`). The file is no longer deleted while any of those
  kits is installed, but its content comes from whichever kit was installed
  last. Per-kit prompt namespaces are a design topic for later.
- **distkit 0.7.0 `selectVersion` not adopted**: skit still uses its own
  stable-only selection with the same rules. Moving to distkit 0.7.0 would break
  the C1 no-skew contract, because bundled glpkg 0.14.9 pins distkit 0.6.2.
  This waits for a glpkg release with a distkit 0.7.0 peer.

### Internal
- Tests no longer read sibling working directories, the real
  `~/.ist/installed-kits.json`, or `npm root -g`. `profile-overlay` uses
  generated fixture kits.
- Tests that spawn the CLI (`e2e.test.ts`) get a 30s timeout.
- The live-proxy "Error cases" in `version-resolve.test.ts` no longer run by
  default. Run them with `npm run test:e2e:network` (`SKIT_E2E_NETWORK=1`).

## 0.1.44-dev.0

### ⚠ Behavior change: the default global-dependency mode is now `satisfied` (it was effectively `all`)

Up to 0.1.43, `skit install` ran a global install for **every** `dependencies.npm`
entry and `components.clis` package on every run. That replaced newer or
prerelease builds already on the machine. For example, a local
`@ist/sesh@0.9.0-dev` was downgraded to the `^0.8.2` release.

From this version the default is `--deps satisfied`: an installed global version
that satisfies the declared range is **kept**. Only missing or out-of-range deps
are installed. To get the old behavior, pass `--deps all`
(lib: `deps: 'all'`).

### Added
- `skit install --deps <satisfied|missing|all|none>` controls both
  `dependencies.npm` and `components.clis`.
  - `missing` keeps any installed version (dev-machine mode).
  - `none` installs components only.
- `--no-deps`: alias for `--deps none`.
- `--skip-dep <name>`: excludes a dep in any mode. Repeatable, comma-separated
  values are accepted, and it matches an npm name or a CLI's command name.
- `-y, --yes`: never prompt.
- A dependency plan (keep / install / change / skip, with reasons) is always
  printed before anything is installed.
- A **downgrade** or **prerelease → stable** change is marked ⚠, with a hint
  to use `--deps missing` or `--skip-dep`. On an interactive TTY skit asks y/N
  for it. The default N keeps the installed version. Non-TTY runs and `--yes`
  only print the warning.
- `--dry-run` now works for remote and `.tgz` kits. The kit is fetched into
  staging (and removed afterwards) to read `skit.json`, then the components and
  the dep plan are printed. Nothing is installed. Only in dry-run, `keep` rows
  show `newer in range: X — use --deps all` from a registry lookup.
- Installed-version detection runs `npm root -g` once (cached) and reads
  `<root>/<name>/package.json`. Ranges are checked with
  `semver.satisfies(..., { includePrerelease: true })`. skit does not spawn npm
  once per dependency.
- lib: new `InstallSkitOptions` fields are `deps`, `skipDeps`,
  `confirmChange`, `onDepPlan` and `checkNewerInRange`. `InstallSkitResult`
  gains `depPlan` and `depsMode`. The existing `skipDependencies: true` is kept
  as a deprecated alias for `deps: 'none'`.
