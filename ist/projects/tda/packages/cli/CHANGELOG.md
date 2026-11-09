# Changelog

## 0.1.11

`itda start`, istate-based ownership for `tree` / `stop`, and the e2e suites below.
(Pre-release builds: 0.1.10-dev.*, 0.1.11-dev.*.)

### Added
- `itda start <name>` — create **and launch** a session in one step (`isesh start -d` under the hood,
  plus `istate set manager` for workers). Every launched session gets `ITDA_SESSION=<name>`.
  - `--worker-of <mgr> [-w <repo>]` → tda-worker (`-w` omitted = manager's workspace).
  - `--manager -w <path>` → tda-manager (explicit).
  - No `--worker-of` / `--manager`: the caller decides —
    (A) from a tda-manager session → worker of that manager (`-w` = its repo, else manager workspace);
    (B) from outside sesh sessions (owner terminal) with `-w` → tda-manager;
    (C) from any other sesh session, or when the caller cannot be determined → error (fail-closed).
  - Caller lookup: `ITDA_SESSION` → tmux `#S` / ancestor pid ↔ pane_pid, matched against each sesh
    session's recorded `tmux_session` (no `ist--` name parsing).
  - Stopped existing session → restarted (env re-injected); running → error.
- dependency `@ist/istate` (read istate `manager`).

### e2e
- `npm run test:e2e` (`test/e2e/*.e2e.test.ts`, not part of `npm test`): real isesh / istate / tmux in
  an isolated HOME (`/tmp/ie2e.XXXXXX/home`) and tmux server (`TMUX_TMPDIR`, `TMUX`/`TMUX_PANE` unset),
  with a fake `claude` first in PATH (marker + `sleep`; a real CLI fails the test). Covers manager /
  worker creation (ITDA_SESSION, #S, ancestry paths), owner terminal vs non-manager caller,
  `--manager`, create alias, restart rules, tree, stop --dry-run / cascade, legacy manager.
  Guarded (refuses to run unless isolated); cleanup deletes only this run's sessions and its own root.
  `ITDA_BIN=<itda>` targets an installed build instead of `dist/`.
- `npm run test:e2e:docker -- <tda-kit version> <expected @ist/tda version>` (`test/e2e/docker/`,
  both args required): builds a token-free image (checked against `docker history` / image config),
  then in a `--rm --init --name …-run` container installs the published kit the user way
  (`npm i -g @glpkg/cli` → `glpkg install -g @microwiseai/skit` → `skit install @ist/tda-kit@<v>`),
  asserts `itda --version`, drops the credentials, scans `/root` and `/proc/{1,self}/environ` for
  the token, and runs the same e2e with `ITDA_BIN`. The token goes in on stdin only (never env /
  argv; matching uses `grep -F -f <(printf …)`); the running container's `Config.Env` and the run
  log are checked for it. Cleanup trap (EXIT/INT/TERM) removes the container, image and staging dir.
- e2e QA round: scenarios that separate istate ownership from the name prefix (a worker with an
  unrelated name owned by M is in M's tree and stopped by `stop M`; `<M>-x` recorded under M2 is in
  M2's tree and survives `stop M`). Guard also strips `npm_*`, re-points `XDG_*_HOME` under the temp
  HOME and removes `CLAUDE_CONFIG_DIR`. Fake-CLI wait 30 s. A detached watchdog cleans up when the
  test process dies by any signal (JS signal handlers cannot run during the synchronous steps);
  stale `/tmp/ie2e.*` roots of dead runs (owner pid gone) are swept at start. Post-run real-side
  check covers `~/.ist/{logs,sessions,state/sessions}`.
- e2e QA re-check: loggable-core PipePaneProcessor hardcodes `/tmp/ist-pipe-raw-<tmux session>`
  (not HOME/TMPDIR based). The run prefix (validated `^e2e[0-9a-z]{5}$`) is stored in the root;
  cleanup, the watchdog and the stale sweep delete exactly `/tmp/ist-pipe-raw-ist--<prefix>-*`.
  Watchdog / sweep treat a zombie owner as dead (a killed but unreaped owner kept the watchdog
  waiting). `npm run test:e2e:interrupt` kills a live run with SIGINT and with SIGKILL and asserts
  root, processes, watchdog, raw-pipe files (0) and real side are clean. Docker: the token scan
  covers the whole filesystem (`find / -xdev`, without /proc and /sys) with a positive control
  (must find the credential files before they are deleted).
- Docker: install-time environ exposure is measured and printed per install step (sampler over
  every `/proc/*/environ` in the container, reporting process + env var name, never the value),
  and run.sh reports what the host user can read of the container processes' environ.
  Known limitation (glpkg-side): `glpkg install -g` passes the token to its child `npm` as env
  `GITLAB_TOKEN` during the install. In this harness only the bootstrap `glpkg install -g
  @microwiseai/skit` takes that path (measured 17/45 samples); `skit install @ist/tda-kit` uses
  skit's own installer (token in a 0700 temp .npmrc, not env; measured 0/119). Host user view:
  0 readable container environs (rootful docker), 0 token hits.

### QA round 3 (before release)
- Caller lookup: tmux `#S` is read for `$TMUX_PANE` (`tmux display-message -p -t "$TMUX_PANE" '#S'`);
  without `$TMUX_PANE` it is skipped and ancestry is used. An untargeted `#S` can report another
  client's session, which could silently record a worker under the wrong manager.
- `itda stop`: a worker whose istate cannot be read is skipped with a warning instead of being
  stopped by name prefix (`tree` still warns and falls back to the prefix).
- `--cli` help: on restart it permanently changes the session's stored CLI.

### Next patch (after 0.1.10-dev.1792990401636)
- Restart of a session with no stored profile fills it in (`-p`, only when the field is empty).
- Restart refused because the recorded manager was deleted: the error now prints
  `istate set manager <new> --session <w>` to reassign.
- `-w` vs stored workspace is compared after `path.resolve()` (trailing slash, `..`).
- Restarting an existing manager without `--manager`: errors now hint `--manager`.
- istate `manager` is read without swallowing errors: unreadable (non-ENOENT read, bad JSON,
  non-string) → worker restart is refused (fail-closed); `tree`/`stop` warn on stderr and fall
  back to the name prefix.
- Caller lookup: when `ITDA_SESSION` and the tmux lookup both resolve and disagree → unknown (error).
- `itda start --cli <type>` passed through to `isesh start --cli` (new and restarted sessions).
- `npm run lint` (tsc `--noEmit --noUnusedLocals --noUnusedParameters`); removed an unused helper
  in `status/judge.ts`.

### Fixed (QA, before release)
- Restarting an existing session keeps its stored workspace and manager: isesh gets the name
  only (no `-p`/`-w`, which isesh would merge into the config). An explicit `-w` that differs
  from the stored workspace is an error; restarting from a manager other than the recorded istate
  `manager` is an error; the same manager is not re-recorded. `--manager` restart needs no `-w`.
- An active record that exists but cannot be read/parsed makes the caller `unknown` (error),
  not "outside"; only a missing record (ENOENT) counts as no record.
- istate failure message includes the cause (spawn error message or exit code).
- `runStart` / `runCreate` moved to `start.ts` with injected I/O (unit-tested); `cli.ts` only wires and prints.

### Changed (behavior)
- **`itda tree` / `itda stop` match workers by istate `manager` first**, name prefix only as fallback
  (longest matching manager name wins). `itda stop <prefix>` no longer also stops workers that merely
  share the name prefix but record another manager (or belong to a longer-named manager).
- **Inside a tda-manager session, `itda start <name> -w <repo>` creates a worker**, not a manager.
  Creating a manager from inside a manager requires `--manager`.
- `itda create` is a deprecated alias (prints a warning); it keeps its old flags and meaning
  (`-w` = manager, `--worker-of` = worker) but now also launches the session.
