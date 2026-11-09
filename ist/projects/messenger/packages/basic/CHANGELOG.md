# Changelog

## 0.5.0 — 2026-11-04

### Changed
- `@ist/terminal-backend` `0.4.0-beta.4` → **`^0.5.1`** (stable). Linux: no change; the tmux argv golden,
  the error-behavior gate 5 and the real-tmux tests pass unchanged.
- **Windows: user session names map to backend names** (`m1` → `ist--m1`). The ConPTY backend now uses its
  default prefix `ist--` (it was `''`). `listSessions` and `getCurrentSession` return user names (`m1`).
  New `tmux.toUserSessionName(name, backendType)` and `tmux.CONPTY_SESSION_NAMESPACE`.
- **Windows: read calls never start the supervisor** (capability matrix M10). `hasSession`, `listSessions` and
  `capturePane` use a second backend with `autoStartDaemon: false`. If the supervisor cannot be reached, the
  session does not exist: `false`, `[]`, `TerminalSessionNotFoundError`. A failed connect is not cached, so the
  next read tries again. Before, a read started the supervisor (and `listSessions` could reject).
- **Windows: multi-line text is always a bracketed paste** (M9). `sendLiteral` with a newline now goes through
  `sendText(…, { bracketed: true })`; `sendKeys` / `sendText` were bracketed already.

### Tests
- `tests/tmux.conpty.test.ts`: the Windows path on any OS (platform forced to win32, fake supervisor module):
  name mapping both ways, reads with no supervisor (one connect each, no daemon spawn), retry after a failed
  connect, bracketed multi-line.

## 0.5.0-beta.1 — 2026-10-30

### Changed
- `@ist/terminal-backend` `0.4.0-beta.1` → **`0.4.0-beta.4`**: typed errors, `throwOnError`, and timeouts.
- **Every tmux call has a 2 s limit** (`tmux.TMUX_CALL_TIMEOUT_MS = 2000`, the same value as `@ist/send-retry`).
  0.4.1 had no limit, so a hung tmux hung the caller. A timeout now gives the same result as any other failed
  tmux call did in 0.4.1: `hasSession` → `false`, `listSessions` → `[]`, `getCurrentSession` → `null`, and every
  other function rejects with `TerminalTimeoutError`.
- `capturePane` uses the backend's `throwOnError`. It rejects on any tmux failure, as 0.4.1 did. The
  beta.0 workaround (a second `has-session` call after an empty capture) is gone, so the tmux arguments are now
  exactly 0.4.1's in every case. The reject is now typed (`TerminalSessionNotFoundError` / `TerminalCommandError`),
  instead of exec's `Command failed: …` text.
- `listSessions` deliberately does NOT use `throwOnError`. 0.4.1 returned `[]` on every failure, not only for
  "no server".

### Tests
- New gate 5, `tests/tmux.errors.test.ts`: the error behavior matches 0.4.1. It checks `hasSession`, `capturePane`,
  `listSessions`, `getCurrentSession` and the send functions for: no session, no server, tmux not installed,
  the command fails, and timeout. The oracles are the 0.4.1 function shapes over the same executor, and the
  verbatim 0.4.1 exec strings on real tmux. The hung-tmux test checks that each call ends at the limit.
- Real-tmux tests run on a private tmux server: `tests/isolatedTmux.ts`, copied from send-retry. It removes
  `$TMUX`, uses a mkdtemp `TMUX_TMPDIR`, checks the routing and fails closed if it is wrong, and cleans up only
  with `kill-server` on the private socket. `tests/tmux.multiline.tui.test.ts` moved onto it; before, its
  cleanup was a bare `tmux kill-server`. "tmux not installed" runs with a minimal PATH.

## 0.5.0-beta.0 — 2026-10-30

### Changed (BREAKING)
- **All terminal calls go through `@ist/terminal-backend` `0.4.0-beta.1`** (new runtime dependency).
  Linux: TmuxBackend runs tmux as an **argv** (`execFile`, no shell). Windows: ConPtyBackend.
  This package no longer contains tmux command strings.
  - The arguments tmux receives are **byte-identical** to 0.4.1, locked by `src/tmux.golden.test.ts`.
    It compares every call with the argv a real bash makes of the 0.4.1 `exec` strings.
  - `sendKeys` / `sendText` keep bracketed paste: `sendText(…, { bracketed: true })` → `paste-buffer -p -b B -d -t =<name>:`.
  - The event log wrappers (`_primitive`) and the 0.4.1 name validation are unchanged.
    The validation runs before the backend, so there are two layers of defense.
- **`tmux.getCurrentSession()` and `SessionResolver.getCurrentSession()` are now async** (`Promise<string | null>`).
  When `IST_SESSION_NAME` is set, the backend returns it first; otherwise it uses `tmux display-message -p "#S"` inside tmux, as before.
- Timing: the 50 ms pause between `load-buffer` and `paste-buffer` is gone. The backend runs both back to back.
  The real-tmux multi-line test (`tests/tmux.multiline.tui.test.ts`) passes.

### Kept
- `capturePane` still rejects for a missing session. The backend returns `''` on a tmux error, so an empty capture is checked again with `has-session`.
  That second argv only appears when the pane is empty.

### Added
- `tmux.sendLiteral(session, text)`: types text literally with `send-keys -t =<name>: -l -- <text>`.
  The argv is the same as the literal text of `imessenger key`. The event log records it as `send`.

### Tests
- Unit tests now inject the backend executor (`tmux._setExecutorForTests`, `runArgv`) instead of mocking `child_process.exec`.
  The assertions now compare against `legacyArgv(<0.4.1 string>)`.
- New: `tmux.golden.test.ts` (byte-identical argv, call order, temp-file bytes) and `tmux.backendBehavior.test.ts`.
  The second one checks that unquoted `;`, `|`, `&`, `$()`, backticks and `#` throw in the backend, that `$VAR` is not expanded, and that basic rejects the same input first.

## 0.4.1 — 2026-10-30

### Security
- Session and key names are validated before they go into a `tmux` shell command.
  `tmux.ts` runs tmux through `child_process.exec` with these values unquoted, so a target such as
  `x;cmd`, `$(cmd)` or a backtick ran in the shell, e.g. through `SessionResolver.resolve(target)` →
  `hasSession`, or `sendKey` (`imessenger approve-key --named`).
  - Session names must match `[A-Za-z0-9._-]+` (every isesh / `ist--` name does). Checked in
    `hasSession`, `sendKeys`, `sendText`, `sendEnter`, `sendEscape`, `sendKey` and `capturePane`.
  - `sendKey` key names must be a tmux key name: `Enter`, `Escape`, `Up`/`Down`/…, `Tab`, `BTab`,
    `Space`, `F1`–`F12`, `KP0`–`KP9`, … (case-insensitive), optional `C-`/`M-`/`S-` prefixes, or one
    letter/digit/`.,/_+=:@%-` character.
  - Anything else throws `UnsafeTmuxArgError` (`code: 'UNSAFE_TMUX_ARG'`, `kind: 'session' | 'key'`)
    and no shell is started. The emitted tmux commands for valid input are unchanged.

### Changed
- `hasSession` now **throws** `UnsafeTmuxArgError` for an invalid name (it returned `false` for
  any error before). `SessionResolver.resolve` therefore rejects for such a target, and
  `BasicSender.send` returns `{ success: false, error: 'Invalid session name …' }`.

### Added
- `tmux.UnsafeTmuxArgError`, `tmux.isSafeSessionName`, `tmux.isSafeKeyName`,
  `tmux.assertSafeSessionName`, `tmux.assertSafeKeyName`.

## 0.4.0 — 2026-10-25

### Changed
- **The event log moved to [`@ist/messenger-events`](https://gitlab.com/microwiseai/ist.projects.messenger.packages.events) `^0.1.0`**, now a runtime dependency.
  `src/eventLog.ts` and `src/prefixes.ts` are now re-export shims, so the `eventLog` facade, the `Event*` types, `DEFAULT_PREFIXES` and `stripKnownPrefix` keep working.
  The file path and format are unchanged (`~/.ist/logs/messenger-events/YYYY-MM-DD.jsonl`, `v:1`).
  The format documentation now lives in the messenger-events README; this README points there.
- `ver` still records the basic-messenger version: basic registers itself as the log host.
  A new field, `evVer`, records the messenger-events version.

### Added (from messenger-events 0.1.0)
- Retention is configurable with `IST_MESSENGER_EVENTLOG_RETENTION_DAYS` (default 120).
- Daily cap `IST_MESSENGER_EVENTLOG_DAILY_MAX_MB` (default 64): when it is hit, one `{event:'capped'}` line is written and the rest of that day is skipped.
- Total cap `IST_MESSENGER_EVENTLOG_TOTAL_MAX_MB` (default 1024): the daily cleanup deletes the oldest days first and never deletes today's file.
- A reader, `readEvents`, available from `@ist/messenger-events`.

### Removed
- **`IST_MESSENGER_EVENTLOG_BODY`**. The text body is never stored, and the variable is ignored. Only `len`, `sha12`, `tag` and session names are recorded.

### Tests
- `eventLog.test.ts` keeps only the tmux / `BasicSender` integration tests, plus checks for the shim's exports, `ver`/`evVer`, and the ignored BODY variable.
  The writer-only tests (caller/from resolution, tags, retention, caps, reader) moved to messenger-events.

## 0.3.1 — 2026-10-20

### Fixed
- `tmux.sendKeys` / `tmux.sendText` now paste with `tmux paste-buffer -p` (bracketed paste).
  Without `-p`, pasting a multi-line message of ≤800 B made Claude Code swallow the next Enter,
  so the message stayed in the input box. send-retry `experiments/multiline-enter/RESULTS.md`
  found this in 100% of runs without `-p`, and send-retry has used `-p` since 0.4.0.
  This affects every caller of these functions (BasicSender/`send()`, sbot, inbox).

### Tests
- Unit test: both paste-buffer commands include `-p`.
- Real-tmux test on a private tmux server with the fake-tui `swallow-cr` fixture (copied from
  send-retry `tests/fixtures/fake-tui.mjs` @ 18eef5e):
  - control: unbracketed paste → STUCK
  - `sendKeys` multi-line → SUBMITTED

## 0.3.0 — 2026-10-20

### Added
- `eventLog`: input-injection event log (JSONL) at `~/.ist/logs/messenger-events/YYYY-MM-DD.jsonl` (UTC).
  - `eventLog.scope(ctx, fn)` (AsyncLocalStorage) writes exactly one line per operation; nested scopes fold into the outermost one.
  - tmux input primitives (`sendKeys`, `sendText`, `sendEnter`, `sendEscape`, `sendKey`) add to the active scope, or write one `via:'lib'` line each when called outside a scope.
  - `BasicSender.send` / `send()` run in a `lib` scope (`reason:'no-session'` when the target is unresolved).
  - `reason`: kebab-case codes for lib-defined reasons; `error:<summary>` for thrown errors.
  - `eventLog.configure({caller, from})`. `from` falls back to `IST_MESSENGER_FROM`, then the current tmux session (cached once per process).
  - Text is recorded as `len` + `sha12` only; `body` is stored only with `IST_MESSENGER_EVENTLOG_BODY=1`.
  - `IST_MESSENGER_EVENTLOG=0` disables logging; `IST_MESSENGER_EVENTLOG_DIR` overrides the directory.
  - 120-day retention, cleaned at most once per UTC day.
  - `caller` + `callerSrc`: ctx (`option`) → `configure()` (`config`) → `IST_MESSENGER_CALLER` (`env`) → own `process.argv` (`self`) → parent `/proc/<ppid>/cmdline` `node_modules/@ist/<pkg>/` → `'<pkg>@<ver>'` (`parent`) → `null`. `@ist/basic-messenger` itself and test-runner args are never matched. A ctx with a `callerSrc` key (even `null`) is used as-is, with no fallback (`'flag'` for CLI `--caller`).
- Publish hygiene: `files` = dist, README.md, CHANGELOG.md, LICENSE; test files are excluded from the build.
  - `from` / `to` are normalized to isesh names (known prefixes `ist--`, `logsession-` stripped, any source). The original is kept in `fromTmux` / `toTmux` when it differs.
  - Send classification: explicit `kind` (ctx / `rec.set` / `SendOptions.kind`), otherwise an auto `tag` from the leading `[..]` of the text.
  - Typed placeholder result fields for the CLI: `stage`, `attempts`, `holds`, `dialog`, `expect`, `expectMatched` (`EventResultFields`). `stage`: `typed | sent | verified` (`submitted` kept in the type but deprecated).
  - Logging errors are always swallowed.
  - Tests: logging is OFF and the directory is a temp dir by default (`vitest.setup.ts`), so tests never touch the real log.
- README "Event log format" section (read by ist-stats).

## 0.2.3
- `tmux.sendKey` (named key, no Enter) for the approve-key path.
