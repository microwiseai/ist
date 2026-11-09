# @ist/cli-host-copilot

GitHub Copilot CLI host (launch + display) for `@ist/cli-host-core`.

```ts
import '@ist/cli-host-copilot'                    // registerDefault(new CopilotCliHost())
import { CliHostRegistry } from '@ist/cli-host-core'
CliHostRegistry.get('copilot').buildCommand({ sessionId })
```

- Launch/display half of `@ist/adapters-copilot` ≤0.1.2, moved verbatim.
- No detection (status patterns) or response (approval keys, startup prompts) knowledge —
  enforced by `src/__tests__/invariant.no-detection-response.test.ts`.
- Self-registers with `registerDefault`, so the legacy `@ist/adapters-copilot` superset
  (registered with `register`) always wins regardless of import order.

## win32 launch (0.1.1)

`buildArgs` on win32 runs the npm install directly: `[node, <prefix>\node_modules\@github\copilot\npm-loader.js, ...]`.
Bare `copilot` resolved (`.exe` > `.cmd`) to VS Code's `copilot-shim\copilot.exe`, which re-enters
`cmd.exe` → `copilot.cmd` → node (4 processes, bypasses the backend `.cmd` metachar check, depends on
VS Code). Prefix lookup: `npm_config_prefix`, `%APPDATA%\npm`, the running node's dir, PATH dirs except
`copilot-shim`. Falls back to bare `copilot` when no npm install is found. `buildCommand` is unchanged.
