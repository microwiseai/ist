# @ist/terminal-backend

DIP abstraction over terminal-session multiplexers. One interface, two OS-specific
implementations, selected by a **pure OS switch** with **no fallback**:

```ts
import { pickBackend } from '@ist/terminal-backend'

const backend = pickBackend()   // win32 → ConPtyBackend, else → TmuxBackend
await backend.hasSession({ session: 'foo' })
```

- **`TmuxBackend`** (Linux) — shells out to `tmux`, **byte-identical** to the legacy
  per-package `tmux.ts` wrappers. Configurable to reproduce each convention
  (session-guard/sbot default, messenger, ist-detector). See `TmuxBackendOptions`.
- **`ConPtyBackend`** (Windows) — **M0 stub**. Signatures complete; `supportsFeature`
  declares the static capability map; operational methods throw `NotImplementedError`
  until the M2 ConPTY supervisor daemon lands. Genuinely unsupported surfaces
  (`attach-external`, `set-option`, `paste-buffer`, `panes`) throw
  `TerminalFeatureUnsupportedError` — transparent gaps, never silent no-ops.

`supportsFeature(f)` is a **static declaration** of what a backend does — it is NOT a
request to fall back to another backend.

### No silent degradation (R-CAP, ≥0.4.0-beta.7)

```ts
import { pickBackend, requireFeatures } from '@ist/terminal-backend'
const backend = pickBackend()
requireFeatures(backend, ['paste-bracketed', 'output-log']) // at startup, before the first send
```

- `supportsFeature` is an **allowlist** (beta.6): a name the backend does not know is `false`.
- `requireFeatures(backend, features)` throws `TerminalFeatureUnsupportedError` whose
  `missing` lists every unsupported feature. Works on any backend (falls back to
  `supportsFeature` when the backend has no `requireFeatures` method).
- **Unknown option keys throw** `TerminalInvalidOptionError` (`where`, `unknownKeys`) — in
  constructors, `pickBackend` (both `tmux` and `conpty` bags, even the one not constructed) and
  every per-call option object — before anything runs and regardless of `throwOnError`. Keys
  whose value is `undefined` are ignored. An older backend can therefore never quietly drop a
  newer flag such as `{ bracketed: true }`; consumers get the guarantee once their minimum
  version is `^0.4.0-beta.7`.

## Interface v1 (`/v1`, ≥0.5.0-beta.0)

The root entry above is the frozen 0.4 surface. v1 (design: win-dev `campaigns/tmux-dip/interface-v1.md`)
is a separate subpath; 1.0.0 will make it the root.

```ts
import { createTerminalBackend } from '@ist/terminal-backend/v1'
// win32 → ConPTY (connects, runs the daemon `hello` first), else tmux. Missing → CapabilityUnsupportedError.
const b = await createTerminalBackend({ require: ['input.bracketedPaste', 'transcript.raw'] })
await b.createSession('w1', { argv: ['claude'], env: { A: '1' } })
await b.pasteText('w1', 'multi\nline', { submit: true })
await b.pressKeys('w1', ['Escape'])
const { text } = await b.capture('w1')        // throws by default; { onError: 'empty' } opts in
```

| Entry | Contents |
|---|---|
| `@ist/terminal-backend/v1` | neutral surface: `createTerminalBackend`, `assertBackend`, types, typed errors |
| `@ist/terminal-backend/tmux` | 0.4 `TmuxBackend` (unchanged) + v1 `TmuxCore`, `createTmuxExtensions(backend, { require })` |
| `@ist/terminal-backend/conpty` | 0.4 `ConPtyBackend` (unchanged) + v1 `ConPtyCore`, `resolveWin32Argv` |
| `@ist/terminal-backend/testing` | **tests only**: executor seam (`defaultExecutor`, `CommandExecutor`, …) + shell-word helpers |

- Logical names only (`^[A-Za-z0-9_-]{1,64}$`); the backend owns the `ist--` namespace.
- ConPTY capabilities come from the connected daemon's `hello` (supervisor ≥0.4.0). A daemon without
  `hello` is protocol 0: bracketed paste, key names, joinWrapped, logs, create-time transcript and
  raw watch are all **absent** and refused before anything is sent.
- Trailing `;` is preserved on every v1 free-form path (typeText, pressKeys, createSession argv/env/cwd,
  extension values); names cannot contain `;`. 0.4 is not changed.

## Status

**M0 only** (per `PLAN-windows-native-conpty.md`): interface + TmuxBackend + ConPtyBackend
stub + `pickBackend`. **No production consumer depends on this yet** — introducing the
package is a runtime no-op. Consumer migration (session-guard, sbot, messenger,
loggable-session, …) happens in M1/M3.

## Golden argv — exceptions to "byte-identical to legacy"

Since 0.4.0 every tmux call is an argv (no shell). For every pre-existing method the argv
equals what the legacy shell string produced (locked against a real-bash oracle). The calls
below deliberately differ from the legacy wrapper they replace — each is a strict superset
or a safer target form, and each is locked by its own golden test:

| API | legacy wrapper (consumer) | backend argv | why |
|---|---|---|---|
| `listPanes()` / `listPanes(t)` | `list-panes -a -F '#{pane_pid} #S'` (tda/cli caller.ts, messengerEdges.ts) | `list-panes -a -F '#{pane_id}\t#{pane_pid}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_active}'`; with `t`: `list-panes -s -t <session> -F …` | PaneInfo needs all fields; TAB separator survives names with spaces |
| `getSessionInfo(t)` | `display-message -p -t =NAME: '#{session_created}\t#{pane_current_command}'` (send-retry paneInfo) | same shape, format `#{session_name}\t#{session_created}\t#{pane_pid}\t#{pane_current_command}` | adds name + pid |
| `startOutputLog` / `stopOutputLog` | `pipe-pane -t S 'cat >> RAW'` / `pipe-pane -t S ''` (PipePaneProcessor) | identical with a bare-target convention; otherwise the convention's pane target; non-plain paths single-quoted | path safety |
| sbot `strategies/session.ts` send-keys | `send-keys -t ist--A …` (no `=` anchor) | convention target `=ist--A:` | exact-match (no prefix-match onto a sibling) |
| any call | `2>/dev/null` (hasSessionRedirect) | — | a redirect was never a tmux argument |

`getSessionOfPane(paneId)` keeps the legacy `display-message -p -t <pane> '#S'` exactly.

## Scripts

```bash
npm run build   # tsc → dist/
npm test        # vitest (byte-identity golden + contract tests)
```

## Packaging (infra rules)

- **npm name**: `@ist/terminal-backend` (keep).
- **git repo name (gitdot)**: `ist.packages.terminal-backend` — matches neighbors
  (`ist.packages.core`, `ist.packages.patterns`, `ist.packages.terminal-display`).
- **Remote repo not created yet** (owner review pending). When approved:
  ```bash
  glpkg repo create microwiseai/ist.packages.terminal-backend
  ```
- Publish via `glpkg publish` — do **not** add `publishConfig`/`registry`/`.npmrc` to
  package.json (glpkg handles auth/registry). Install `@ist/*` deps with `glpkg install`
  (current deps: `@ist/conpty-supervisor` and `@ist/conpty-attach`; node-pty is vendored inside
  the supervisor for win32 (D14) and is only a devDependency here, for the Linux real-pty tests).
- `.npmignore` ships `dist/` only; `src/`, `architecture/`, tsconfig, vitest config, and
  coverage are excluded from the published tarball.
