# Changelog — @ist/sesh (isesh CLI)

## 0.12.0

### Features

- **VS Code tab title (D17, all OSes).** Inside a VS Code integrated terminal
  (`TERM_PROGRAM=vscode`), `isesh start` inserts `terminal.integrated.tabs.title = "${sequence}"`
  into the settings file that controls that terminal (desktop User settings; Remote-SSH / WSL /
  Dev Containers / Codespaces / serve-web → server `data/Machine/settings.json`) **only if the
  key is absent**, and prints one line. Session tabs then show the session name (emitted via
  OSC 0) instead of `node`. A value you set yourself is never overwritten (one notice line);
  an existing `${sequence}` is silent. Best-effort: errors/timeouts (2 s) only warn, `start`
  never fails because of it. Opt out: `ISESH_NO_VSCODE_CONFIG=1`. Inside tmux nothing happens.
- New dependency `@ist/vscode-config` `^0.1.0` (detection + JSONC-safe insert-if-absent).

## 0.11.0

### Features

- **`isesh supervisor shutdown [--scope control|all] [--yes] [--timeout <ms>]`** (F8) — shut
  down the ConPTY supervisor (Windows control plane) through
  `@ist/terminal-backend/conpty` `ConPtyCore.shutdownSupervisor`. `control` (default) restarts
  the router and keeps sessions; `all` kills every session of the shared supervisor and stops
  router + watchdog, and needs `--yes` (or a `y` on an interactive terminal). Never starts a
  supervisor: none running → "Supervisor is not running", exit 0. See README.

### Changes

- `isesh rename --help` lists "Terminal session (ist--{name}; tmux or ConPTY)" (was
  "Tmux session"); `isesh rename` output says `terminal-session` (was `tmux`). Wording only.
- Dependencies: `@ist/loggable-core` `^0.9.0` (stable; was exactly `0.9.0-beta.8`),
  `@ist/terminal-backend` `^0.5.2` (new direct dependency), sesh-core/session/prompt stable
  ranges, adapters on their current stable lines. `@ist/terminal-display` stays exactly
  `0.7.0-beta.4` (the same pin loggable-core 0.9.0 uses).

### BREAKING CHANGES

- **`isesh start -e/--env <name>` is removed.** The option only set
  `SKIT_ENV` in the isesh process and was effectively unused. `isesh start`
  no longer accepts it (commander's `unknown option '-e'` error). To inject
  an environment variable into a session, use the generic
  `--env-var KEY=VAL` (repeatable).
- **State decoupling — isesh no longer knows state.**
  - The `isesh state` command group is removed with no stub: `state` is not a
    registered command, so `isesh state ...` takes the unknown-command route
    (`Error: Unknown passthrough command: state`, exit 1). Use the standalone
    `istate` CLI. `isesh --help` no longer lists `state`.
    (This also covers the earlier removal of `isesh state chain`.)
  - `isesh start --state k=v` is removed (`unknown option '--state'`). Set a
    worker's state after start with `istate set <key> <value> --session <worker>`.
  - The default CLI is `claude` (`--cli` > session `cli` field > `claude`); the
    global `default_cli` state key is no longer read.
  - `isesh delete` / `isesh rename` no longer delete or move session state
    files, and `isesh prune` ignores state (no `durable-state` protection, state
    is not archived, state mtimes are not activity).
  - The `state` namespace export is removed from the library
    (`import { state } from '@ist/sesh'`).
  - `@ist/sesh-state` is no longer a dependency of `@ist/sesh`,
    `@ist/sesh-core`, `@ist/sesh-session` or `@ist/sesh-prompt`.

### Chores

- A kit-specific name was removed from a help example.

### Tests

- `src/state-removed.test.ts` (replaces `state-chain-retired.test.ts`) runs the
  real `cli.ts` wiring: `isesh state ...` is not a registered command (unknown-
  command route), `start --state` is an unknown option, and neither shows in
  `--help`. The rebuilt-copy `state commands` routing block in `cli.test.ts` and
  the `@ist/sesh-state` mocks are removed.
