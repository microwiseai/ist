# Changelog

## 0.3.1

### Changed
- `@ist/conpty-supervisor` ^0.5.0 → ^0.6.0 so consumers on terminal-backend 0.6 get one supervisor
  copy (`attach()` uses its `PipeClient` at runtime). No code change.

## 0.3.0

### Added
- `title` option (bridge and `attach()`): the tab title the live relay forces onto every child
  OSC 0/1/2 title escape. The caller formats it (e.g. a CLI badge + session name) and this package
  relays it verbatim; C0/C1 control characters are stripped so it cannot break the OSC. Omitted or
  empty → the session name without `ist--`, as before. Fixes the CLI badge (`✽`, `⬢` …) vanishing
  from the VS Code tab on Windows once the child sets its own title.

## 0.2.2

### Fixed
- A6: after Esc in claude, the start of a line could go missing or mix with old text in the
  attach/fg window (Surface, 3 in 8 new sessions). ConPTY sends a bare LF and assumes the column is
  kept, as in VT; the outer conhost (libuv never sets `DISABLE_NEWLINE_AUTO_RETURN`) treats LF as
  CR+LF and writes from column 0. The live relay now rewrites an LF that has no CR before it to
  `ESC D` (IND, column kept), including a CR+LF split across chunks. Option `bareLfAsIndex`
  (bridge and `attach()`), default true on win32. Native `SetConsoleMode` is not reachable from
  Node, so this is the no-FFI route.
- The initial paint and the repaint after a reconnect write captured rows with explicit CR+LF.

## 0.2.1

### Fixed
- `attach()` on a session that does not exist now rejects with code `SessionNotFoundError`, as the
  0.2.0 notes said. Before, it logged the error and resolved `'error'` (seen on the Surface).

## 0.2.0

Windows capability-matrix fixes (win-dev 11/04).

- E2: when the session ends (exit push, or an op finds it gone), the attach restores the console,
  moves to a fresh line at the bottom and prints `[session exited]`. A session that had already
  ended when attaching makes `attach()` reject with code `SessionExited` (exported as
  `SESSION_EXITED`), so CLIs exit non-zero, as for a missing session. `has()` false still rejects
  with code `SessionNotFoundError`.
- E2: a resize that fails because the session is gone ends the attach. Any other resize failure is
  logged once, and resizing is then turned off for that attach (no "resize failed" per drag event).
- P3: with its own client, `attach()` reconnects after the router restarts (30 s, every 300 ms;
  `reconnectTimeoutMs`). It repaints, subscribes again and delivers keys typed during the gap. If
  the session is gone after the restart, the attach ends with `session-exit`.
- A4: detach prints `[detached from <name>]` on a fresh bottom line.
- `AttachClient` gains optional `onClose` / `close`. Bridge options `reconnect`,
  `reconnectTimeoutMs`, `reconnectIntervalMs`.
- Depends on `@ist/conpty-supervisor` ^0.5.0. Dev: `node-pty` 1.1.0, so the real-pty integration
  test runs (before, it came from a symlinked `node_modules`).
