# @ist/cli-host-core

Core of the **cli-host** domain: how to **launch** an AI CLI and how to **display** it.
Successor of the launch/display half of `@ist/adapters-core` (design: `projects/adapters/architecture/10-*.md`).

- `ICliHost` / `BaseCliHost` — per-CLI implementation contract (`@ist/cli-host-<cli>`).
- `CliHostRegistry` — **SSOT of supported CLIs** (`listTypes()`). `AdapterRegistry` is a deprecated alias.
- `@ist/cli-host-core/display` — display-only entry (`getDisplayConfig`, `tryGetDisplayConfig`, `DisplayConfig`).

**Invariant:** no detection (status patterns) and no response (approval keys, startup prompts) knowledge or dependency. Enforced by `src/__tests__/invariant.no-detection-response.test.ts`.

## Registry

Shares the globalThis store `Symbol.for('@ist/adapters-core:registry')` (contract v1) with every `@ist/adapters-core` copy — one registry per process.

| Call | Semantics | Who uses it |
|---|---|---|
| `registerDefault(host)` | registers only if the type is absent; never overwrites | `@ist/cli-host-<cli>` self-registration (**mandatory**) |
| `register(host)` | explicit, last-writer-wins (legacy) | `@ist/adapters-<cli>` compat wrappers (legacy superset) |

So whatever the import order, a legacy superset registered by `adapters-<cli>` is never shadowed by the plain host.

```ts
// @ist/cli-host-claude/src/index.ts
import { CliHostRegistry } from '@ist/cli-host-core'
import { ClaudeCliHost } from './ClaudeCliHost'
CliHostRegistry.registerDefault(new ClaudeCliHost())
export { ClaudeCliHost }
```
