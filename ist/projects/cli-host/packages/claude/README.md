# @ist/cli-host-claude

Claude Code **CLI host** — how to **launch** `claude` and how to **display** it.
Launch/display half of `@ist/adapters-claude` (design: `projects/adapters/architecture/10-*.md`).

- `ClaudeCliHost extends BaseCliHost` — `buildCommand` / `buildArgs` (shared `valueFlags` SSOT),
  `--session-id`, display config. Behaviour matches `ClaudeAdapter` 0.2.5, plus the session
  settings env below (since 0.1.2).
- Importing the package self-registers with `CliHostRegistry.registerDefault` (never overwrites;
  `@ist/adapters-claude` registers its legacy superset on top).

## Session settings env (all platforms)

Every launch carries exactly **one** `--settings` whose `env` always includes
`DEFAULT_SETTINGS_ENV` (exported):

```json
{ "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN": "1", "CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY": "1" }
```

A caller `--settings <file|json>` in extraArgs is lifted out and merged into it (every caller key
kept; a caller `env` key with the same name wins). More than one caller `--settings`, or invalid
JSON, → Error. Non-win32: inline JSON value placed after the Claude flags, before the rest of
extraArgs (permissions stay as `--allowed-tools`/`--disallowed-tools`). win32: always the
`settings.json` launch file below (`"` is a cmd metacharacter), so every win32 launch has a temp dir.

## win32 launch files

On `win32`, `buildArgs` keeps every value that may hold spaces/quotes/newlines/`%^&|<>!`
out of argv (the launcher may go through `cmd.exe /c`). It writes them to one private temp dir
per launch (`fs.mkdtemp`, dir 0700 / files 0600, UTF-8 without BOM):

| profile / extraArgs              | win32 argv                                  |
|----------------------------------|---------------------------------------------|
| `--system-prompt <text>`         | `--system-prompt-file <dir>/system-prompt.md` |
| `--append-system-prompt <text>`  | `--append-system-prompt-file <dir>/append-system-prompt.md` |
| (always) default env + `--allowed-tools` / `--disallowed-tools` | `--settings <dir>/settings.json` (`env`, `permissions.allow/deny`) |
| caller `--settings <file\|json>` in extraArgs | merged into that same `settings.json`: every caller key kept (hooks, env, permissions.ask, …), allow/deny unioned. Unreadable/invalid or more than one → Error |

Launcher contract: call `host.ensureLaunchFiles(sessionId)` right before spawn (rewrites a
vanished file, or throws an error naming the path; claude exits 1 on a missing prompt file).
Call `host.releaseTempFiles(sessionId)` after the claude **process has exited**, never right
after spawn. There is **no** process-exit cleanup: on win32 the launcher may exit before claude
reads the files. Instead, the next win32 `buildArgs` sweeps `ist-claude-sp-*` dirs older than
`staleAfterMs` (default 24h). This is safe for resume, because claude pins the session prompt.
Other platforms are unchanged.
Known limit: a temp root whose path has a space (e.g. a Windows user name with a space) still
puts that space into argv. Pass `tmpRoot` to choose a different root.

**Invariant:** the only dependency is `@ist/cli-host-core`; no detection (status patterns) or
response (approval keys, startup prompts) knowledge. Enforced by
`src/__tests__/invariant.no-detection-response.test.ts`.

```ts
import '@ist/cli-host-claude'
import { CliHostRegistry } from '@ist/cli-host-core'
CliHostRegistry.get('claude').buildArgs({ sessionId })
```
