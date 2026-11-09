# @ist/token-stats-core

Token statistics core library for session analysis.

## Install

```bash
npm install @ist/token-stats-core
```

## CLI Usage

```bash
token-stats              # Show token usage summary
token-stats --verbose    # Detailed output
```

## Programmatic Usage

```ts
import { getTokenStats } from '@ist/token-stats-core';

const stats = await getTokenStats();
```

## Overview

Core library that aggregates token usage across multiple AI tool readers (Claude, Gemini, Codex, Cursor). Provides session tracking, cost estimation, and push capabilities for centralized statistics collection.
