# @ist/terminal-display

Terminal display utilities - Single Source of Truth for all terminal/tmux display settings.

## Purpose

Consolidate all terminal display logic into one package:
- `process.title` setting
- ANSI escape sequences (OSC 0) for terminal tabs
- tmux status bar configuration
- tmux window name configuration

## Problem Solved

Previously, display logic was scattered across:
- `@ist/core/display.ts` - declared as "Single Source of Truth" but partially used
- `LoggableSession.ts` - direct tmux command assembly (didn't use display.ts)
- `isesh/logsession.ts` - only used `setProcessTitle`

This caused:
- Format inconsistency between `start` and `attach` operations
- Code duplication
- Maintenance burden

## Architecture

```
src/
├── types.ts           # All type definitions
├── config/            # Display configuration
│   ├── defaults.ts    # Default configs (claude, cursor)
│   └── resolver.ts    # Config resolution (adapter → default → fallback)
├── process/           # Process title & ANSI
│   ├── title.ts       # setProcessTitle
│   └── ansi.ts        # OSC escape sequences
├── tmux/              # Tmux management
│   ├── executor.ts    # Command execution wrapper
│   ├── status-bar.ts  # Status bar functions
│   └── window.ts      # Window name functions
└── session/           # Unified display application
    └── display.ts     # applySessionDisplay (recommended)
```

## Usage

### Recommended: Unified Function

```typescript
import { applySessionDisplay } from '@ist/terminal-display'

// On session start
await applySessionDisplay({
  sessionName: 'my-project',
  cliType: 'claude',
  tmuxSession: 'ist--my-project'
})

// On session attach
await applySessionDisplay({
  sessionName: 'my-project',
  cliType: 'claude'
  // No tmuxSession - only process title changes
})
```

### Individual Functions

```typescript
import {
  setProcessTitle,
  getTmuxStatusLeft,
  applyTmuxStatusBar
} from '@ist/terminal-display'

setProcessTitle('my-project', 'claude')
// process.title = '🤖my-project'

const statusLeft = getTmuxStatusLeft('my-project', 'claude')
// '#[bg=blue,fg=white,bold] ✽ my-project #[default] '

await applyTmuxStatusBar('ist--my-project', 'my-project', 'claude')
```

## Integration with @ist/core

This package has `@ist/core` as an optional peer dependency.
- If `@ist/core` is installed: Uses `AdapterRegistry` for custom display configs
- If not: Falls back to built-in defaults (claude, cursor)

`@ist/core` should re-export this package for backward compatibility:

```typescript
// @ist/core/index.ts
export {
  setProcessTitle,
  getTmuxStatusLeft,
  getTmuxStatusRight,
  getTmuxWindowName,
  getDisplayConfig
} from '@ist/terminal-display'
```
