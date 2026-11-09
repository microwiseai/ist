# @ist/terminal-backend — Architecture / Design

> Versioned design doc (infra rule: every package carries an `architecture/` folder).
> Scope of this document: the M0 slice — DIP interface, backend selection, and the
> forward plan for the Windows ConPTY backend. Full program plan lives in the project-root
> `PLAN-windows-native-conpty.md`.

## Purpose

Abstract terminal-session multiplexing behind one interface (`ITerminalBackend`) so that:
- **Linux** uses `TmuxBackend` — shells out to `tmux`, **byte-identical** to the legacy
  per-package `tmux.ts` wrappers it will replace.
- **Windows** uses `ConPtyBackend` — a ConPTY supervisor daemon that owns every session's
  pty from birth (Windows can only inject/capture on a pty it owns).

## Backend selection — pure OS switch, no fallback

```ts
export function pickBackend(): ITerminalBackend {
  return process.platform === 'win32' ? new ConPtyBackend() : new TmuxBackend()
}
```

- **No cross-backend fallback, no runtime capability-negotiation chain.** Each OS runs its
  own backend, self-contained.
- `supportsFeature(f)` is a **static declaration** of "does THIS backend do `f`" — it is NOT
  a request to fall back to another backend. Unsupported surfaces throw
  `TerminalFeatureUnsupportedError` (transparent gap), never a silent no-op.
- Consumers on Linux keep byte-identical `tmux` behavior; the Windows path is inert on Linux
  (`ConPtyBackend` is never constructed, and node-pty is loaded lazily only inside its
  methods in M2).

## Interface surface (M0)

`ITerminalBackend`: `isAvailable`, `supportsFeature`, `hasSession`, `listSessions`,
`capture`, `watch`, `sendKeys`, `sendText`, `createSession`, `killSession`,
`setEnvironment`, optional `setOption` / `attachInteractive`.

Types: `SessionTarget`, `CaptureOptions/Result`, `SessionInfo`, `CreateSessionOptions`,
`SendKeysOptions`. Errors: `TerminalFeatureUnsupportedError`, `NotImplementedError`.

### Input options (additive, task 3 — see `docs/tmux-surface-gap-analysis.md` §2.1–2.3)

| option | TmuxBackend | ConPtyBackend |
|---|---|---|
| `sendText(t, text, {bracketed})` | `paste-buffer -p -b "B" -d -t T` (messenger/basic byte-identical) | supervisor `sendText{bracketed}` → wraps iff app DECSET 2004 (needs supervisor ≥ 0.3.0; an older daemon silently ignores the field) |
| `sendKeys(t, text, {literal})` | ARGV `send-keys -t T -l -- text` via `CommandExecutor.runArgv` (no shell; throws if executor lacks it); `enter` → 2nd argv `Enter` | raw write (asKeyName forced off) |
| `sendKeys(t, key, {asKeyName})` | unchanged | supervisor full tmux key table; unknown name → throws |

Defaults (options omitted) emit byte-identical commands / wire messages. Features: `paste-bracketed`, `send-literal`.

### Observation surfaces (additive, 0.4.0-beta.1 — gap analysis §2.4–2.6)

| API | TmuxBackend | ConPtyBackend (supervisor ≥ 0.3.0-beta.1) |
|---|---|---|
| `getSessionInfo(t)` → `{name, createdAt, pid, currentCommand}` / null | one `display-message -p -t T '#{session_name}\t#{session_created}\t#{pane_pid}\t#{pane_current_command}'` | supervisor meta; `currentCommand` = **null** (no fg process group on Windows) |
| `capture(t, {joinWrapped})` | `-J` | plain `content` joined (xterm `isWrapped`); `ansi` keeps rows. Also fixed: `{ansi, lines}` now limits the ansi serialization |
| `startOutputLog(t, file, {format})` / `stopOutputLog` | `raw` only: `pipe-pane -t T 'cat >> <file>'` / `pipe-pane -t T ''` (PipePaneProcessor byte shape; non-plain paths single-quoted); `rendered` → Unsupported | wire `logStart/logStop`: `raw` (pty bytes) + `rendered` (transcript + `.raw`) |
| `watch(t, cb, {mode})` | `screen` (poll) ; `raw` → Unsupported (`watch-raw`=false) | `screen` (poll) + `raw` (onData). `stop()` now releases the daemon/router subscription (unsubscribe{subId}), race-safe |

`mode` omitted keeps the legacy per-backend default (tmux=screen, conpty=raw) — pass it explicitly.

### Error semantics + timeouts (opt-in, 0.4.0-beta.4)

Typed errors: `TerminalCommandError` (argv, stderr, code) ⊃ `TerminalSessionNotFoundError`
(tmux `can't find session|window|pane` / supervisor SessionNotFoundError), `TerminalTimeoutError`.

| option | default (unchanged) | opt-in |
|---|---|---|
| `capture(t, {throwOnError})` | tmux: `''` on any failure · conpty: raw reject | typed reject (not-found / timeout / command) |
| `listSessions({throwOnError})` | tmux: `[]` on any failure · conpty: raw reject | tmux: only "no server running" / stale socket → `[]`, else typed (ENOENT etc.) |
| `TmuxBackendOptions.timeoutMs`, per-call `{timeoutMs}` (capture, listSessions) | no timeout | execFile `timeout` + SIGKILL, guard deadline +250ms → `TerminalTimeoutError`, then the method's own policy (capture `''`, hasSession `false`, list `[]` unless throwOnError). ConPTY: per-call race (request abandoned) |

Keeping the swallow defaults was deliberate: existing callers (sbot, patterns, detector) rely on
`''`/`[]`; strict callers opt in per call — send-retry, smon inboxGuard, and loggable-tail
(captureScreen now uses `throwOnError` + `timeoutMs`, per sesh-mgr). Golden argv unchanged.
(Interface v1 draft flips these defaults: throw + default timeout, swallowing opt-in — see
`experimental/win-dev/architecture/campaigns/tmux-dip/interface-v1.md`.)

`listPanes(t?, opts)` / `getSessionOfPane(paneId, opts)` (0.4.0-beta.5, tda/cli + smon-approval):
tmux `list-panes -a|-s -t <s> -F <TAB fmt>` → `PaneInfo{paneId,panePid,sessionName,windowIndex,
paneIndex,active}`; `display-message -p -t <pane> '#S'` (empty → null). Errors: default `[]`/`null`;
throwOnError: no server → `[]`/`null`, missing session → TerminalSessionNotFoundError, else typed;
timeoutMs honoured. ConPTY: one pane per session, synthetic paneId `conpty:<name>`, panePid = pty
pid; daemon unreachable = "no server". Argv exceptions are listed in README.

`setGlobalOption(option, value)` / `getGlobalOption(option)` (0.4.0-beta.3): `set-option -g` /
`show-option -g -v`, value one verbatim argv element; ConPTY Unsupported (`global-option`).
Features: `session-info`, `capture-join`, `output-log`, `watch-raw`.

## TmuxBackend — argv execution, byte-identical arguments (0.4.0)

Every tmux call goes through `CommandExecutor.runArgv('tmux', args)` (execFile) — **no shell
string, no shell fallback** (an executor without `runArgv` throws). Up to 0.3.x the backend ran
`exec(<string>)`, so `$()`/backticks were evaluated even inside its own `"…"` quoting.

Arguments stay byte-identical to the legacy strings because each legacy token is converted the
way the shell converted it (`src/tmux/shellWords.ts`):
- token legacy wrapped in `"…"` → `dqUnescape` (POSIX double-quote unescaping; pre-escaping
  callers such as terminal-display keep identical bytes); expansions stay **literal**;
- token legacy left unquoted (`quoteTarget/quoteCommand/quoteOptionValue:false`,
  `sendKeysQuote:'none'`, bare key names) → `shellWords` (caller shell syntax: quote removal +
  word split; `; & | < > ( )`, unquoted `` ` ``/`$(…)`, `#` comments **throw**);
- `2>/dev/null` (hasSessionRedirect) → no argument (stderr is captured);
- `-e K=V` (create-time env) → one verbatim argument.

Tests lock it: every legacy string assertion is now `toEqual(legacyArgv(<legacy string>))`, where
`legacyArgv` asks a **real bash** for the argv (independent oracle, `legacyArgv.testutil.ts`).
Breaking for injected test executors: `run` → `runArgv` (`run` is optional/ignored).

`TmuxBackendOptions` reproduces each legacy convention:

| convention        | prefix  | exactMatch | quoteTarget | hasSessionRedirect | example target       |
|-------------------|---------|------------|-------------|--------------------|----------------------|
| session-guard/sbot (DEFAULT) | `ist--` | true | true | true | `"=ist--foo:0.0"` |
| messenger/basic   | `''`    | true       | false       | false              | `=foo:`              |
| ist-detector      | `''`    | false      | false       | false              | `foo:0`              |

## ConPtyBackend — M0 status

Stub: signatures complete; `supportsFeature` declares the static capability map
(`attach-external` / `set-option` / `paste-buffer` / `panes` = false); operational methods
throw `NotImplementedError` until the **M2 supervisor daemon** (node-pty on Windows-native
`node.exe`, named-pipe IPC, in-memory screen buffer, onData tee, process-tree kill).

## Packaging / naming (gitdot)

- **npm name**: `@ist/terminal-backend` (correct — keep).
- **git repo name (gitdot)**: `ist.packages.terminal-backend` — matches neighbors
  (`ist.packages.core`, `ist.packages.patterns`, `ist.packages.terminal-display`).
- **Remote not created yet** (owner review pending). When approved:
  ```bash
  glpkg repo create microwiseai/ist.packages.terminal-backend
  ```
- Publishing is handled by `glpkg publish` — do **not** add `publishConfig`/`registry`/
  `.npmrc` to package.json. `@ist/*` dependencies are installed with `glpkg install`
  (current deps: `@ist/conpty-supervisor` and `@ist/conpty-attach`, both regular dependencies;
  node-pty is vendored inside the supervisor for win32 (D14) and is only a devDependency here).

## Migration (downstream)

M0 introduces this package with **zero consumer changes**. Consumers migrate later via the
strangler sequence (M1: session-guard, sbot; M3: messenger, loggable-session, …) — see
`PLAN-windows-native-conpty.md` §5.
