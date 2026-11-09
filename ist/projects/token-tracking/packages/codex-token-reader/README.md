# @ist/codex-token-reader

Read token usage from Codex CLI local state and log databases.

## Install

```bash
npm install @ist/codex-token-reader
```

## Usage

```ts
import { createCodexTokenReader } from '@ist/codex-token-reader';

const reader = createCodexTokenReader();
const sessions = await reader.listSessions();
const usage = await reader.getSessionUsage(sessionId);
```

## Overview

Parses Codex CLI's local state and log databases to extract token usage statistics per session. Implements the `TokenReader` interface from `@ist/token-reader-types`.
