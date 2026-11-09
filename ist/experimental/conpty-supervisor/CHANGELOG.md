# Changelog

## 0.6.0

### Added
- `title` on `create` (Supervisor `CreateOptions`, protocol, `PipeClient.create`, Router → host)
  and on `rename` (4th argument / protocol field): the OSC-0 tab title pushed on subscribe and on
  rename. The caller formats it (e.g. a CLI badge + session name); the supervisor emits it
  verbatim, control characters stripped. Omitted or empty → the session name, as before. A rename
  without a title falls back to the new name; a same-name rename with a title only changes the
  title. Features `create.title`, `rename.title` in `hello`.

## 0.5.4

### Added (H2 prep, win-dev 11/04)
- `findSessionForPid(pid, opts?)`: name of the session a process runs in (its parent chain reaches
  a session's pty root or host pid), or `null`. win32 reads the process table with PowerShell CIM,
  Linux with `/proc`; PID reuse is detected by creation time; any failure → `null`. Helpers
  `readProcessTable`, `ancestorsOf`, `sessionForAncestry`, `parseProcessLines` are exported for
  batch use. Design: `architecture/README.md` "Process → session lookup".
- Router `list` rows carry `hostPid` (optional `SessionMeta.hostPid`; additive).

### Removed
- Unused dependency `@xterm/addon-serialize` (the ANSI serializer is our own since 0.5).

## 0.5.3

### Added (F1/F7, owner decision 11/04)
- A router running above Medium integrity (started from SSH or an elevated terminal, when the
  backend's Medium launch was not possible) replaces its control pipe's security with a protected
  DACL for the current user + SYSTEM only and a Medium no-write-up label (`protectPipeIfElevated`,
  PowerShell + C# `SetSecurityInfo`). The user's Medium desktop clients can then connect; other
  accounts cannot. Before, those clients got `connect EPERM`. The pipe is never opened to all
  accounts. A Medium router does nothing. `IST_SUPERVISOR_PIPE_ACL=0` turns it off. The result is
  logged as `control pipe security: …`.

## 0.5.2

### Fixed
- Daemons no longer inherit `NODE_OPTIONS` / `VSCODE_INSPECTOR_OPTIONS`: the watchdog → router and
  router → host spawns drop them (`daemonSpawnEnv`, `DAEMON_ENV_STRIP`, exported). A chain first
  started from a VS Code "smart" terminal carried the js-debug bootloader (`--require …`), and once
  VS Code removed that file every new session failed, because each new host died at start
  (win-attach-poc 0c0269e). Session env is unchanged: it is what the client sends with `create`.

## 0.5.1

### Fixed
- `capture{ansi:true}` kept written trailing spaces out of a row (for example the space after a
  shell prompt `$ `), so `stripAnsi(ansi)` differed from the plain `content`. Only unwritten cells
  are trimmed now, the same rule as the plain render.

## 0.5.0

Windows capability-matrix fixes (win-dev 11/04). Behaviour changes are marked **(changed)**.

### Session end (E1, E3, E5)
- **(changed)** A session whose process exits is removed, as in tmux: `has` is false, `list` omits
  it, `send`/`capture`/`resize` fail with `SessionNotFoundError`, and the name can be created again.
  Before, the session stayed listed with its last screen and `send` returned ok. New hello feature:
  `session.endOnExit`.
- `SupervisorOptions.onSessionEnd(name, 'exit' | 'kill', exitCode?)`, `Supervisor.size`,
  `Supervisor.settled()` (waits for pending kill strategies). A `KillStrategy` may return a promise;
  the win32 strategy resolves when `taskkill` finishes.
- Host mode for `daemon.js` (`IST_SUPERVISOR_HOST=1`, set by the router): the host process exits when
  its session ends (exit or kill), when its create fails, or when no create arrives within
  `IST_SUPERVISOR_HOST_ORPHAN_MS` (default 30 s).
- **(changed)** The `shutdown` op ends the `daemon.js` process in every mode. Before, the server
  closed but the process could stay (the "daemon.js left after `shutdown{scope:'all'}`" finding).
- `PipeServerOptions.onRequestDone` / `onShutdown` hooks. `hello` also returns `pid`.

### Router (E1, E4)
- The router drops a session when its host connection is lost (confirmed by a fresh ping), when the
  host pid is dead (`isHostAlive`, wired in router-daemon), or when a host is unreachable on use.
  Downstream subscribers get an `exit` push (code -1) in that case.
- **(changed)** Host pipes are `<control pipe>-sess-<name>-<nonce>` (one per create). A leftover host
  can no longer hold the pipe of a new create, and test routers never share host pipes with the
  production router. `defaultHostPipeFor(name)` with no options keeps the old layout.
- Create checks that the pipe is answered by the spawned host (`hello.pid`). On any create failure
  the spawned host is shut down and killed (`killHost`), and nothing is registered.

### Capture (M7/M8 Windows corrections 2 and 3)
- **(changed)** `capture{ansi:true}` matches tmux `capture-pane -e`: one line per screen row (soft
  wraps not joined), runs of spaces are real spaces (no `ESC[nC` cursor moves), SGR escapes only,
  each line self-contained. Without `lines` it is the viewport only (before: the whole scrollback).
  `stripAnsi(ansi)` equals the plain `content` for the same `lines`. `@xterm/addon-serialize` is no
  longer used.

## 0.4.1-beta.0

### Changed (D14: node-pty ships inside this package)
- The published tarball contains `vendor/node-pty/`, which is node-pty 1.1.0 for Windows: its JS
  `lib/` plus the win32-x64 and win32-arm64 prebuilds. The `.pdb` debug files are left out. This
  adds 2.6 MB to the tarball and 5.4 MB unpacked.
  - Why: the GitLab group registry drops `optionalDependencies` from package metadata, so a
    registry install never got node-pty.
  - The vendor folder is not under `node_modules` and its `package.json` has no install script. npm
    never runs node-gyp for it on any OS, and nothing is downloaded at runtime.
- `loadNodePty()` first tries an installed `node-pty`. On win32 it then falls back to
  `vendor/node-pty`. `nodePtyOrigin()` reports which one was used, and
  `IST_NODE_PTY_SOURCE=module|vendor` forces one of them for diagnostics.
- Removed the `node-pty` entry from `optionalDependencies`, because the registry never delivered
  it. node-pty stays an exact devDependency (`1.1.0`); that is the copy that gets vendored at
  publish (`prepublishOnly` runs `scripts/vendor-node-pty.mjs`).
- License notices are in `vendor/node-pty/`: `LICENSE` (node-pty, MIT), `LICENSE.winpty` (MIT) and
  `LICENSE.conpty` (OpenConsole.exe/conpty.dll from Microsoft.Windows.Console.ConPTY, MIT).
- `scripts/probe-node-pty-sources.mjs`: a Windows probe. It checks that a global registry install
  loads node-pty and can spawn a pty, both online and offline.
- 0.4.1-alpha.pty.0 (dist-tag `pty-proto`) was a prototype. It also had a runtime npm download
  path, which was removed: it took 3.2–3.7 s and 66 MB of disk, and failed offline.

## 0.4.0-beta.1

### Changed
- Removed `os: ["win32"]`. The package is pure JS on import, because node-pty is loaded lazily.
  It is now a regular dependency of conpty-attach and terminal-backend, and Linux installs work.

### Added (W-A A3: startup, exit codes, shutdown scope, idle exit)
- **One watchdog.** On start, the watchdog listens on a lock pipe, `<control pipe>-wd`. If another
  watchdog already holds it, the new one exits 0 at once.
- **Exit codes** (`EXIT_CODES`): 0 means done, 75 means another router owns the pipe, 76 means
  restart the control plane.
  - The watchdog stops on 0 and 75. It respawns on any other code.
  - From the 6th respawn within 10 s, it backs off: 2 s, doubling up to 60 s. The backoff resets
    after a router stays up for 10 s.
  - router-daemon exits 75 when `listen` fails with EADDRINUSE. Before, it exited 1, and the
    watchdog respawned it in an endless loop.
- **`shutdown {scope}`** (hello feature `shutdown.scope`):
  - `'control'` is the default and the old behaviour. Hosts survive, the router exits 76, and the
    watchdog brings up a fresh router.
  - `'all'` kills every session and its host, and replies `{scope, killed}`. Then the router exits
    0 and the watchdog exits too.
  - An unknown scope is rejected with `InvalidOption`.
  - `PipeClient.shutdown({scope})` returns the reply.
- **Idle exit (D3).** If the router has 0 sessions and no create in flight for
  `IST_SUPERVISOR_IDLE_MIN` minutes, it exits 0 and the watchdog exits too. The default is 30
  minutes; 0 turns it off. The next consumer starts the router again.
- The watchdog also appends its lines to `IST_SUPERVISOR_LOG`.

### Changed
- POSIX: the router no longer unlinks a socket that another router is still listening on. It
  removes only a stale socket file (`listenExclusive`).
- SIGINT/SIGTERM to the router-daemon now exit 76 (restart) instead of 0. This keeps the old
  "watchdog respawns it" behaviour, because 0 now means done.

### Added (earlier)
- `PipeClient.onClose(cb)`: called once when the connection is lost from the far side, for example
  when the daemon or router exits or the pipe breaks. It is not called after the caller's own
  `close()`. If you register after the loss, `cb` runs on the next tick. Returns a disposer.

### Fixed
- When the connection is lost, in-flight requests and pending subscribes now reject with code
  `ConnectionClosed`. Before, they hung forever.
- Live subscriptions are dropped without a fake `exit`, because the session did not end.
- A socket error after connect no longer becomes an unhandled `error` event.
- Test note: `pipe-client.subs.test.ts` (F3, session exit) is already timing-flaky under machine load
  (2 of 3 baseline runs failed). This change does not cause it.

## 0.4.0-beta.0 (2026-10-31)

### Added
- `hello` handshake (R-CAP). `PipeServer` and `Router` answer `hello` with
  `{ protocol: 1, features: PROTOCOL_FEATURES }`. `PipeClient.hello()` maps an old daemon's
  `unknown op` to `{ protocol: 0, features: [] }` so callers can fail closed.
- Exports `PROTOCOL_VERSION` (= 1) and `PROTOCOL_FEATURES`: `sendText.bracketed`, `send.keyName`,
  `capture.joinWrapped`, `capture.ansiLines`, `log.raw`, `log.rendered`, `create.logFile`,
  `subscribe.release`.

### Provisional surfaces (do not rely on them yet)
- **S2**: the `sendText.bracketed` feature is advertised on every platform. On Windows it has not
  been measured through conhost yet (W1, `terminal-backend/docs/w1-winbox-probe.md`). If W1 shows
  that conhost eats the paste markers, win32 will stop advertising it or narrow what it means
  (protocol 2).
- **S1**: if W1 shows that conhost swallows `ESC[?2004h` on the output side, an "always wrap" mode
  may be added (for example `sendText{bracketed:'always'}` with a feature `sendText.bracketedAlways`).
- W1 changes ship in **0.4.0-beta.1**. There is no stable 0.4.0 before W1 lands.
