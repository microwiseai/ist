# Changelog — @ist/istate

> Formerly published as `@ist/sesh-state` (0.4.x / 0.5.x / 0.6.0-dev.0–1).

## [0.6.1] — 2026-10-30 — fail-closed `get` (stable hotfix)

Stable hotfix on top of 0.6.0: only `get --strict` / `--json` were ported from
0.6.2-beta.0. Dependencies are the same as 0.6.0 (no `@ist/terminal-backend`); the
current-session fallback still calls tmux directly, as in 0.6.0.

### Added

- **`istate get --strict`**: exit 0 = found (stdout = value), 2 = not found (state
  file absent / key absent / value `null` or `""`, stdout empty), 1 = the state file
  is unreadable or not a JSON object, or a usage/session/namespace error (reason on
  stderr). Lets other packages fail closed through the CLI alone, without importing
  the library.
- **`istate get --json`** (implies `--strict`): one JSON line,
  `{"found":true,"value":…}` / `{"found":false,"reason":"no-file|no-key|empty"}` /
  `{"found":false,"error":"…"}`.
- Library: `lookupState`, `lookupStateWithFallback` (`StateLookup`),
  `readJsonObjectStrict`, `GET_EXIT`.

### Unchanged

- Plain `istate get` (no flag) still prints `(undefined)` with exit 0, also for a
  corrupt file. This is opt-in because existing callers (for example
  context-keeper's keeper-poc, which runs `execFile` and parses `(undefined)`) and
  agent prompts expect exit 0.

## [0.6.0] — 2026-10-25 — first stable `@ist/istate`

First stable release under the name `@ist/istate`: the successor of
`@ist/sesh-state` 0.5.0. It contains everything from 0.6.0-dev.0–2 (below) and
the following.

### Added — key-change history (switchboard R7)

- **New runtime dependency `@ist/istate-events` ^0.1.1** (pure leaf, no deps).
- Every successful live-state change appends one event to
  `~/.ist/logs/istate-events/YYYY-MM-DD.jsonl`, AFTER the state write succeeded:
  - `set` (`setState` / `istate set`): `from` = previous value if the key existed, `to` = new value
  - `unset` (`deleteState` / `istate delete`): `from` = removed value
  - `unset` + `cause: "clear"` per key (`clearState`)
  - `unset` + `cause: "ttl"` (its `--ttl` expiry passed) or `cause: "gc"` (marked expired)
    per key archived by `gc` stage 1. Stage 2 (hard-delete from the archive) is not logged
  - `drop` (`dropSession` / `istate drop`, not `--dry-run`)
  - `rename` with `newId` (`renameSession` / `istate rename`). With `--force` over an
    existing target, a `drop` of that target is recorded first
  - scope `profile` → `namespace`; global events carry no `id`
- Values are recorded as length + hash only. Plaintext is kept only for keys listed in
  `~/.ist/state/history.config.json` `{"plainKeys": [...]}` (default `[]`).
- Best-effort: logging never throws and never changes istate output, exit codes or
  state; there are no locks or waits. Overhead is about 6–8 ms per `istate set`
  process (measured median, about 4%).
- **Kill switch:** `IST_ISTATE_EVENTS=off`. `IST_ISTATE_EVENTS_DEBUG=1` prints
  logging warnings to stderr. Retention is 30 days, 5 MB/day, 50 MB total (see the
  `@ist/istate-events` README).
- No backfill: history starts with this version.

### Added — session-scope `drop` / `rename`

### Added

- **`istate drop --session <id> [--dry-run] [--force]`** — drop a whole session
  scope. Archive-first: all keys move to `archive/session/<id>.json`
  (+ `.meta.json`, `state: archived`, `archivedAt`; hard-deleted by `gc` after
  30 days), then `sessions/<id>.json` + `.meta.json` are removed. Refuses when
  the session has durable keys (lists them) unless `--force`.
- **`istate rename --session <old> <new> [--dry-run] [--force]`** — move a
  session's state + meta to a new id. Refuses when `<new>` already has state;
  `--force` archives `<new>`'s existing state first, then replaces it.
- Library: `dropSession`, `renameSession`, `inspectSession`,
  `validateSessionId`, `archiveEntries`, `archiveLabel`. `handleState`
  dispatches `drop` / `rename` too (embedding hosts).
- `README.md`.

### Context

`isesh delete` / `isesh rename` no longer touch `~/.ist/state/sessions/*`
(sesh state-decoupling §3.2 a/b) and do not call istate (isesh has no knowledge
of state). After an isesh delete/rename the session's state stays as is; if
needed, the manager/user runs `istate drop` / `istate rename` directly.

### Changed

- gc stage 1 now writes the archive **before** rewriting the live store (shared
  `archiveEntries` primitive). Output unchanged.

## [0.6.0-dev.2] — package renamed to `@ist/istate`

### Changed

- **Package name `@ist/sesh-state` → `@ist/istate`.** State is now a standalone
  tool (like skit): scope `@ist`, package `@ist/istate`, CLI `istate`
  (unchanged). No API, CLI or on-disk (`~/.ist/state`) change — this release is
  a rename only.
- `repository.url` corrected to the actual remote
  `https://gitlab.com/microwiseai/ist.sesh.state.git` (was the non-existent
  `ist-sesh-state`). **Planned:** the remote will be renamed to match `istate`;
  `repository.url` will be updated then.
- `keywords`: dropped `sesh`.

### Migration (consumers)

- Existing consumers stay on `@ist/sesh-state` (0.4.x / 0.5.x remain published
  and are not withdrawn). To move, replace the dependency with `@ist/istate`
  and change imports `from '@ist/sesh-state'` → `from '@ist/istate'`; exports
  are identical.
- `DEFAULT_PROGRAM_NAME` is still `'isesh state'` (usage-message text for hosts
  that do not pass `programName`); the `istate` bin passes `'istate'`.


## [0.6.0-dev.1] — standalone `istate` CLI

### Added

- **`istate` bin** (`dist/cli.js`, zero runtime deps). A thin wrapper over
  `handleState` with `programName: 'istate'`; subcommands (`get`, `set`,
  `list`, `delete`, `path`, `gc`), options and defaults mirror `isesh state`
  one-to-one (`--scope session|namespace|global` + `profile` alias,
  `-s/--session`, `-p/--profile`, `--allow-global`, `--reason`, `--ttl`,
  `--durable`, `-v/--verbose`, `--stale`, `--mine`, `--dry-run`, `--purge`,
  `--migrate`). Default `--scope session` for get/set/delete/path, exactly as
  in `isesh state`. Same `~/.ist/state` store → values written by either CLI
  are visible to the other. Both are meant to coexist until `isesh state` is
  retired.
- **`detectCurrentSessionId()`** — the `getCurrentSessionId` chain
  (IST_SESSION_NAME → LOGSESSION_NAME → UCL_SESSION_ID → tmux `#S`) without
  the `'default'` resort; `getCurrentSessionId()` is now defined on top of it
  (behaviour unchanged, golden still byte-identical).

### istate vs `isesh state` (additive only)

- `--namespace <id>` accepted next to `-p/--profile`.
- Outside any session (no env marker, not in tmux) commands that would
  implicitly target the current session fail with a clear error instead of
  silently using session `default` (pass `--session default` for the old
  behaviour). Explicit `--session`, `--scope namespace|global` and
  non-`--mine` gc are unaffected.
- Unknown options, invalid `--scope` values and excess positional arguments
  are errors; `--opt=value` and negative-number values (`set k -1`) work.

## [0.6.0-dev.0] — host-neutral primitive

sesh-state no longer assumes the sesh CLI: it has no runtime dependencies, and
the `profile` scope is generalised to `namespace`. All existing profile-named
APIs keep working as deprecated aliases.

### Changed

- **Scope `profile` → `namespace`.** `StateScope` is now
  `'session' | 'namespace' | 'global'`. Every function that takes a scope
  accepts `StateScopeInput` (`StateScope | 'profile'`); `'profile'` is
  normalised to `'namespace'` (`normalizeScope`). *Type-level note:* code that
  declares its own variable as `StateScope` and assigns `'profile'`, or that
  `switch`es on a `StateScope` with `case 'profile'`, must switch to
  `StateScopeInput` / `'namespace'`. `GcAction.scope` reports `'namespace'`.
- **On-disk layout.** Canonical namespace store is
  `~/.ist/state/namespaces/<n>.json` (+ `<n>.meta.json`).
  - Read: canonical file, else legacy `profiles/<n>.json` (same for the meta
    sidecar, independently).
  - Write: if the canonical file is absent and the legacy one exists, the
    legacy value **and** meta files are copied to the canonical location first
    (atomic create-if-absent via temp file + `link(2)`, never overwrites), then
    the write proceeds. Legacy files are **never deleted**.
  - `listNamespacesWithState` / gc: de-duplicated, sorted union of both
    directories. `.meta.json` sidecars are no longer (mis)reported as profiles.
  - gc archives namespace entries to `archive/namespace/`; `archive/profile/`
    is read as its legacy fallback under the same rule.
- **`getProfileStatePath` (deprecated) returns the EFFECTIVE path** — the file a
  read would use now (canonical if present, else legacy if present, else
  canonical); identical to the new `resolveNamespaceStatePath`. Rationale:
  callers use it to locate the file that *holds* a profile's data. Before lazy
  migration that data still lives in `profiles/`, so returning the canonical
  path would make direct-fs readers see an empty store; returning the legacy
  path unconditionally would make them miss everything written after
  migration. The effective path is correct for both. The new
  `getNamespaceStatePath` returns the canonical (write) path. `state path
  --scope profile|namespace` prints the effective path.
- **Env.** Namespace is taken from `IST_STATE_NAMESPACE`, then `IST_PROFILE`,
  then `LOGSESSION_PROFILE`.
- **CLI handler.** `StateCommandOptions` gains `namespace` (wins over the
  deprecated `profile`) and `programName` (default `'isesh state'`, exported as
  `DEFAULT_PROGRAM_NAME`) used in usage strings. Output is unchanged for
  existing callers: `--scope profile` still prints `(scope: profile)` and the
  legacy missing-id message; `list` labels `[profile: x]` when the id came from
  `--profile`/`IST_PROFILE`, `[namespace: x]` when from `--namespace` /
  `IST_STATE_NAMESPACE`. gc output labels namespace entries `namespace/<id>`.
- `package.json` description no longer references `@ist/sesh`.

### Added

- `loadNamespaceState`, `hasNamespaceState`, `listNamespacesWithState`,
  `migrateNamespace`, `type NamespaceState`, `getCurrentNamespace`,
  `getNamespaceStatePath`, `getLegacyNamespaceStatePath`,
  `resolveNamespaceStatePath`, `getNamespacesDir`, `getLegacyNamespacesDir`,
  `normalizeScope`, `type StateScopeInput`, `atomicCopyIfAbsent`,
  `DEFAULT_PROGRAM_NAME`.

### Deprecated (still exported, same behaviour)

- `loadProfileState`, `hasProfileState`, `listProfilesWithState`,
  `type ProfileState`, `getCurrentProfile`, `getProfileStatePath`,
  `StateCommandOptions.profile`, scope input `'profile'`.

### Removed

- Dependency on `@ist/loggable-core` (it was never imported).

### Tests

- `test/namespace.test.cjs`: alias equivalence, legacy read fallback (value +
  meta), lazy migration (legacy untouched, idempotent, no overwrite), list
  union, `'profile'` scope normalisation, env precedence, `programName`, gc
  over legacy namespaces and legacy archive.

## [0.5.0]

### BREAKING CHANGES

- **`isesh state chain` is removed.** This subcommand merged profile state
  along the profile-inheritance chain. Profile inheritance is retired, so
  `handleState('chain', …)` is now treated like any other unknown subcommand:
  it prints the usage message and exits with status 1. The usage message no
  longer lists `chain`.
- **The profile-chain public API is removed.** `resolveProfileChain`,
  `getProfileChain` and `ChainedState` are no longer exported from
  `@ist/sesh-state`, and `src/profile-chain.ts` has been deleted. Read a
  profile's own state with `loadProfileState(profileName)`, which is
  unchanged.

### Tests / docs

- `test/chain-retired.test.cjs` checks that the chain subcommand is rejected
  and that the chain API is no longer exported.
- Outdated references to `state chain` were removed from the
  `profile-state.ts` header comment.
