# Adapter SSOT Refactor Plan

## Problem

When a session is started with `--cli codex`, the VS Code terminal shows the claude icon (`*`) instead of the codex icon (`diamond`). Root cause: **4 separate AdapterRegistry instances** exist at runtime, and the display layer reads from an empty one.

---

## Legacy / Duplicate Packages to Deprecate

| Package | Version | Repo | Status |
|---------|---------|------|--------|
| `@session-tools/adapter-claude` | v0.1.0 | `session-tools.ver2.adapter-claude` | DEPRECATED - generation 2 |
| `@session-tools/adapter-cursor` | v0.1.0 | `session-tools.ver2.adapter-cursor` | DEPRECATED - generation 2 |
| `@ist/adapter-claude` | v0.2.2 | `ist.packages.adapter-claude` | DEPRECATED - singular naming, standalone repo |
| `@ist/adapter-cursor` | v0.2.2 | `ist.packages.adapter-cursor` | DEPRECATED - singular naming, standalone repo |
| `@ist/adapter-codex` | v0.1.3 | `ist.packages.adapter-codex` | DEPRECATED - singular naming, standalone repo |

### Current (canonical) packages

| Package | Version | Repo |
|---------|---------|------|
| `@ist/adapters-core` | v0.3.0 | `ist.projects.adapters.packages.core` |
| `@ist/adapters-claude` | v0.2.2 | `ist.projects.adapters.packages.claude` |
| `@ist/adapters-cursor` | v0.2.1 | `ist.projects.adapters.packages.cursor` |
| `@ist/adapters-codex` | v0.4.3 | `ist.projects.adapters.packages.codex` |
| `@ist/adapters-gemini` | v0.3.0 | `ist.projects.adapters.packages.gemini` |

### Note: Naming bug in `@ist/loggable-core`

`loggable-core`'s `adapter-shim.ts` uses the **wrong** package names:
```typescript
require('@ist/adapter-claude')   // WRONG - should be @ist/adapters-claude
require('@ist/adapter-cursor')   // WRONG - should be @ist/adapters-cursor
```
This means claude/cursor adapters are **never loaded** into the shim registry even when installed.

---

## Current Architecture (Broken)

```mermaid
graph TD
    subgraph "Runtime Registry Instances"
        R1["Registry #1<br>@ist/core AdapterRegistry<br>(Static class - EMPTY)"]
        R2["Registry #2<br>@ist/adapters-core AdapterRegistry<br>(Instance - has codex, gemini)"]
        R3["Registry #3<br>@ist/loggable-core AdapterRegistryShim<br>(Proxies to #2)"]
    end

    subgraph "Adapter Packages (auto-register into #2)"
        AC[adapters-claude<br>v0.2.2]
        ACU[adapters-cursor<br>v0.2.1]
        ACO[adapters-codex<br>v0.4.3]
        AG[adapters-gemini<br>v0.3.0]
    end

    subgraph "Display Layer"
        TD["@ist/terminal-display<br>resolver.ts"]
        DEF["DEFAULT_DISPLAY_CONFIGS<br>(only claude + cursor)"]
        FB["getFallbackConfig()<br>returns CLAUDE"]
    end

    subgraph "Consumers"
        SPT["setProcessTitle()"]
        ASD["applySessionDisplay()"]
        LS["LoggableSession<br>.buildCommand()"]
    end

    %% Registration flow
    ACO -->|"auto-registers"| R2
    AG -->|"auto-registers"| R2
    AC -.->|"never loaded<br>(wrong pkg name)"| R3
    ACU -.->|"never loaded<br>(wrong pkg name)"| R3

    %% Injection (the problem)
    R1 -->|"setAdapterRegistry()"| TD
    TD -->|"adapterRegistry.get('codex')"| R1
    R1 -->|"undefined (empty!)"| TD
    TD -->|"fallback chain"| DEF
    DEF -->|"no codex entry"| FB
    FB -->|"claude config (icon: star)"| SPT

    %% Working path (command building)
    R3 -->|"proxies to"| R2
    LS -->|"AdapterRegistry.get('codex')"| R3
    R3 -->|"CodexAdapter OK"| LS

    %% Display consumers
    SPT --> ASD

    style R1 fill:#ff6666,stroke:#333
    style FB fill:#ff6666,stroke:#333
    style DEF fill:#ffaa44,stroke:#333
    style R2 fill:#66cc66,stroke:#333
```

### Data Flow for `isesh start general-mgr --cli codex`

```mermaid
sequenceDiagram
    participant User
    participant commands.ts
    participant logsession.ts
    participant terminal-display
    participant core_registry as @ist/core Registry (EMPTY)
    participant defaults as DEFAULT_DISPLAY_CONFIGS
    participant LoggableSession
    participant shim as AdapterRegistryShim
    participant adapters_core as @ist/adapters-core Registry

    User->>commands.ts: isesh start general-mgr --cli codex
    commands.ts->>logsession.ts: startSession(config, {cli: 'codex'})

    Note over logsession.ts: setProcessTitle('general-mgr', 'codex')
    logsession.ts->>terminal-display: getDisplayConfig('codex')
    terminal-display->>core_registry: adapterRegistry.get('codex')
    core_registry-->>terminal-display: undefined (EMPTY!)
    terminal-display->>defaults: getDefaultConfig('codex')
    defaults-->>terminal-display: undefined (only claude/cursor)
    terminal-display-->>logsession.ts: getFallbackConfig() = {icon: 'star'} BUG!

    Note over logsession.ts: process.title = 'star general-mgr' (WRONG)

    logsession.ts->>LoggableSession: session.start({cliType: 'codex'})
    LoggableSession->>shim: AdapterRegistry.get('codex')
    shim->>adapters_core: get('codex')
    adapters_core-->>shim: CodexAdapter (icon: 'diamond')
    shim-->>LoggableSession: CodexAdapter OK
    Note over LoggableSession: buildCommand works correctly
    LoggableSession->>terminal-display: applySessionDisplay({cliType: 'codex'})
    terminal-display->>core_registry: adapterRegistry.get('codex')
    core_registry-->>terminal-display: undefined AGAIN!
    Note over terminal-display: Falls back to claude icon AGAIN
```

---

## Proposed Architecture (SSOT via DIP)

```mermaid
graph TD
    subgraph "SSOT: @ist/adapters-core"
        AR["AdapterRegistry<br>(singleton instance)"]
    end

    subgraph "Adapter Packages (auto-register on import)"
        AC["@ist/adapters-claude<br>icon: star, color: blue"]
        ACU["@ist/adapters-cursor<br>icon: hexagon, color: green"]
        ACO["@ist/adapters-codex<br>icon: diamond, color: cyan"]
        AG["@ist/adapters-gemini<br>icon: sparkle, color: yellow"]
    end

    subgraph "Display Layer"
        TD["@ist/terminal-display v0.3.0<br>getDisplayConfig()"]
        DEF["DEFAULT_DISPLAY_CONFIGS<br>(all 4 CLIs - safety net)"]
    end

    subgraph "Session Layer"
        LC["@ist/loggable-core v0.4.0<br>LoggableSession"]
    end

    subgraph "Compatibility Layer"
        CORE["@ist/core v0.4.0<br>(re-exports only, deprecated registry)"]
    end

    subgraph "Consumers"
        SESH["sesh/packages/session<br>setProcessTitle(), startSession()"]
    end

    %% Registration
    AC -->|"auto-registers"| AR
    ACU -->|"auto-registers"| AR
    ACO -->|"auto-registers"| AR
    AG -->|"auto-registers"| AR

    %% Display reads from SSOT
    TD -->|"tryGetAdapter(type)"| AR
    TD -->|"fallback only"| DEF

    %% Session reads from SSOT
    LC -->|"AdapterRegistry.get(type)"| AR

    %% Consumers
    SESH -->|"imports"| TD
    SESH -->|"imports"| LC

    %% Compat
    CORE -.->|"re-exports (deprecated)"| AR
    CORE -.->|"re-exports"| TD

    style AR fill:#66cc66,stroke:#333,stroke-width:3px
    style CORE fill:#cccccc,stroke:#666,stroke-dasharray: 5 5
```

### Data Flow After Fix

```mermaid
sequenceDiagram
    participant User
    participant commands.ts
    participant logsession.ts
    participant terminal-display
    participant adapters_core as @ist/adapters-core Registry
    participant LoggableSession

    User->>commands.ts: isesh start general-mgr --cli codex
    commands.ts->>logsession.ts: startSession(config, {cli: 'codex'})

    Note over logsession.ts: setProcessTitle('general-mgr', 'codex')
    logsession.ts->>terminal-display: getDisplayConfig('codex')
    terminal-display->>adapters_core: tryGetAdapter('codex')
    adapters_core-->>terminal-display: CodexAdapter.getDisplayConfig() = {icon: 'diamond'}
    terminal-display-->>logsession.ts: {icon: 'diamond', color: 'cyan'}

    Note over logsession.ts: process.title = 'diamond general-mgr' (CORRECT!)

    logsession.ts->>LoggableSession: session.start({cliType: 'codex'})
    LoggableSession->>adapters_core: AdapterRegistry.get('codex')
    adapters_core-->>LoggableSession: CodexAdapter
    Note over LoggableSession: buildCommand + applySessionDisplay both correct
```

---

## Changes Per Package

### 1. `@ist/adapters-core` v0.3.0 -> v0.4.0

| File | Change |
|------|--------|
| `src/registry.ts` | Add `tryGetDisplayConfig(type): DisplayConfig \| undefined` method |
| `src/index.ts` | No change (already exports everything needed) |

**Scope:** Additive only. No breaking changes.

### 2. `@ist/terminal-display` v0.2.0 -> v0.3.0

| File | Change |
|------|--------|
| `src/config/resolver.ts` | Rewrite: read from `@ist/adapters-core` via `require()`. Remove injection mechanism. `setAdapterRegistry()` becomes no-op. |
| `src/config/defaults.ts` | Add codex + gemini entries (safety net fallback) |
| `package.json` | Add dep: `"@ist/adapters-core": "^0.4.0"` |

**Deleted:** Injection state variable, complex resolution logic (~40 lines simplified).

### 3. `@ist/core` v0.3.3 -> v0.4.0

| File | Change |
|------|--------|
| `src/display.ts` | Remove `setAdapterRegistry(AdapterRegistry)` auto-injection (line 56) |
| `src/registry/AdapterRegistry.ts` | Add `@deprecated` comment, optionally re-export from `@ist/adapters-core` |
| `src/index.ts` | No export changes (backward compat) |

**Deleted:** Auto-injection side-effect (~3 lines). Registry class can remain for compat.

### 4. `@ist/loggable-core` v0.3.13 -> v0.4.0

| File | Change |
|------|--------|
| `src/adapter-shim.ts` | Complete rewrite: 175 lines -> ~15 lines. Just imports adapters + re-exports `@ist/adapters-core` registry. |
| `src/types.ts` | Delete `CLI_CONFIGS` constant, `CliConfig` interface. Move `Profile` definition here (from `@ist/core`). |
| `src/LoggableSession.ts` | Remove `CLI_CONFIGS` import. Remove `buildCommand()` fallback branch. Use `adapter.command` for preflight. |
| `src/index.ts` | Remove `CLI_CONFIGS` export. Keep `AdapterRegistry` export (now just adapters-core). |
| `package.json` | Add: `@ist/adapters-core`, `@ist/adapters-claude`, `@ist/adapters-cursor`. Remove optionalDeps: `@ist/adapter-claude`, `@ist/adapter-cursor`, `@ist/core`. Update: `@ist/terminal-display: "^0.3.0"`. |

**Deleted:** ~175 lines (AdapterRegistryShim, FallbackAdapter, CLI_CONFIGS).

### 5. `sesh/packages/session`

| File | Change |
|------|--------|
| `src/logsession.ts` | Change: `import { setProcessTitle } from '@ist/core'` -> `from '@ist/terminal-display'` |
| `package.json` | Update dep versions. Consider removing `@ist/core` dep entirely. |

---

## Publish Order

```mermaid
graph LR
    A["Step 1<br>@ist/adapters-core<br>v0.4.0"] --> B["Step 2<br>@ist/terminal-display<br>v0.3.0"]
    A --> C["Step 3<br>@ist/core<br>v0.4.0"]
    B --> D["Step 4<br>@ist/loggable-core<br>v0.4.0"]
    C --> D
    D --> E["Step 5<br>sesh/packages/session<br>npm update"]
```

| Step | Package | Version | Reason |
|------|---------|---------|--------|
| 1 | `@ist/adapters-core` | 0.4.0 | Add `tryGetDisplayConfig()`. No deps change. |
| 2 | `@ist/terminal-display` | 0.3.0 | Depends on adapters-core v0.4.0. Rewrite resolver. |
| 3 | `@ist/core` | 0.4.0 | Depends on terminal-display v0.3.0. Remove injection. |
| 4 | `@ist/loggable-core` | 0.4.0 | Depends on adapters-core, terminal-display v0.3.0. Remove shim. |
| 5 | `sesh/packages/session` | (patch) | Update deps, change import source. |

Steps 2 and 3 are independent (both only need Step 1 complete).

---

## Quick Fix (Immediate, before full refactor)

If the full refactor can't be done immediately, apply this 2-line fix to `@ist/terminal-display`:

```diff
// src/config/defaults.ts
 export const DEFAULT_DISPLAY_CONFIGS: Record<string, DisplayConfig> = {
   claude: { icon: '\u273d', statusBarColor: 'blue', statusBarLabel: 'Claude Code' },
   cursor: { icon: '\u2b22', statusBarColor: 'green', statusBarLabel: 'Cursor Agent' },
+  codex:  { icon: '\u25c7', statusBarColor: 'cyan', statusBarLabel: 'Codex' },
+  gemini: { icon: '\u2726', statusBarColor: 'yellow', statusBarLabel: 'Gemini' },
 }
```

This fixes the symptom without fixing the architectural issue. Publish as `@ist/terminal-display` v0.2.1.

---

## Metrics

| Metric | Before | After |
|--------|--------|-------|
| Registry instances at runtime | 4 | 1 |
| Places DisplayConfig is defined | 3 | 1 (adapters-core) + 1 re-export |
| Places CLI metadata is hardcoded | 3 (CLI_CONFIGS, DEFAULT_DISPLAY_CONFIGS, adapters) | 1 (adapters only) |
| Lines of shim/bridge code | ~320 | ~15 |
| Deprecated packages to sunset | 5 | 0 (after cleanup) |
