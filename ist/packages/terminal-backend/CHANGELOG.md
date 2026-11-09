# Changelog

## 0.6.0

### Added
- Display `title` for the terminal tab, passed through verbatim (the caller formats it, e.g. a CLI
  badge + session name; this package never builds one). ConPTY only; tmux ignores it (set-titles
  owns the tab title). Omitted → the session name, as before.
  - v1: `LaunchSpec.title` (createSession), `renameSession(name, newName, { title })`
    (`RenameOptions`), `attachInteractive(name, { title })` (`AttachInteractiveOptions`).
  - legacy: `CreateSessionOptions.title`, `renameSession(t, newName, newLogFile?, { title })`
    (`RenameSessionOptions`), `attachInteractive(t, { title })` (`AttachInteractiveOptions`).
- Fixes the CLI badge vanishing from the VS Code tab on Windows: the attach bridge and the
  supervisor used to force the bare session name over every child title.

### Changed
- `@ist/conpty-attach` ^0.3.0 (`title` option), `@ist/conpty-supervisor` ^0.6.0 (`create.title`,
  `rename.title`). With an older supervisor daemon the attach path still shows the title (the
  bridge rewrites it); only the subscribe/rename push falls back to the name.

## 0.5.5

### Removed
- `unsetEnv` removed (owner decision, unused). The `createSession` option from 0.5.4 is gone, along
  with its validation, the tmux `env -u` wrapper and the ConPTY env delete. The backend does not
  change the environment variables of outside CLIs: we do not know what they are for, so changing
  them only disrupts the system. loggable-core 0.9.5, sesh-session 0.7.4 and cli-host-claude removed
  the same thing for the same reason. Passing `unsetEnv` now throws `TerminalInvalidOptionError`
  (unknown option), as it did before 0.5.4. `createSession` behaves the same as in 0.5.3.
- Kept from 0.5.4: the `isDaemonUnreachable` fix for `ConnectionLostError`.

## 0.5.4

### Added
- `createSession` option `unsetEnv?: string[]`: env var names that the new session must not
  have (sesh-mgr request). The caller's own `process.env` does not reach a tmux server that is
  already running. That server passes its global environment to every new session, and
  `new-session -e NAME=` only sets the var to an empty value, it does not remove it.
  - tmux: the command runs through `env -u NAME …`, built as argv. A multi-word command becomes
    `env -u … <argv>`. A single shell-string command becomes `env -u … <default-shell> -c <string>`,
    which is the same shell tmux would use. `default-shell` is read from the running server; when
    no server is running it falls back to `$SHELL`, then `/bin/sh`. GNU, BSD/macOS and busybox
    `env` all support `-u`. The tmux server's `update-environment` and global env are not changed.
  - ConPTY: the names are removed from the inherited child env. Names match without regard to
    case, as on Windows.
  - Names must match `[A-Za-z_][A-Za-z0-9_]*`. Any other name throws
    `TerminalInvalidOptionError` before anything runs. A name that the same call also sets in
    `env` keeps the set value.
  - When `unsetEnv` is omitted or `[]`, nothing changes: the argv and env are byte-identical.

### Fixed
- `isDaemonUnreachable(err)` no longer returns true for a dropped connection to a running daemon
  (v1 `ConnectionLostError`, which is a subclass of `ServerUnavailableError`), whether raw or wrapped
  in a `TerminalCommandError`. In that case the session can still exist behind a restarting router.
  This matches ConPtyCore's own `has`/`list`/`info`.

## 0.5.3

### Fixed
- `ConPtyBackend` (0.4 surface) no longer keeps a failed daemon connection on the instance. Before,
  one failed connect (no supervisor yet, `autoStartDaemon: false`, spawn timeout) made every later
  call on that instance fail with the same error even after a supervisor came up. Now the next call
  dials again (msg-mgr report). v1 `ConPtyCore` already retried.
- `TmuxBackend.createSession` honours `cols`/`rows` (`new-session -x/-y`, as v1 TmuxCore). Without
  them the tmux argv is unchanged; values tmux cannot take (≤0, NaN) are ignored as before.
  loggable-core C4 (create at the caller's terminal size) now works on Linux too.

### Added
- `isDaemonUnreachable(err)` (root and `/conpty`): true for "no ConPTY supervisor reachable" —
  the 0.4 connect errors (raw or wrapped by `throwOnError`) and v1 `ServerUnavailableError`.
  Replaces matching the internal `NO_DAEMON_RE` message pattern.

### Changed (win32 command resolution, v1 ConPtyCore — win-dev 11/04 decision)
- `resolveWin32Argv` now uses the same rule as loggable-core 0.9.0 (rule D), so 0.9 and 0.10
  consumers start the same program:
  - PATH is scanned directly (not `where.exe`): PATHEXT and the current directory do not matter.
  - PATH order wins. In one directory `.exe` > `.cmd` > `.bat` > an extensionless (POSIX) shim.
    Before, an `.exe` anywhere on PATH beat an earlier directory's `.cmd`, which could pick another
    tool's binary of the same name.
  - A `.ps1` with nothing runnable before it runs as
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <ps1> …args` (was: rejected with
    `CommandFailed`).
  - Kept: `.cmd`/`.bat` → `%ComSpec% /c`; cmd metacharacters in their arguments are rejected
    (`InvalidOption`, D1); an absolute `.cmd`/`.bat` with a same-folder `.exe` runs the `.exe` (A5).
  - `Win32ResolveDeps` gains `path`; `where` is deprecated (still accepted, same rule).
- deps: `@ist/conpty-supervisor` ^0.5.4 (`findSessionForPid`, router `hostPid`, one dependency less).

## 0.5.2

### Changed (F1, owner decision 11/04: the control plane runs at the user's normal rights)
- win32 launch order in `spawnDetachedOutsideJob`: a caller at Medium integrity and outside a Job
  still starts the watchdog directly. A caller at High integrity (SSH, elevated terminal) or inside
  a Job now starts it through a **scheduled task** first (Interactive logon of the current user,
  RunLevel Limited → session 1 / Medium). The task runs `env-launch.js --merge-detach`, which merges
  only the caller's `IST_*` variables into the user's own environment, starts the watchdog detached
  and exits; the task registration is deleted right after. If the task cannot run (no logged-on
  user, Task Scheduler error) the order is breakaway → WMI as in 0.5.1, and the supervisor (≥0.5.3)
  then restricts its High control pipe to the current user with a Medium label.
  `IST_SUPERVISOR_LAUNCH=task|breakaway|wmi` forces a path.
- deps: `@ist/conpty-supervisor` ^0.5.3 (pipe security, daemon env without `NODE_OPTIONS`),
  `@ist/conpty-attach` ^0.2.2 (A6 bare LF fix).

## 0.5.1

(First stable 0.5 release; there is no 0.5.0 — glpkg `--bump patch` from 0.5.0-beta.4 gave 0.5.1.)

### Changed (Windows capability-matrix fixes, win-dev 11/04)
- `@ist/conpty-supervisor` ^0.5.1 and `@ist/conpty-attach` ^0.2.0. What this changes for callers
  on ConPTY:
  - A session whose process ended is gone, as on tmux. `hasSession` is false, `listSessions` omits
    it (so `isActive: true` on listed sessions is now accurate), `capture`/`send*` throw
    `SessionNotFoundError`, and the name can be created again (E1/E3). The router also drops
    sessions whose host died, and the host processes exit after kill and `shutdown{all}` (E4/E5).
  - `capture({ansi:true})` matches tmux `capture-pane -e`: one line per screen row, literal spaces
    (no `ESC[nC`), viewport unless `history`/`lines` is given. Stripping SGR gives `content`. The
    M7/M8 consumer corrections 2 and 3 (spaces, wrapped rows) are no longer needed.
  - `attachInteractive` prints `[session exited]` / `[detached from <name>]`, stops resize retries on
    a dead session, and reconnects after a router restart. A session that ended before the attach
    came up throws `SessionNotFoundError` (attach code `SessionExited` is classified like that).
- P2: on win32 the control plane (watchdog) is started outside the caller's Job object, so it
  survives the end of an SSH connection (OpenSSH jobs are KILL_ON_JOB_CLOSE). A PowerShell helper
  (C# compiled once and cached at `%LOCALAPPDATA%\ist\supervisor\istlaunch-v1.dll`) uses
  `CREATE_BREAKAWAY_FROM_JOB` when the caller is in a job, falls back to WMI `Win32_Process.Create`
  (environment handed over through `env-launch.js`) when breakaway is refused, and falls back to the
  previous Node spawn on any helper failure. `IST_SUPERVISOR_BREAKAWAY=0` turns the helper off;
  `IST_SUPERVISOR_LAUNCH=wmi` forces the WMI path (diagnostics). Non-win32 is unchanged.
  Surface: launched over SSH, the control plane survived the disconnect with the caller's
  environment, both by breakaway (729 ms) and by forced WMI (587 ms).

### Fixed
- ConPTY sessions now start in the caller's directory when no `cwd` is given. This applies to both
  v1 `ConPtyCore.createSession` and the legacy `ConPtyBackend.createSession`. The default is
  `process.cwd()` at create time, which is how tmux behaves: a new session inherits the caller's
  directory.
  - Before, no `cwd` was sent to the supervisor, so it spawned the session in its own cwd. On win32
    that is the router's cwd, which is the workspace of whichever session started the router. Every
    later session therefore opened in that first workspace (seen on the Surface).
  - An explicit `cwd` still takes precedence. `SessionDetails.cwd` now reports the cwd that was
    used.
- Tests: a fake-wire unit test, plus a real daemon-mode test for each path. That test creates two
  sessions from two different cwds and checks each session's `pwd`. Both new tests fail without
  the fix.

## 0.5.0-beta.4

### Changed (D14: node-pty arrives inside the supervisor)
- `@ist/conpty-supervisor` is now `^0.4.1-beta.0`. That version ships node-pty's win32 runtime in
  its own `vendor/` folder.
  - A global registry install on Windows therefore loads node-pty with no download. Measured on the
    Surface: loads in 15–51 ms, online and offline.
  - Nothing is built on any OS.
- `@ist/conpty-attach` is now `^0.1.1-beta.2`. It uses the same supervisor range, so only one
  supervisor is installed. Before, attach brought a second, nested copy (0.4.0-beta.1).
- Removed `node-pty` from `optionalDependencies`. The registry never delivered it, and the vendored
  copy replaces it. node-pty is now an exact devDependency (`1.1.0`), used only by the Linux
  real-pty tests (parity, router-restart, options). The backend itself never imports node-pty.

## 0.5.0-beta.3

### Fixed
- `@ist/conpty-attach` is now declared as a dependency (`^0.1.1-beta.1`). The ConPTY
  `attachInteractive` path imports it, but no version declared it. A registry install therefore
  failed on Windows with `Cannot find package '@ist/conpty-attach'`. conpty-attach 0.1.1-beta.x also
  sends the console size once at attach, so a TUI is no longer drawn at 80×24.
- `@ist/conpty-supervisor` moved from `optionalDependencies` to `dependencies`. The GitLab group
  registry drops `optionalDependencies` (and `os`) from package metadata, so npm never installed it.
  On Linux it is pure JS and is only imported on win32 (node-pty is loaded lazily). Supervisor
  0.4.0-beta.1 (with W-A A3) no longer declares `os: ["win32"]`.
- `node-pty` stays in `optionalDependencies` for now. Because of the registry behaviour above it is
  still not installed through the registry. How it gets installed is a separate decision.

## 0.5.0-beta.2

### Fixed
- ConPTY clients (v1 `ConPtyCore` and 0.4 `ConPtyBackend`, including the `pickBackend` path) now
  use `IST_SUPERVISOR_PIPE` when no `pipePath` is given. That is the same variable the supervisor
  daemons read. The order is: explicit `pipePath`, then `IST_SUPERVISOR_PIPE` if it is not blank,
  then the supervisor default.
  - Before, a client always dialled the hard-coded default pipe. A daemon started with
    `IST_SUPERVISOR_PIPE` listened somewhere else. When an old stack was also running on the
    default pipe, a new client attached to the old router without any warning.
  - A daemon spawned by the client inherits the client env. So `IST_SUPERVISOR_REGISTRY` follows
    the same rule, and the spawned daemon gets the resolved pipe.

### Added
- ConPTY extension `ConPtyCore.shutdownSupervisor({ scope })` (W-A A3, D4). It is exported from
  `/conpty` and is not part of the v1 core. The CLI, with its confirmation step, belongs to sesh-cli.
  - It never starts a supervisor. If none is running, it returns `{ running: false }`.
  - `'control'` is the default. The router restarts and sessions survive. This works with any
    daemon.
  - `'all'` kills every session in the shared supervisor, across all namespaces. Then the router
    and the watchdog exit. The result contains `killed`, the logical names in this namespace, and
    `killedOther`, a count for the other namespaces.
  - `'all'` needs the daemon feature `shutdown.scope`; without it the call throws
    `CapabilityUnsupported`. An older router would silently treat `'all'` as `'control'`.
  - After the call, the instance is disconnected. The next call connects again.
  - Requires `@ist/conpty-supervisor` with W-A A3, which is not yet published.

## 0.5.0-beta.1

### Changed (win32 launch, W-A A5 — `docs/w-a-design.md` §1.2)
- **Breaking on win32 (D1, fail-closed):** if a command resolves to a `.cmd`/`.bat` and an argument
  contains `& | < > ^ % ! "`, CR or LF, `createSession` throws `InvalidOption` (keys `['argv']`). The
  message names the rejected characters. This closes the `cmd /c` injection path (BatBadBut class).
  Pass that data through a file or env instead.
- A same-name `.exe` is used before a `.cmd` shim, including next to an absolute `.cmd`/`.bat` path.
  An `.exe` does not go through cmd, so the D1 rejection never applies to it.
- `where.exe` lookup uses the env the program is spawned with (client env + `LaunchSpec.env`), so
  the PATH is the same for lookup and spawn.

### Fixed
- ConPTY v1 (`ConPtyCore`) recovers when the supervisor connection drops (W-A A1, `docs/w-a-design.md` §2.3).
  Before this fix, after a router restart a long-running consumer timed out on every call until the
  process restarted.
  - Dropped connections are detected through the wire's `onClose`, or else the PipeClient socket
    `close` event, or else a socket error such as EPIPE.
  - In-flight calls end at once with `ServerUnavailable`. The next call reconnects and runs `hello`
    again, so capabilities are recomputed.
  - Read-only queries (`hasSession`, `listSessions`, `getSessionInfo`, `capture`) retry once.
    Input is never resent.
  - A lost connection is never reported as "no session" (`false` / `[]` / not-found).
  - A raw `watch` ends with `onError`. A screen `watch` keeps polling through one drop.
  - Right after a drop, the backend re-dials for 3 s before auto-starting a daemon, so the watchdog
    can bring the router back first.
  - `pasteText` / `pressKeys` re-check their capability against the wire they actually write to.
  - With supervisor ≥ the `PipeClient.onClose` release, its public `onClose` is used and a `ConnectionClosed`
    rejection counts as a lost connection. Older supervisors fall back to the socket `close` event.

## 0.5.0-beta.0 (2026-10-31)

New interface v1 (`architecture/campaigns/tmux-dip/interface-v1.md`). The legacy root
`ITerminalBackend` export is unchanged.

### Added
- `@ist/terminal-backend/v1`: v1 types and errors, structured `Capabilities`,
  `createTerminalBackend` / `assertBackend`, `CAPABILITY_PATHS` / `hasCapability`, `KEY_NAMES`,
  `PACKAGE_VERSION`.
- `@ist/terminal-backend/tmux`: `TmuxCore` (argv-direct tmux: lifecycle, info, identity, input,
  capture, watch, transcript) and `createTmuxExtensions` (tmux-only extensions).
- `@ist/terminal-backend/conpty`: `ConPtyCore`. It sends the supervisor `hello` on connect and
  builds v1 capabilities from the advertised feature list. A protocol 0 (pre-hello) daemon gives
  every optional capability `false` (fail-closed).
- `@ist/terminal-backend/testing`: `defaultExecutor` / `CommandExecutor` and the shell-word helpers.

### Fixed
- A trailing `;` in literal input is kept on every v1 path (tmux `send-keys` would otherwise
  treat it as a command separator).

### Dependencies
- `@ist/conpty-supervisor` (optional): `^0.4.0-beta.0` (adds `hello`).

### Provisional surfaces — do not rely on them yet
These two surfaces are published, but **callers should not depend on them yet**. The Windows
measurement W1 (`docs/w1-winbox-probe.md`) has not been run, and its result can change both.

- **S1 — paste bracket option.** `PasteOptions` (`src/v1/types.ts`) currently has only
  `submit?: boolean`. `pasteText` always asks for a bracketed paste: tmux uses
  `paste-buffer -p`, and ConPTY uses supervisor `sendText{bracketed:true}`, which wraps only
  when the app turned on DECSET 2004. W1 may add `bracket?: 'auto' | 'always'`, and the meaning
  of the default may change.
- **S2 — `input.bracketedPaste` capability.** tmux reports `true`. ConPTY reports `true` when the
  daemon advertises `sendText.bracketed`. On ConPTY this has not been verified through conhost.
  If W1 fails, ConPTY will report `false`, and callers that require it (send-retry, messenger)
  will fail at startup on Windows. A replacement capability (name not decided) may be added.

W1 changes ship in **0.5.0-beta.1**. **There is no stable v1 before W1 lands.**
