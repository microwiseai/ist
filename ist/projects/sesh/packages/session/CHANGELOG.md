# Changelog

## 0.7.3

### Fixes

- **`isesh start` CLI check asks the adapter which executable it launches.** The pre-launch
  check (and the auto-fallback scan) resolved only the bare `adapter.command` on PATH, so agy on
  win32 — launched from `%LOCALAPPDATA%\agy\bin\agy.exe` by adapters-agy 0.1.3 when not on PATH —
  was refused with "not installed or not in PATH". Order now: `resolveLaunchPrefix()[0]` →
  `resolveExecutable()` → `command` (duck-typed, each optional; a throw falls through). Absolute
  path → must exist on disk; relative path (has `/` or `\`) → must exist under the cwd; bare
  name → `which`/`where`, now run as argv (no shell). Not found → the same "not installed or not in
  PATH" error, whose `binary:` now names the executable actually checked (e.g. the agy.exe path).
  New exports: `checkCliAvailability`, `resolveAdapterExecutable`, `isExecutableAvailable`
  (`cli-availability.ts`).
- **A parent AI-CLI session's markers are no longer passed on to the new session** (Windows
  ConPTY, and a tmux server started by this `isesh start`). `isesh start` run
  inside a claude/codex/agy/cursor session passed e.g. `CLAUDECODE`, `CLAUDE_CODE_CHILD_SESSION`,
  `CLAUDE_CODE_SSE_PORT` on (ConPTY: the client's `process.env` is the session env; tmux: a
  cold-started server copies `process.env` into its global env). `startSession` removes them
  from `process.env` for the duration of `LoggableSession.start()` and restores them after
  (also on failure). Exact names, case-insensitive; user settings such as
  `CLAUDE_CODE_USE_BEDROCK` pass through. List: `PARENT_CLI_SESSION_MARKERS`
  (`parent-cli-env.ts`). `ISESH_DEBUG=1` prints the removed names.

### Known limitations

- **Linux: a tmux server that is already running** keeps the markers in its global env if it was
  first started from inside an AI-CLI session, and new sessions on it still get them (tmux
  `new-session -e` cannot unset a variable). Follow-up: a create-time `unsetEnv` in
  terminal-backend / loggable-core, which sesh will feed with `PARENT_CLI_SESSION_MARKERS`.
- `startSession()` is not reentrant (it changes `process.env` while `start()` runs); do not run
  overlapping calls in one long-lived process. The isesh CLI starts one session per process.

### Changes

- `@ist/loggable-core` `^0.9.0` → `^0.9.2` (its own start preflight uses the same adapter
  resolution order; with 0.9.0 the agy fallback would still be refused there).

## 0.7.2

### Changes

- `@ist/terminal-backend` `^0.5.2` → `^0.5.3`.
- `isNoDaemonError(err)` now delegates to terminal-backend's `isDaemonUnreachable(err)` (the
  classification SSOT); the duplicated `ConPTY daemon (not reachable|did not become reachable)`
  pattern is removed. The export stays (compatible); it now also recognises the v1
  `ServerUnavailable` error code, and no longer scans `stderr` (the backend puts the cause in
  `message`, also when wrapped by `throwOnError`).
- Read backend reuse simplified: terminal-backend 0.5.3 no longer caches a failed connect, so a
  "no daemon" read keeps the per-process read backend (the next read re-dials by itself). Only
  other failures (connected but broken) still drop it.

## 0.7.1

### Fixes

- **Read paths never start the ConPTY supervisor (Windows)** (M10, owner decision 2026-11-04:
  "cannot connect = no session"). `isTmuxSessionRunning` used loggable-core's
  `tmuxSessionExists`, whose backend keeps the ConPTY default `autoStartDaemon: true`. With no
  supervisor running, `getRunningSessionNames` returned `null` (connect error), `isesh list` fell
  back to `isTmuxSessionRunning` per session, and that booted the supervisor (seen on win-dev with
  sesh 0.11.0). Now on win32 both use one per-process read backend with `autoStartDaemon: false`
  (dropped after a failure, so a supervisor started later is seen). No supervisor listening →
  `isTmuxSessionRunning` returns `false` and `getRunningSessionNames` an empty Set. Any other
  error (timeout, protocol mismatch, …) still propagates from `isTmuxSessionRunning` (and
  `getRunningSessionNames` returns `null`), so a live session is never reported stopped. With
  `ISESH_DEBUG` set, the read-failure cause is printed to stderr. This covers `isesh list`, `delete <name>` / `delete <pattern>` (running guard),
  `prune`, `attach` and `stop`/`kill` of a session that is not running. Starting a session
  (`isesh start`) still starts the supervisor. Linux/macOS (tmux) unchanged: same argv.
- New export `isNoDaemonError(err)`.

Stable release of the 0.7.0 beta line.

### Changes

- `@ist/loggable-core` `^0.9.0` (stable; was exactly `0.9.0-beta.8`). `@ist/terminal-backend`
  `^0.5.2` (conpty-supervisor 0.5.3, conpty-attach 0.2.2). `@ist/sesh-core` `^0.6.0`.
  `@ist/terminal-display` stays exactly `0.7.0-beta.4`, the same pin loggable-core 0.9.0 uses
  (one installed copy).
- `isesh rename` output lists the renamed live terminal session as `terminal-session`
  (was `tmux`; it is tmux or ConPTY). Wording only.

## 0.7.0-beta.2

### Fixes

- **`@ist/loggable-core` pinned to exactly `0.9.0-beta.7`** (was `^0.8.0`). Releases up to
  `0.9.0-beta.3` ran `pkill -f 'node.*<tmux_session>'` when a session was stopped
  (`FileSystemRegistry.removeActiveSession`, reached through `LoggableSession.stop()` and so
  through `isesh stop`). That pattern also killed unrelated processes whose command line
  mentioned the session name. In `0.9.0-beta.7` the pattern kill is gone: `stop()` closes the
  session with `backend.killSession`, and only the recorded streamer process (checked by its
  identity) is killed. No public API that sesh-session uses changed.
- loggable-core now uses the top-level `@ist/terminal-backend` `0.4.0-beta.8` (its nested copy
  is gone). One copy each of `@ist/loggable-core` and `@ist/terminal-backend@0.4.0-beta.8`.

### Tests

- `src/loggable-core.contract.test.ts`: tests against the real (unmocked) loggable-core for each
  use site: the exports, `AdapterRegistry`, `FileSystemRegistry` / `createRegistryFromWorkspace`
  profile loading, `tmuxSessionExists`, and `LoggableSession.stop()`. Includes a regression test
  for the pkill bug: it fails on `0.8.0` and passes on `0.9.0-beta.7`. All tmux calls go to a
  private tmux server (`TMUX` unset, `TMUX_TMPDIR` set to the test's own temp dir).

## [Unreleased]

### BREAKING CHANGES

- **State decoupling — isesh no longer touches state.** `@ist/sesh-state` is no
  longer a dependency.
  - `handleStart` drops the `state` option (`isesh start --state` is removed in
    the CLI). The default CLI is `claude` (option > session `cli` field >
    `claude`); the global `default_cli` state key is no longer read.
  - `deleteSession` no longer deletes `~/.ist/state/sessions/<n>.json` or its
    `.meta.json`; `DeleteSessionResult` loses `state` / `stateMeta`.
  - `renameSession` no longer moves the session state file;
    `RenameSessionResult` loses `state`.
  - `prune`: state/meta mtimes no longer count toward last activity, the
    `durable-state` protection is gone, and state files are never archived
    (`ArtifactKind` loses `state` / `stateMeta`). Restoring an older batch still
    moves its recorded items back by path.

- `StartSessionOptions.env` removed (`src/logsession.ts`). `startSession()` no longer sets
  `process.env.SKIT_ENV`; sesh is decoupled from skit (skit-decoupling plan §2 #1).
- `handleStart()` options: `env` removed (the `Environment:` banner line is gone with it).
- `env-hygiene`: `SKIT_` is no longer a reserved prefix (`RESERVED_PREFIXES` = `IST_`, `CHOOK_`).
  `--env-var SKIT_ENV=...` is now accepted and is the supported way to pass a skit env
  (skit-decoupling plan §2 #4a).
