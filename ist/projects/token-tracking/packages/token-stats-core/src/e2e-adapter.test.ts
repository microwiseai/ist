/**
 * E2E adapter conformance tests
 *
 * Validates that each provider adapter returns a valid TokenScanResult
 * from real system data (or degrades gracefully when data is absent).
 */

import { describe, it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  TokenReaderAdapter,
  TokenScanResult,
  TokenSessionStats,
} from '@ist/token-reader-types';

// Use namespace imports — adapter classes may not be in stale node_modules
// types but are available at runtime via tsx resolution.
import * as ClaudeReader from '@ist/claude-token-reader';
import * as CodexReader from '@ist/codex-token-reader';
import * as GeminiReader from '@ist/gemini-token-reader';
import * as CursorReader from '@ist/cursor-token-reader';

// ─── Data directory detection ───────────────────────────────────

const home = homedir();
const dataDirs: Record<string, string[]> = {
  claude: [join(home, '.claude', 'projects')],
  codex: [join(home, '.codex')],
  gemini: [join(home, '.gemini')],
  cursor: [join(home, '.cursor')],
};

function hasDataDir(provider: string): boolean {
  return dataDirs[provider]?.some((d) => existsSync(d)) ?? false;
}

const VALID_STATUSES = ['ok', 'partial', 'estimated', 'unsupported'] as const;

// ─── Adapter factory ────────────────────────────────────────────

type ReaderModule = Record<string, unknown>;

function createAdapter(mod: ReaderModule, className: string, provider: string): TokenReaderAdapter {
  const Ctor = mod[className] as (new () => TokenReaderAdapter) | undefined;
  if (Ctor) return new Ctor();
  throw new Error(`${className} not exported from ${provider} reader module`);
}

// ─── Schema assertion helpers ───────────────────────────────────

function assertTokenScanResult(result: TokenScanResult, expectedProvider: string): void {
  expect(result).toBeDefined();
  expect(result.provider).toBe(expectedProvider);
  expect(Array.isArray(result.sessions)).toBe(true);
  expect(Array.isArray(result.scannedPaths)).toBe(true);
  expect(Array.isArray(result.warnings)).toBe(true);

  for (const warning of result.warnings) {
    expect(typeof warning).toBe('string');
  }

  for (const path of result.scannedPaths) {
    expect(typeof path).toBe('string');
  }
}

function assertTokenSessionStats(session: TokenSessionStats, expectedProvider: string): void {
  expect(session.provider).toBe(expectedProvider);
  expect(typeof session.sessionId).toBe('string');
  expect(session.sessionId.length).toBeGreaterThan(0);
  expect(typeof session.sourcePath).toBe('string');
  expect(session.lastUpdated).toBeInstanceOf(Date);
  expect(typeof session.messageCount).toBe('number');
  expect(session.messageCount).toBeGreaterThanOrEqual(0);
  expect(VALID_STATUSES).toContain(session.status);

  // tokenUsage field validation
  const u = session.tokenUsage;
  expect(u).toBeDefined();
  expect(typeof u.inputTokens).toBe('number');
  expect(typeof u.outputTokens).toBe('number');
  expect(typeof u.cacheCreationInputTokens).toBe('number');
  expect(typeof u.cacheReadInputTokens).toBe('number');
  expect(typeof u.estimatedCostUSD).toBe('number');
  expect(u.inputTokens).toBeGreaterThanOrEqual(0);
  expect(u.outputTokens).toBeGreaterThanOrEqual(0);
  expect(u.cacheCreationInputTokens).toBeGreaterThanOrEqual(0);
  expect(u.cacheReadInputTokens).toBeGreaterThanOrEqual(0);
  expect(u.estimatedCostUSD).toBeGreaterThanOrEqual(0);
}

// ─── Adapter instances ──────────────────────────────────────────

const adapters: { name: string; adapter: TokenReaderAdapter }[] = [
  { name: 'claude', adapter: createAdapter(ClaudeReader as unknown as ReaderModule, 'ClaudeTokenReader', 'claude') },
  { name: 'codex', adapter: createAdapter(CodexReader as unknown as ReaderModule, 'CodexTokenReader', 'codex') },
  { name: 'gemini', adapter: createAdapter(GeminiReader as unknown as ReaderModule, 'GeminiTokenReader', 'gemini') },
  { name: 'cursor', adapter: createAdapter(CursorReader as unknown as ReaderModule, 'CursorTokenReader', 'cursor') },
];

// ─── Timeouts ───────────────────────────────────────────────────

// Claude scans many JSONL session files, so it needs a generous timeout.
const SCAN_TIMEOUT = 30_000;

// ─── 1. Adapter conformance (always runs) ───────────────────────

describe('adapter conformance', () => {
  for (const { name, adapter } of adapters) {
    describe(name, () => {
      it('adapter.provider matches expected value', () => {
        expect(adapter.provider).toBe(name);
      });

      it('scan() returns a valid TokenScanResult', async () => {
        const result = await adapter.scan();
        assertTokenScanResult(result, name);
      }, SCAN_TIMEOUT);

      it('sessions conform to TokenSessionStats schema', async () => {
        const result = await adapter.scan();
        for (const session of result.sessions) {
          assertTokenSessionStats(session, name);
        }
      }, SCAN_TIMEOUT);
    });
  }
});

// ─── 2. Live scan (conditional on data directories) ─────────────

for (const { name, adapter } of adapters) {
  describe.runIf(hasDataDir(name))(`${name} live scan`, () => {
    it('scan() completes without throwing', async () => {
      const result = await adapter.scan();
      assertTokenScanResult(result, name);
    }, SCAN_TIMEOUT);

    it('sessions or warnings are present', async () => {
      const result = await adapter.scan();

      if (result.sessions.length > 0) {
        // Validate every session when data exists
        for (const session of result.sessions) {
          assertTokenSessionStats(session, name);
        }
      } else {
        // No sessions is acceptable, but warnings should explain why
        expect(result.warnings.length + result.scannedPaths.length).toBeGreaterThan(0);
      }
    }, SCAN_TIMEOUT);

    it('scannedPaths are non-empty strings', async () => {
      const result = await adapter.scan();
      expect(result.scannedPaths.length).toBeGreaterThan(0);
      for (const p of result.scannedPaths) {
        expect(p.length).toBeGreaterThan(0);
      }
    }, SCAN_TIMEOUT);
  });
}
