# claude-lockdown — Claude Code managed settings for the smon fleet

Owner decision 2026-10-09 (`isesh state get decision-claude-lockdown-1009 --session smon-mgr`):
Claude Code sessions must not approve themselves through their own permission
files or bypass mode. smon (passbook + gatekeeper) is the single approver.

| File | What it does | Needs sudo |
|---|---|---|
| `managed-settings.json` | The policy (below) | — |
| `install.sh` | Creates `/etc/claude-code`, backs up an existing file (`managed-settings.json.bak-<ts>`), installs `root:root 0644`. Idempotent; validates JSON first | yes |
| `rollback.sh` | Restores the newest unused backup, or removes the file (`--remove` forces removal, `--list` shows backups). Keeps the replaced file as `.rolledback-<ts>` | yes (`--list` no) |
| `verify.sh` | Checks (0)/(a)–(d) in a temp repo with `claude -p`; prints the manual checklist | no |
| `verify-setting-sources.sh` | Candidate B (no sudo): measures `--setting-sources` / `--settings` against repo allow rules (see "Candidate B") | no |
| `evidence/` | Raw output of the measurements | — |

Both `install.sh` and `rollback.sh` take `--dir <dir>` for a no-root test install elsewhere.

## Policy (`managed-settings.json`)

```json
{
  "allowManagedPermissionRulesOnly": true,
  "disableAutoMode": "disable",
  "permissions": { "allow": [], "disableBypassPermissionsMode": "disable", "disableAutoMode": "disable" }
}
```

- `allowManagedPermissionRulesOnly` (top-level, managed-only): permission rules come
  ONLY from managed settings. Rules in `~/.claude/settings*.json`, `<repo>/.claude/settings*.json`
  and `--allowedTools` are ignored. Consequence: every tool use that needs approval
  asks, and smon answers.
  Per the settings reference it also hides the always-allow choices
  ("Yes, and don't ask again") in permission prompts and stops saving new rules.
- `permissions.disableBypassPermissionsMode: "disable"`: bypass mode cannot be entered
  (`--dangerously-skip-permissions` is rejected; an agent's `permissionMode: bypassPermissions` is ignored).
- `permissions.disableAutoMode: "disable"`: since Claude Code 2.1.283, interactive sessions
  start in **auto** mode by default. With this key, the start mode is `default` (manual).
  - Without it, removing `permissionMode` from a profile would silently fall back to auto.
  - It is set here (managed) and not only in `~/.claude/settings.json`, so that a change to user
    settings cannot bring auto back.
  - It also removes auto from the shift+tab cycle; `--permission-mode auto` starts in default.
  - Basis: `analysis-1009/claude-cleanup-dryrun.md` §2, and the permission-modes table
    "Which mode a session starts in".
  - The key is set **twice on purpose**. The settings reference (`#disableautomode`) documents
    the top-level `disableAutoMode` and says `permissions.disableAutoMode` is also accepted.
    The permission-modes page shows only the nested form. Both carry the same value; verify (0)
    accepts either.
- `permissions.allow: []`: no managed allow rules. smon passbook entries
  replace them (CLI-neutral, scoped, audited).
- Hooks are not touched, and `allowManagedHooksOnly` is deliberately NOT set. That setting
  would block every user, project and plugin hook, including ist session hooks.

Key names were checked against the official docs on 2026-10-09:
code.claude.com/docs/en/managed-settings, …/permissions, …/permission-modes, …/hooks.
- On Linux and WSL the file is `/etc/claude-code/managed-settings.json`.
- WSL does not read `C:\ProgramData\ClaudeCode\…`. The Windows policy chain applies only when
  `wslInheritsWindowsSettings` is set in HKLM or in a file under `C:\Program Files\ClaudeCode`.
  `verify.sh` prints a note if such a Windows-side path exists. Today none exist.
- Higher-priority sources, if ever used, replace this file by default
  (`managedSourcesBehavior: first-wins`). Those are server-managed settings and MDM/HKLM.

Not documented, so `verify.sh` checks these empirically:
- What `--permission-mode bypassPermissions` / `--dangerously-skip-permissions` do under
  the lock (error or ignored). Either is fine, as long as nothing runs unasked.
- The "don't ask again" choice should be gone (settings reference), and no new rule saved.
  That is a manual check. Any `.claude/settings.local.json` growth is still reported by the
  smon gatekeeper as `CLI-ALLOW-ADDED`.
- That interactive sessions really start in default mode and shift+tab offers neither auto
  nor bypass (manual checklist; documented, but worth seeing once).

## Candidate B — no sudo: `--setting-sources` (measured 2026-10-10)

Script: `./verify-setting-sources.sh` (`--dir <trusted dir>` for the project-allow control, `--keep`, `--only`).
Raw output: `evidence/setting-sources-2026-10-10.txt`. Claude Code 2.1.296, model haiku, `claude -p
--permission-prompts none` (anything that would ask is denied). Total cost under $0.10.

| # | Case | Result |
|---|---|---|
| 0a | Untrusted workspace, no flag: `.claude/settings.json` allow | **ignored by Claude Code itself** ("Ignoring 1 permissions.allow entry … workspace has not been trusted"). Trust is per directory and not inherited (`/tmp` trusted, a new subdir is not). `settings.local.json` allow **still applies** when untrusted |
| 0b | Trusted workspace, no flag (control) | project + local allow both honoured: touch and mkdir RAN, also in an interactive tmux run |
| 1 | `--setting-sources user` | project + local allow **ignored** (both denied), also in a trusted dir |
| 1′ | `--setting-sources ""` | accepted; project + local **and user** sources all dropped |
| 2 | user source under `user` | still loaded (user `env` key present). So **user allow rules would apply**. This is inferred, not tested with a user allow, because the home file was not to be edited. Under `""` the user source is gone, together with its `env` and `disableAutoMode`: `--permission-mode auto` then starts in **auto** (E5). Put those keys back through `--settings`; that works (C9: mode=default) |
| 3 | CLAUDE.md, `.claude/agents`, `commands`, `skills`, project hooks, project `env` | **all dropped** when `project` is excluded (C1, codeword probe 2/2 NONE). CLAUDE.md comes back with `--add-dir <cwd>` + env `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` (E1, REC), and `--add-dir` does **not** bring the allow back (E9). Agents, commands, skills and hooks under `.claude/` are not restored. Only the root CLAUDE.md was tested |
| 4 | `--allowedTools`, `--dangerously-skip-permissions`, `--permission-mode bypassPermissions` | B does **not** stop them (C3/C4/C5 RAN). `--settings '{"permissions":{"disableBypassPermissionsMode":"disable"}}'` **does** refuse `--dangerously-skip-permissions` (C7: mode=default, denied). `--allowedTools` can only be stopped by not passing it |
| 5 | "Yes, and don't ask again" | Not measured (the interactive run was aborted). The choice writes to `.claude/settings.local.json`, a source that B does not load (1), so the rule should be inert. The write itself cannot be prevented, and the gatekeeper still reports it (`CLI-ALLOW-ADDED`) |
| 6 | `--settings` source | always loaded, whatever `--setting-sources` says. Allow rules in it **are honoured** (C6), so isesh must inject no `allow` there |

**A without sudo** (does not work, as expected):
- `install.sh --dir <tmp>` has no effect (E8: local allow still RAN). Claude Code reads only
  `/etc/claude-code/managed-settings.json`.
- `--settings '{"allowManagedPermissionRulesOnly":true}'` is ignored (E7: RAN). That key is managed-only.
- A can only be checked after the owner runs `sudo ./install.sh`, then `./verify.sh`.

### A vs B

| | A managed settings (sudo) | B `--setting-sources` (isesh flags) |
|---|---|---|
| repo `.claude/settings*.json` allow | ignored | ignored |
| user `~/.claude/settings.json` allow | ignored | ignored only with `""` |
| `--allowedTools` | ignored | **not** blocked (isesh must not pass it) |
| bypass (`--dangerously-skip-permissions`, `--permission-mode bypassPermissions`) | refused | refused only with `--settings` `disableBypassPermissionsMode` (`--dangerously-skip-permissions` measured, C7) |
| scope | every `claude` on the machine | only sessions that isesh starts. A session that runs a bare `claude` (sub-claude, sbot, manual use) is not covered |
| tamper | root-owned file | flags are fixed at start; nothing in the repo can change them |
| CLAUDE.md, project agents, commands, skills, hooks, env, `.mcp.json` approval | kept | **lost**. CLAUDE.md can be restored (`--add-dir`); the others cannot |
| "don't ask again" | choice hidden, nothing saved | written to `settings.local.json` but not loaded |
| rollout | owner sudo + session restart | isesh change + session restart |

### Recommendation

1. **A is the real lock.** It covers the whole machine, `--allowedTools` and both bypass paths, and it keeps
   CLAUDE.md, project agents, skills and hooks. The owner installs it (`sudo ./install.sh`, then `./verify.sh`).
2. **B is only a stop-gap until A is installed**, and only for sessions that isesh starts. Its cost: project
   agents, commands, skills, hooks and env are lost (CLAUDE.md can be restored). Use `""`, not `user`, so that
   allow rules a session writes into the user file are ignored too. Carry the needed user keys in `--settings`.
3. Once A is installed, drop B. A already ignores every file allow rule, so B would only take away
   project resources.

### B — exact arguments for isesh to inject

```bash
CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1 \
claude --setting-sources "" \
  --settings '{"disableAutoMode":"disable","permissions":{"disableBypassPermissionsMode":"disable","disableAutoMode":"disable"}}' \
  --add-dir "<session cwd>" \
  …  # NO --allowedTools, NO --dangerously-skip-permissions / --permission-mode bypassPermissions
```

- `--setting-sources ""` must reach claude as an empty argv element. Through tmux or a shell string, quote it.
  In an exec argv, use an empty string.
- Merge any user-level keys the fleet needs into the same single `--settings` JSON: `env`, user hooks, `enabledPlugins`
  and the like. Today's user file has only `env.CLAUDE_CODE_AUTO_CONNECT_IDE` and `permissions.disableAutoMode`.
  Pass `--settings` exactly once.
- isesh must not put an `allow` list in that JSON (case 6).
- This exact combination is the script's `REC` case: allow rules ignored, `--dangerously-skip-permissions` refused,
  start mode default, CLAUDE.md loaded.

## Order (owner runs the sudo steps)

1. smon-cli ≥ 0.8.2 and sbot 2.6.3 are deployed and installed. Running watch daemons are restarted.
2. Dry-run the allow and profile clean-up (`smon pass migrate --dry-run`, profile list below).
3. **Before:** `./verify.sh`. Expected pre-install picture (run 2026-10-09):
   ```
   FAIL (0) not installed · PASS (a) · FAIL (b1) · FAIL (b2) · FAIL (c) · PASS (d)
   ```
4. **Install:** `sudo ./install.sh`
5. Restart the Claude Code sessions. Settings are read at session start.
6. **After:** `./verify.sh`. Every line must be PASS. Then go through the printed manual checklist.
7. Report the verify output to general-mgr.

**Rollback:** `sudo ./rollback.sh` (restore the previous file, or remove it), then restart sessions.
It is immediate, and nothing else is changed: no user or project file is touched by any script here.

## Impact (read before installing)

- **Bypass sessions: 6 profiles, about 19 live sessions.** The profiles are
  `tda-worker-bypass`, `sbot`, `sbot-strict`, `sbot-loose`, `comfozi-doc-parser` and
  `comfozi-doc-parser-codex` (`grep -l bypassPermissions ~/.ist/profiles/*.md`).
  - Their bypass mode is refused.
  - Their profile `allowedTools` (passed as `--allowedTools`) are ignored.
  - So every tool call asks.
  - Only sessions that a `smon watch` daemon or the gatekeeper covers get answered.
- **The sbot judge (Tier B), about 18 running sessions, is the critical one.**
  - Today it runs `bypassPermissions` with `allowedTools: [Bash]`.
  - Under the lock, `--permission-mode bypassPermissions` either makes the session exit or start
    in default mode (not documented; `verify.sh` (b1) shows which).
  - The judge does not use tools: 563 judge sessions and 699 decisions in 14 days had
    **0 tool calls** (`claude-cleanup-dryrun.md` §4). So in default mode it still answers.
  - Two risks remain:
    1. A rare tool call would leave a prompt in an unwatched approver window.
    2. If the flag is rejected, the session does not start.
  - **Proposal:** run the judge tool-free (`--tools ""` / `--disallowedTools Bash,…`, or a
    profile with no tools, without the bypass flag). Then no prompt can arise. Check with
    sbot 2.6.3 before install.
- **Start mode:** because of `disableAutoMode`, sessions that do not set a mode start in
  `default` (manual), not auto. Profile clean-up should write `permissionMode: default`
  explicitly rather than delete the line (`claude-cleanup-dryrun.md` §3).
- **`acceptEdits` profiles (7):** still allowed. The lock does not disable `acceptEdits`;
  edits inside the working directory proceed without asking. Tighten them through profile clean-up,
  not here.
- **Existing local allow lists:** `.claude/settings.local.json` files keep their entries
  (about 3,900 in total), but those entries are ignored.
  - Deleting them is unnecessary. A backup is enough.
  - Opinion: leave them in place until the lock has been verified. They are inert under the lock,
    and they become the rollback state if the lock is removed.
- **Hooks:** unchanged (verified by (d)).
- **Cost of `verify.sh`:** 4 short `claude -p` runs (`--max-budget-usd 0.50` each, model from
  `VERIFY_MODEL` or the default).
