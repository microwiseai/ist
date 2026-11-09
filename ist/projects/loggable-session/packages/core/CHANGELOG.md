# Changelog — @ist/loggable-core

## 0.9.6 — display title passed to the backend (Windows tab CLI badge)

- `title = getProcessTitle(<session name without prefix>, cliType)` (from `@ist/terminal-display`,
  the title-format SSOT) is now passed on every OS to `createSession({ …, title })`,
  `attachInteractive(t, { title })` (start without detach, and `attach()`, which uses the active
  session's cliType) and `renameSession(t, newName, newLogFile, { title })` (built from the NEW
  name). ConPTY sets it as the tab's OSC-0 title, so the VS Code tab keeps the CLI badge
  (e.g. `✽name`); tmux ignores it (tmux commands unchanged).
- Deps: `@ist/terminal-backend` ^0.6.0 (conpty-attach 0.3.1, conpty-supervisor 0.6.0),
  `@ist/terminal-display` ^0.7.0-beta.5. One copy of each.

## 0.9.5 — option from 0.9.3 removed

- Removed: StartOptions.unsetEnv (owner decision). Core no longer changes the environment of
  external CLIs whose variables it does not own. The launch input is the same as in 0.9.2.
  The CLI preflight API from 0.9.4 is unchanged.

## 0.9.4 — CLI preflight is public API

- Exported from the package index: `checkCliPreflight(adapter)`, `resolveCliPreflightTarget(adapter)`,
  `cliPreflightErrorMessage(result, cliType)` and types `CliPreflightResult`,
  `CliPreflightSource`, `PreflightAdapterLike`.
- `CliPreflightResult` now also carries `source` (`launchPrefix` | `resolveExecutable` | `command`),
  `method` (`exists` | `path`), `resolvedPath` (when ok) and `reason` (when not ok). `ok` / `checked`
  are unchanged.
- `start()` uses the same function; resolution order, checks and the error text are unchanged.
- README added (preflight API).

## 0.9.3 — start option (removed in 0.9.5)

- Added a start option that removed named env vars from the launched CLI. Removed in 0.9.5.

## 0.9.2 — CLI preflight: adapter resolveExecutable fallback

- Preflight check target order is now ① `resolveLaunchPrefix?.()[0]` → ② `resolveExecutable?.()`
  (used when ① is absent, throws or is empty, and ② returns a non-empty string) → ③
  `adapter.command`. ①/② absolute path (POSIX or win32) → `existsSync`, bare name → PATH lookup;
  ③ is unchanged (`findExecutable(command)`). Both methods are optional and duck-typed.

## 0.9.1 — CLI preflight honors the adapter launch prefix

- **Preflight uses `resolveLaunchPrefix()` when the adapter has it** (adapters-core ≥ 0.4.5;
  duck-typed, so ^0.4.1 keeps working). `prefix[0]` absolute (POSIX or win32 `C:\…`) →
  `existsSync`; bare name → PATH lookup (`findExecutable`). Method absent / throws / returns `[]`
  → previous check `findExecutable(adapter.command)`. Fixes agy on Windows (not on PATH; the
  adapter launches `%LOCALAPPDATA%\agy\bin\agy.exe`). The error names the path/name actually
  checked. New module `src/cli-preflight.ts`.

## 0.9.0 — stable (0.9.0-beta.9 + C5 + C8)

- **Startup prompts via the terminal backend (C5).** `@ist/cli-startup` ^0.3.0. Core passes
  `io = { capture, typeText, pressKeys }` over `@ist/terminal-backend/v1` (namespace `''`):
  capture = plain `.text`, 50 lines of history, `onError: 'empty'`. Now runs on **every OS**
  (tmux on Linux, ConPTY on Windows — the win32 skip is gone). On ConPTY, `pressKeys` needs the
  backend's `input.keyNames` (a supervisor with `hello`, 0.5.x); without it the startup step only
  warns. Adapter string responses keep their 0.2.1 meaning (`'1'` → type `1` + Enter; tested on
  the installed codex / gemini / agy / aider handlers). Real failures are now warned instead of
  being swallowed as "cli-startup not installed".
- **Adapter launch files (C8, backport of main ebaaf54).** Optional adapter hooks
  `ensureLaunchFiles?(id)` (before createSession; failure → release + `Launch failed: …`) and
  `releaseTempFiles?(id)` (after the session ended: stop, attach return, stale cleanup;
  best-effort). `ActiveSession.launch_session_id`. Adapters without hooks are unchanged.

## 0.9.0-beta.9 — capability-matrix fixes (C1, C2, C4, L2 by-product)

- **Session size (C4).** `start({ cols, rows })` → backend `CreateSessionOptions.cols/rows`.
  Default: the caller's terminal size (`process.stdout.columns/rows`, TTY only); otherwise
  omitted (backend default, as before). Non-positive / non-integer values throw before any side
  effect. Note: TmuxBackend 0.5.x ignores cols/rows (the attaching client sizes the pane);
  ConPtyBackend sizes the pty.
- **Session cwd (C2).** The session cwd is always passed to the backend: `start({ cwd })`,
  default `process.cwd()`. Linux emits `new-session -c '<cwd>'` (single-quoted: one argument,
  spaces safe). Intended golden change.
- **win32 command resolution (C1 exception).** `resolveWin32Command` no longer runs `where.exe`;
  it scans PATH in-process with a fixed extension order, independent of PATHEXT. Per PATH dir
  `.exe` > `.cmd` > `.bat` win over an extensionless POSIX shim; `.ps1` only when no runnable
  match exists, run as `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <ps1>` (no longer
  `cmd /c`).
- **Linux `.txt` lost/garbled lines (3/150).** An escape sequence or UTF-8 character split
  across two pipe-pane raw reads leaked into the log as literal text (`[38;5;246mline 23`).
  `TerminalEmulator.write()` now holds an incomplete escape tail until the next write, and the
  PipePane streamer decodes with a stateful `StringDecoder`. Replaying a real 700 KB Claude raw
  stream in random chunks: 148 differing lines before, byte-identical after.
- **CLI-neutral names.** `start({ cliSessionId })` (the old `claudeSessionId` still works).
  metadata.json writes `cli_session_id` and keeps writing the legacy `claude_session_id` alias
  (external readers: sync, turn, detector, token-stats). New helper `getCliSessionId(rec)` reads
  the new field first. `showLogs` prints `🔑 Session:`.
- Backend-neutral messages: `Terminal session '…' already exists` / `… not found` (was `Tmux session`).
- Deps: `@ist/terminal-backend` ^0.5.1 (stable; installs 0.5.2 → conpty-supervisor 0.5.3).
  Removed the duplicate optional `@ist/conpty-supervisor` (backend brings it as a regular dep) and
  the unsatisfiable optional `@ist/session-guard@^0.1.0` (unused; only 0.2.0-beta.0 exists).

## 0.9.0-beta.0 … 0.9.0-beta.3 — tmux-dip (tmux only via @ist/terminal-backend)

- All tmux calls go through `@ist/terminal-backend` (^0.4.0-beta.4): set-option, set-environment,
  rename-session, the log processors' capture-pane / pipe-pane. The arguments tmux receives are
  byte-identical, and the error behavior is unchanged (gate 5 tests).
- The tmux preflight is `backend.isAvailable()`. On Linux the message is unchanged. On Windows the
  ConPTY supervisor is now checked up front ("ConPTY supervisor is not available") instead of
  failing later at session creation.
- The CLI preflight is an in-process PATH lookup (`find-executable`: PATH, plus PATHEXT when
  defined) instead of running `which`/`where`. **Intended stricter behavior on Windows:** the
  current directory is no longer searched first (`where.exe` did); only PATH is searched.
- New public module `processors/log-backend` (processor tmux convention, `captureForLog`,
  `startRawLog`, `stopRawLog`).

## [Unreleased]

Profile inheritance is retired. Each profile is now loaded exactly as written:
nothing is merged in from a parent profile.

### BREAKING CHANGES

- **`FileSystemRegistry.loadProfile` no longer resolves inheritance (P3).**
  It returns the profile as parsed. It no longer walks a parent chain, no
  longer produces `inheritedPrompts`, and no longer merges `job` from a parent.
  A profile that used to get its `job` or prompts from a parent must now
  declare them itself. The `raw` option is still accepted for API
  compatibility, but both paths now behave the same.
- **The frontmatter parser/serializer ignores the retired keys (P4c).**
  `profile-inherits`, `extends` and the legacy `tdaRole` key are ignored when
  parsing and never written when serializing. `tdaRole` is **not** mapped to
  `sessionRole`, so a profile that only declares `tdaRole` now has no role.
  `sessionRole` is the only role key.
- **`@ist/core` requirement raised to `^0.4.0` (optionalDependencies).** `ProfileWithProperties`
  no longer declares `sessionRole` itself. It gets it from
  `Profile.sessionRole` in `@ist/core` 0.4.0, which is the one place the role
  type is declared. On `@ist/core` < 0.4.0, `profile.sessionRole` is a type
  error.

### Features

- **Status bar identity (profile / role).** `start()` passes
  `options.profile.name` and `options.profile.sessionRole` to
  `applySessionDisplay` unchanged (both the detach path and the attach-now
  path). The role is never derived from anything else. `start()`'s `profile`
  option is typed `ProfileWithProperties`, and a plain `Profile` can still be
  passed to it. Requires `@ist/terminal-display` `^0.5.2`, the first release
  with `SessionDisplayOptions.profile` / `role` (dependency floor raised from
  `^0.5.0`).
- Includes the 0.7.1 aider registration: `@ist/adapters-aider` is an optional
  dependency and is registered in `adapter-shim` (cherry-picked from
  `release/0.7.1` ef9c475).
- `sessionRole` is recognized and survives a parse → serialize round trip
  (P0-a).

### Chores

- Kit-specific names were removed from fixtures and comments (for example,
  the golden fixture profile `tda-worker` is now `demo-worker`).
- Outdated comments in tests were corrected, and test assertions that used
  field names removed from `@ist/core` 0.4.0 were replaced.
