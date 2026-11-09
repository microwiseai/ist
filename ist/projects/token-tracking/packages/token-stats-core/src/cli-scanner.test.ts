/**
 * cli-scanner DIP boundary tests
 *
 * Validates that scanCliProvider and scanAllCliProviders delegate to the
 * reader registry without importing concrete reader packages or touching
 * user home directories.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TokenReaderAdapter, TokenScanResult } from '@ist/token-reader-types';
import {
  clearTokenReaders,
  registerTokenReader,
  registerTokenReaders,
} from './reader-registry.js';
import { scanCliProvider, scanAllCliProviders } from './cli-scanner.js';

// ── helpers ────────────────────────────────────────────────────────

function makeScanResult(provider: string, sessionCount = 0): TokenScanResult {
  return {
    provider,
    sessions: Array.from({ length: sessionCount }, (_, i) => ({
      provider,
      sessionId: `${provider}-sess-${i}`,
      sourcePath: `/fake/${provider}/${i}.jsonl`,
      lastUpdated: new Date('2026-01-01'),
      tokenUsage: {
        inputTokens: 200,
        outputTokens: 100,
        cacheCreationInputTokens: 20,
        cacheReadInputTokens: 10,
        estimatedCostUSD: 0.02,
      },
      messageCount: 2,
      status: 'ok' as const,
    })),
    scannedPaths: [`/fake/${provider}`],
    warnings: [],
  };
}

function fakeAdapter(provider: string, sessionCount = 1): TokenReaderAdapter {
  return {
    provider,
    scan: vi.fn().mockResolvedValue(makeScanResult(provider, sessionCount)),
  };
}

// ── tests ──────────────────────────────────────────────────────────

describe('cli-scanner', () => {
  beforeEach(() => {
    clearTokenReaders();
  });

  // ── scanCliProvider ──

  describe('scanCliProvider', () => {
    it('should delegate to the registered adapter for the given provider', async () => {
      const adapter = fakeAdapter('claude', 3);
      registerTokenReader(adapter);

      const result = await scanCliProvider('claude');

      expect(adapter.scan).toHaveBeenCalledOnce();
      expect(result.provider).toBe('claude');
      expect(result.sessions).toHaveLength(3);
    });

    it('should forward scan options to the adapter', async () => {
      const adapter = fakeAdapter('gemini');
      registerTokenReader(adapter);

      await scanCliProvider('gemini', { estimateText: true });

      expect(adapter.scan).toHaveBeenCalledWith({ estimateText: true });
    });

    it('should return empty result with warning when provider is not registered', async () => {
      const result = await scanCliProvider('cursor');

      expect(result.sessions).toEqual([]);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toMatch(/no token reader registered/i);
    });

    it('should not call adapters for other providers', async () => {
      const claude = fakeAdapter('claude');
      const codex = fakeAdapter('codex');
      registerTokenReaders([claude, codex]);

      await scanCliProvider('claude');

      expect(claude.scan).toHaveBeenCalledOnce();
      expect(codex.scan).not.toHaveBeenCalled();
    });
  });

  // ── scanAllCliProviders ──

  describe('scanAllCliProviders', () => {
    it('should scan all registered providers', async () => {
      registerTokenReaders([
        fakeAdapter('claude', 1),
        fakeAdapter('codex', 2),
        fakeAdapter('gemini', 0),
        fakeAdapter('cursor', 1),
      ]);

      const results = await scanAllCliProviders();

      expect(results).toHaveLength(4);
      const providers = results.map((r) => r.provider).sort();
      expect(providers).toEqual(['claude', 'codex', 'cursor', 'gemini']);
    });

    it('should return an empty array when no readers are registered', async () => {
      const results = await scanAllCliProviders();
      expect(results).toEqual([]);
    });

    it('should forward options to every adapter', async () => {
      const claude = fakeAdapter('claude');
      const codex = fakeAdapter('codex');
      registerTokenReaders([claude, codex]);

      await scanAllCliProviders({ estimateText: true });

      expect(claude.scan).toHaveBeenCalledWith({ estimateText: true });
      expect(codex.scan).toHaveBeenCalledWith({ estimateText: true });
    });

    it('should preserve per-provider session counts', async () => {
      registerTokenReaders([
        fakeAdapter('claude', 3),
        fakeAdapter('codex', 0),
      ]);

      const results = await scanAllCliProviders();
      const claudeResult = results.find((r) => r.provider === 'claude')!;
      const codexResult = results.find((r) => r.provider === 'codex')!;

      expect(claudeResult.sessions).toHaveLength(3);
      expect(codexResult.sessions).toHaveLength(0);
    });
  });
});
