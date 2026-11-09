/**
 * Type-level tests for @ist/token-reader-types
 *
 * This file is NOT executed at runtime. It is only compiled by `tsc`
 * to verify that the exported types satisfy the expected contracts.
 * A successful `npm run build` means all assertions below hold.
 */

import type {
  TokenProvider,
  TokenUsage,
  TokenUsageStatus,
  TokenSessionStats,
  TokenScanResult,
  TokenScanOptions,
  TokenReaderAdapter,
} from './index.js';

// --- TokenProvider ---
const _claude: TokenProvider = 'claude';
const _codex: TokenProvider = 'codex';
const _gemini: TokenProvider = 'gemini';
const _cursor: TokenProvider = 'cursor';
const _custom: TokenProvider = 'my-custom-provider'; // string extension

// --- TokenUsageStatus ---
const _ok: TokenUsageStatus = 'ok';
const _partial: TokenUsageStatus = 'partial';
const _estimated: TokenUsageStatus = 'estimated';
const _unsupported: TokenUsageStatus = 'unsupported';

// --- TokenUsage: all fields required ---
const usage: TokenUsage = {
  inputTokens: 100,
  outputTokens: 50,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
  estimatedCostUSD: 0.01,
};

// --- TokenSessionStats ---
const session: TokenSessionStats = {
  provider: 'claude',
  sessionId: 'abc-123',
  sourcePath: '/tmp/session.jsonl',
  lastUpdated: new Date(),
  tokenUsage: usage,
  messageCount: 5,
  status: 'ok',
};

// Optional fields
const sessionFull: TokenSessionStats = {
  ...session,
  startTime: new Date(),
  model: 'claude-sonnet-4-20250514',
  note: 'estimated from text length',
};

// --- TokenScanResult ---
const scanResult: TokenScanResult = {
  provider: 'claude',
  sessions: [session, sessionFull],
  scannedPaths: ['/home/user/.claude/projects'],
  warnings: [],
};

// --- TokenScanOptions ---
const opts: TokenScanOptions = {};
const optsWithEstimate: TokenScanOptions = { estimateText: true };

// --- TokenReaderAdapter structural check ---
// Verify that an object literal satisfying the interface compiles.
const adapter: TokenReaderAdapter = {
  provider: 'claude',
  scan: async (_options?: TokenScanOptions) => scanResult,
  // getSessionUsage is optional
};

const adapterFull: TokenReaderAdapter = {
  provider: 'gemini',
  scan: async () => scanResult,
  getSessionUsage: async (_id: string) => session,
};

// getSessionUsage may return null (session not found)
const adapterWithNull: TokenReaderAdapter = {
  provider: 'codex',
  scan: async () => scanResult,
  getSessionUsage: async (_id: string) => null,
};

// --- Optional call-site pattern (matches real consumer usage) ---
async function callSiteCheck(reader: TokenReaderAdapter) {
  // scan is always available
  const _result: TokenScanResult = await reader.scan();
  // getSessionUsage must be guarded — it's optional
  const _session: TokenSessionStats | null | undefined =
    await reader.getSessionUsage?.('some-id');
}

// --- TokenScanOptions extensibility via intersection ---
// Consumers can extend options without breaking the base contract
type ExtendedOptions = TokenScanOptions & { maxSessions?: number };
const extOpts: ExtendedOptions = { estimateText: true, maxSessions: 10 };
// Extended options remain assignable to the base type
const _baseFromExt: TokenScanOptions = extOpts;

// Suppress unused-variable warnings (type-test only)
void [
  _claude, _codex, _gemini, _cursor, _custom,
  _ok, _partial, _estimated, _unsupported,
  usage, session, sessionFull, scanResult,
  opts, optsWithEstimate, adapter, adapterFull,
  adapterWithNull, callSiteCheck, extOpts, _baseFromExt,
];
