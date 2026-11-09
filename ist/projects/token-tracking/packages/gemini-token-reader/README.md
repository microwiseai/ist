# @ist/gemini-token-reader

Read token usage from Gemini CLI local session logs.

## Install

```bash
npm install @ist/gemini-token-reader
```

## Usage

```ts
import { createGeminiTokenReader } from '@ist/gemini-token-reader';

const reader = createGeminiTokenReader();
const sessions = await reader.listSessions();
const usage = await reader.getSessionUsage(sessionId);
```

## Overview

Parses Gemini CLI's local log files to extract token usage statistics per session. Implements the `TokenReader` interface from `@ist/token-reader-types`.
