# @ist/vscode-config

Detect the VS Code (or fork) hosting the current terminal and idempotently,
JSONC-safely inject its settings — without clobbering the user's existing
(commented, hand-formatted) `settings.json`.

Consumer: `@ist/sesh` (`isesh start`) — decision D17 (win-dev architecture):
inside a VS Code terminal, insert `terminal.integrated.tabs.title = ${sequence}`
if absent so session tabs show the session name instead of `node`.

## Why

Some flows need to guarantee a VSCode user setting exists — e.g. making the
integrated-terminal tab follow an emitted OSC title (`terminal.integrated.tabs.title`
= `${sequence}`) instead of showing the process name (`node`). Doing that safely
means: parse JSONC (comments + trailing commas), only write when the value actually
differs, resolve the right path per OS/variant, and never leave a partial write on
a malformed file.

## Install

```bash
glpkg install @ist/vscode-config
```

## API

```ts
import {
  ensureVSCodeUserSetting,
  ensureVSCodeUserSettings,
  ensureTerminalTabsTitleSequence,
  resolveUserSettingsPath,
} from '@ist/vscode-config'

// Single key (idempotent)
const r = await ensureVSCodeUserSetting('editor.fontSize', 14)
// -> { changed: boolean, path: string, before: unknown, after: unknown, ok: boolean, error?: string }

// Multiple keys at once
const m = await ensureVSCodeUserSettings({
  'editor.fontSize': 14,
  'terminal.integrated.tabs.title': '${sequence}',
})
// -> { changed, path, before: {..}, after: {..}, ok, error? }

// Our concrete use case (convenience preset)
await ensureTerminalTabsTitleSequence()
// injects terminal.integrated.tabs.title = ${sequence}

// Just resolve the path
resolveUserSettingsPath({ variant: 'code-insiders' })

// Where does the VS Code hosting THIS terminal read settings from?
detectVSCodeTargets()
// -> { inVSCode, host: 'desktop'|'wsl'|'remote-ssh'|'container'|'codespaces'|'serve-web'|'server',
//      variant, targets: [{ kind, scope: 'User'|'Machine', path, requiresRestart }], notes, signals }

// Insert only when absent; never overwrite a user value
await ensureVSCodeUserSettingIfAbsent(key, value, { settingsPath })
// -> { status: 'inserted'|'unchanged'|'kept-user-value'|'error', path, before, after, ok }

// Same, plus serve-web data-dir discovery from env / process ancestry
// (Linux /proc, mac ps, Windows one PowerShell Win32_Process query; bounded 1.5 s)
await detectVSCodeTargetsAsync()

// D17 policy in one call (never throws): detect (async) + insert-if-absent ${sequence}
await ensureTerminalTabTitleForCurrentVSCode()
```

### Detection table

Only `TERM_PROGRAM=vscode` counts (inside tmux etc. VS Code vars may be stale → no-op).

| Host | Signal | Target |
|---|---|---|
| Desktop mac/win/linux | default | `<config>/<Variant>/User/settings.json` |
| Portable | `VSCODE_PORTABLE` | `<portable>/user-data/User/settings.json` |
| Flatpak | `FLATPAK_ID` | `~/.var/app/<id>/config/<Variant>/User/settings.json` |
| Any server (explicit) | `VSCODE_AGENT_FOLDER` | `<dir>/data/Machine/settings.json` |
| Remote-SSH / WSL / container | askpass path under `~/.vscode-server[-insiders]`, `.cursor-server`, … | `<root>/data/Machine/settings.json` |
| WSL (no askpass) | `WSL_DISTRO_NAME` | `~/.vscode-server/data/Machine` (never Linux `~/.config`) |
| Dev Container / Codespaces | `REMOTE_CONTAINERS` / `CODESPACES` | `~/.vscode-server` / `~/.vscode-remote` Machine |
| Remote-SSH (no askpass) | `VSCODE_IPC_HOOK_CLI` + `SSH_CONNECTION` | default server folder Machine |
| serve-web | askpass under `serve-web` | `<dir>/data/Machine` (`requiresRestart: true`). `<dir>` from `VSCODE_AGENT_FOLDER`, else a `<dir>/data/{User,Machine,logs}` path leaked into env, else the process ancestry (`--server-data-dir`, or the ptyHost's `--logsPath <dir>/data/logs/<ts>`) — async API only. Not found → **no target** + note |

Variants: `code`, `code-insiders`, `vscodium`, `vscodium-insiders`, `cursor`, `windsurf`
(from install/server paths, `TERM_PROGRAM_VERSION` `-insider`, `CURSOR_TRACE_ID`).

### Options (`InjectOptions` / `ResolveOptions`)

| Option | Default | Meaning |
|---|---|---|
| `variant` | `'code'` | `code` \| `code-insiders` \| `vscodium` \| `vscodium-insiders` \| `cursor` \| `windsurf` |
| `settingsPath` | (resolved) | Explicit path; bypasses OS resolution (tests / non-standard installs) |
| `create` | `true` | Create file + parent dirs if missing (else fail with `ok:false`) |
| `formatting` | 2-space | jsonc-parser `FormattingOptions` for inserted keys |
| `platform`/`home`/`env` | process values | Overrides (mainly for tests) |

## Guarantees

- **Idempotent** — key already equal ⇒ **no write** (file mtime untouched).
- **JSONC-safe** — comments and trailing commas in the existing file are preserved
  (edit-in-place via `jsonc-parser`); dotted keys stay **flat** (VSCode semantics),
  not nested.
- **OS-aware paths** — Linux `~/.config/<Variant>/User/`, macOS
  `~/Library/Application Support/<Variant>/User/`, Windows `%APPDATA%\<Variant>\User\`.
- **Safe on missing file/dir** — creates them (atomic temp-write + rename).
- **Fails clean** — malformed JSON ⇒ `ok:false`, **no partial write**, original intact.

## ⚠️ serve-web caveat

VSCode `code serve-web` loads user config **at server start**. Injecting into a
serve-web data dir while it is running does **not** apply live until the server
restarts. For desktop VSCode, settings are hot-reloaded. This library performs the
injection; **when** it takes effect is a property of the VSCode variant, not of
this library. (Evidence: `terminal-labels-poc/architecture/labeling-findings.md`.)

## Status

Stable (promoted from `experimental/vscode-config`, 2026-11-04, D17). Published to the
microwiseai registry; consumed by `@ist/sesh`.

## License

Microartic EULA — see LICENSE.
