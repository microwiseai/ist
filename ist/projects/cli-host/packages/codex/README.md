# @ist/cli-host-codex

OpenAI Codex **CLI host** — how to **launch** `codex` and how to **display** it.
Launch/display half of `@ist/adapters-codex` (design: `projects/adapters/architecture/10-*.md`).

- `CodexCliHost extends BaseCliHost` — `buildCommand` / `buildArgs`, system prompt via
  `-c model_instructions_file=<file>` (path-traversal-hardened writer, cache dir overridable with
  `IST_CODEX_PROMPT_DIR`), permission mapping, display config.
- Launch defaults (codex-cli 0.162, measured): `--no-daemon` (avoids the "Background server has
  incompatible feature settings" dialog when the self-updating daemon is newer than the CLI) and
  `-c tui.alternate_screen=never` (inline TUI → full transcript in tmux/ConPTY logs; an unknown
  `-c` key is ignored by older CLIs, an unknown flag is fatal).
- Permission: default → `--ask-for-approval on-request`; `bypassPermissions` →
  `--ask-for-approval never` (`--full-auto` was removed in 0.162). Both use `--sandbox
  workspace-write --add-dir ~/.ist -c sandbox_workspace_write.network_access=true`.
- Caller `extraArgs` win: codex rejects repeated/conflicting flags, so any default the caller
  overrides (`-a`, `-s`, `--dangerously-bypass-approvals-and-sandbox`, `--approve-for-me`,
  `--no-alt-screen`, `--remote`, same `-c` key) is dropped; `extraArgs` are appended verbatim.
- Importing the package self-registers with `CliHostRegistry.registerDefault` (never overwrites;
  `@ist/adapters-codex` registers its legacy superset on top).

**Invariant:** the only dependency is `@ist/cli-host-core`; no detection (status patterns,
permission-request extraction) or response (approval keys, startup prompts) knowledge. Enforced by
`src/__tests__/invariant.no-detection-response.test.ts`.
