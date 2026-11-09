# @ist/vscode-config — Design

## Purpose

A standalone, import-anywhere library that idempotently injects VSCode **user**
settings. Born from the "terminal tab shows `node` instead of session name" fix:
the concrete need is to set `terminal.integrated.tabs.title = ${sequence}` once,
safely, during some setup/onboarding/doctor flow — but the library is intentionally
generic (any key/value).

Owner decision (2026-07-28) held wiring back. **Superseded 2026-11-04 by D17**
(`experimental/win-dev/architecture/decisions.md`): `isesh start` (`@ist/sesh`)
calls `ensureTerminalTabTitleForCurrentVSCode()`; the package was promoted to
`packages/vscode-config` (repo `ist.packages.vscode-config`) and published.

## D17 policy (insert-if-absent)

- Only inside a VS Code terminal (`TERM_PROGRAM=vscode`; tmux etc. → no-op).
- Key absent → insert `${sequence}` (`inserted`). Already `${sequence}` → silent
  (`unchanged`). Any other user value → untouched (`kept-user-value`, caller notifies).
- Never throws; failures are `status: 'error'` for the caller to warn about.

## Detection (`detect.ts`) — see README table

`detectVSCodeTargets()` returns targets, not a single path, because remote hosts
(Remote-SSH, WSL, Dev Containers, Codespaces, serve-web) keep the client's User
settings on another machine; the only writable file is the server's
`<server-data-dir>/data/Machine/settings.json`. Server data root comes from
`VSCODE_AGENT_FOLDER`, else the server's own askpass path (`…/.vscode-server/bin/…`),
else per-host defaults. serve-web without a known data dir yields **no target**
(a guess could write the wrong place); serve-web targets carry `requiresRestart`.
WSL never resolves to Linux `~/.config/Code` (tab-title-node.md M3).

Open: whether `terminal.integrated.tabs.title` is honored from Machine scope is
assumed (window-scope setting) — to be confirmed on a remote host.

## Non-goals
- Not a general JSON config manager — scoped to VSCode user settings semantics.
- Does not restart serve-web or reason about *when* a setting takes effect.

## Key semantics decision: FLAT dotted keys

VSCode `settings.json` keys such as `terminal.integrated.tabs.title` are a **single
flat JSON key**, not a nested path. So `jsonc-parser`'s `modify(text, path, value)`
is called with `path = [fullKey]` (one segment). Splitting on `.` would wrongly
produce `{ "terminal": { "integrated": { ... } } }`. Covered by a dedicated test.

## Idempotency

Read → JSONC-parse → compare current value at key via structural deep-equality
(`jsonEqual`) → write **only** if different or absent. A no-op leaves the file byte-
for-byte unchanged (asserted via mtime + content equality in tests).

## JSONC safety

- Parse with `jsonc-parser` allowing comments + trailing commas.
- Edit via `modify` + `applyEdits` (surgical edits; existing comments/formatting
  preserved).
- A genuinely malformed file (parse errors, or non-object root) ⇒ fail with
  `ok:false` and **no write**. Distinguishes "valid JSONC" from "broken".

## Write safety

Atomic: write to a sibling `.settings.json.<pid>.tmp`, then `rename` over target.
Parent dirs created with `mkdir(recursive)`. Never partial-write.

## Path resolution (`paths.ts`)

| Platform | User dir |
|---|---|
| macOS | `~/Library/Application Support/<Variant>/User/` |
| Windows | `%APPDATA%\<Variant>\User\` (fallback `~/AppData/Roaming`) |
| Linux/other | `$XDG_CONFIG_HOME` or `~/.config/<Variant>/User/` |

Variant → dir name: `code`→`Code`, `code-insiders`→`Code - Insiders`,
`vscodium`→`VSCodium`, `vscodium-insiders`→`VSCodium - Insiders`.
`platform`/`home`/`env` are injectable for tests; `settingsPath` bypasses resolution.

## API surface

- `resolveUserSettingsPath(opts)`
- `ensureVSCodeUserSetting(key, value, opts) -> InjectResult`
- `ensureVSCodeUserSettings(map, opts) -> InjectManyResult`
- `ensureTerminalTabsTitleSequence(opts)` — convenience preset for our use case
- Return shape: `{ changed, path, before, after, ok, error? }`

## Reference

Idempotent-write precedent:
`task-force/multi-env-ui/packages/relay-env-setup/src/setup-relay.ts` (read → compare
→ skip-or-write). This package generalizes that to JSONC + OS path resolution.

## serve-web caveat (carried from recon)

`code serve-web` reads user config at server start; a mid-session injection is not
live until restart (desktop VSCode hot-reloads). Recorded so callers pick the right
moment. Evidence: `experimental/win-dev/packages/terminal-labels-poc/architecture/
labeling-findings.md:105-119`.

## `${sequence}` + OSC-0 — VERIFIED 2026-07-28 (captures/ 참조)

The founding hypothesis behind this package — that our emitted OSC-0 title + the
single setting `terminal.integrated.tabs.title = ${sequence}` is sufficient to make
the VSCode integrated-terminal tab show the session name (not `node`) — is now
**empirically CLOSED** (was previously an unverified recon gap).

A `macverify` worker proved it on a **real pty on mac-poc**, with screenshots, in
two stages:

- **Stage 1 (POC A/B/C):**
  - **A** `${process}` ⇒ tab shows **`node`** (the bug / control).
  - **B** `${sequence}` ⇒ tab shows **`SESH-PROOF-01`** (OSC-0 title honored).
  - **C** tmux ⇒ tab shows **`poc-title-demo`**.
- **Stage 2 (real isesh 0.3.62 `start`):** tab shows **`❈STAGE2-PROOF`** — the real
  session-name title, driven purely by isesh's existing OSC-0 emission.

**Conclusion:** isesh already emits the OSC-0 title, so the **one** VSCode setting
`${sequence}` is sufficient — **no isesh code change and no tmux `set-titles`
needed**. This is the direct justification for the `ensureTerminalTabsTitleSequence()`
convenience export.

Evidence PNGs:
`experimental/win-dev/packages/vscode-web-driver/captures/`
(`control-process-osc-*`, `experiment-sequence-osc-*`, `A-control-default-tabtitle-*`,
`B-experiment-sequence-*`, `sanity-literal-ZZZSTATIC-*`).

## Open follow-ups

- Confirm Machine-scope application on Remote-SSH/WSL and serve-web (tab-title-node.md §1).
- Windows ancestry cost: one PowerShell + one CIM query measured ~3.5 s under WSL
  interop (PowerShell startup ≈ 2.3 s of it); native Windows unmeasured. Bounded by
  1.5 s (→ no target + note); isesh's outer limit is 2 s. Re-measure on Surface.
- Default serve-web data dir when `--server-data-dir` is omitted: unverified.

## serve-web data-dir discovery (0.1.1)

Measured (win-tabtitle-webcheck-poc): serve-web terminal env has no data dir; it
appears only on ancestors — ptyHost `--logsPath <dir>/data/logs/<ts>`, its parent
`server-main.js --server-data-dir <dir>`. `detectVSCodeTargetsAsync()` (used by the
D17 preset) adds, for serve-web without a target: (1) env scan for a leaked
`<dir>/data/{User,Machine,logs}` path (no spawn), (2) ancestry walk — Linux
`/proc/<pid>/{stat,cmdline}`, mac `ps`, Windows a single PowerShell running one
`Win32_Process` query and walking parents in memory (no wmic). `--server-data-dir`
wins over `--logsPath`. Target `<dir>/data/Machine/settings.json`,
`requiresRestart: true` (webcheck: `${sequence}` there shows the session name after
a serve-web restart, fg and attach).
