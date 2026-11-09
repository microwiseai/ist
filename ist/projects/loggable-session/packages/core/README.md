# @ist/loggable-core

Core library for loggable sessions — `LoggableSession`, registry, processors. See `CHANGELOG.md`
for per-version changes.

## `LoggableSession.start(options)` — selected options

| option | meaning |
|--------|---------|
| `envVars` | Session-local env set at create time (`new-session -e`). |
| `cwd`, `cols`, `rows` | Session placement / initial size. |

## CLI preflight (public)

`start()` checks that the CLI binary exists before launching. The same check is exported:

```ts
import { checkCliPreflight, resolveCliPreflightTarget, cliPreflightErrorMessage } from '@ist/loggable-core'

const r = checkCliPreflight(adapter) // CliPreflightResult
if (!r.ok) throw new Error(cliPreflightErrorMessage(r, 'agy')) // exact start() error text
```

Target order (first that applies): ① `adapter.resolveLaunchPrefix?.()[0]` → ②
`adapter.resolveExecutable?.()` (non-empty string) → ③ `adapter.command`. An absolute ①/② target
is checked with `fs.existsSync`; otherwise the name is looked up on PATH (PATHEXT on Windows).

```ts
interface CliPreflightResult {
  ok: boolean
  checked: string                                   // path or name actually checked
  source: 'launchPrefix' | 'resolveExecutable' | 'command'
  method: 'exists' | 'path'                         // existsSync vs PATH lookup
  resolvedPath?: string                             // found path (ok only)
  reason?: string                                   // failure reason (!ok only)
}
```

`resolveCliPreflightTarget(adapter)` returns `{ target, source }` without checking.

## Testing

Real-tmux tests run on an isolated tmux server only (private `TMUX_TMPDIR`, `TMUX` unset). For
manual checks use `env -u TMUX -u TMUX_PANE tmux -L <dedicated-socket> …` and clean up with
`tmux -L <dedicated-socket> kill-server` — never touch the default server.
