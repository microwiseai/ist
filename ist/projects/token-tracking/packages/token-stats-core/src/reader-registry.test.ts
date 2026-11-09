/**
 * reader-registry DIP boundary tests
 *
 * Validates that the registry works purely through the TokenReaderAdapter
 * contract. No concrete reader packages are imported.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TokenReaderAdapter, TokenScanResult } from '@ist/token-reader-types';
import {
  registerTokenReader,
  registerTokenReaders,
  clearTokenReaders,
  getRegisteredTokenReader,
  listRegisteredTokenReaders,
  scanRegisteredTokenProvider,
  scanRegisteredTokenReaders,
} from './reader-registry.js';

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
        inputTokens: 100,
        outputTokens: 50,
        cacheCreationInputTokens: 10,
        cacheReadInputTokens: 5,
        estimatedCostUSD: 0.01,
      },
      messageCount: 1,
      status: 'ok' as const,
    })),
    scannedPaths: [`/fake/${provider}`],
    warnings: [],
  };
}

function fakeAdapter(
  provider: string,
  opts: { sessionCount?: number; hasGetSessionUsage?: boolean } = {}
): TokenReaderAdapter {
  const { sessionCount = 1, hasGetSessionUsage = false } = opts;
  const adapter: TokenReaderAdapter = {
    provider,
    scan: vi.fn().mockResolvedValue(makeScanResult(provider, sessionCount)),
  };
  if (hasGetSessionUsage) {
    adapter.getSessionUsage = vi.fn().mockResolvedValue(
      makeScanResult(provider, 1).sessions[0] ?? null
    );
  }
  return adapter;
}

// ── tests ──────────────────────────────────────────────────────────

describe('reader-registry', () => {
  beforeEach(() => {
    clearTokenReaders();
  });

  // ── registerTokenReader / getRegisteredTokenReader ──

  describe('registerTokenReader', () => {
    it('should register and retrieve a reader by provider', () => {
      const adapter = fakeAdapter('claude');
      registerTokenReader(adapter);

      expect(getRegisteredTokenReader('claude')).toBe(adapter);
    });

    it('should overwrite a previously registered reader for the same provider', () => {
      const first = fakeAdapter('claude');
      const second = fakeAdapter('claude');
      registerTokenReader(first);
      registerTokenReader(second);

      expect(getRegisteredTokenReader('claude')).toBe(second);
    });

    it('should return undefined for an unregistered provider', () => {
      expect(getRegisteredTokenReader('nonexistent')).toBeUndefined();
    });
  });

  // ── registerTokenReaders (batch) ──

  describe('registerTokenReaders', () => {
    it('should register multiple readers at once', () => {
      const adapters = [fakeAdapter('claude'), fakeAdapter('codex'), fakeAdapter('gemini')];
      registerTokenReaders(adapters);

      expect(listRegisteredTokenReaders()).toHaveLength(3);
      expect(getRegisteredTokenReader('claude')).toBe(adapters[0]);
      expect(getRegisteredTokenReader('codex')).toBe(adapters[1]);
      expect(getRegisteredTokenReader('gemini')).toBe(adapters[2]);
    });

    it('should handle an empty array without error', () => {
      registerTokenReaders([]);
      expect(listRegisteredTokenReaders()).toHaveLength(0);
    });
  });

  // ── clearTokenReaders ──

  describe('clearTokenReaders', () => {
    it('should remove all registered readers', () => {
      registerTokenReaders([fakeAdapter('claude'), fakeAdapter('codex')]);
      expect(listRegisteredTokenReaders()).toHaveLength(2);

      clearTokenReaders();
      expect(listRegisteredTokenReaders()).toHaveLength(0);
      expect(getRegisteredTokenReader('claude')).toBeUndefined();
    });

    it('should be safe to call when already empty', () => {
      clearTokenReaders();
      expect(listRegisteredTokenReaders()).toHaveLength(0);
    });
  });

  // ── listRegisteredTokenReaders ──

  describe('listRegisteredTokenReaders', () => {
    it('should return all registered adapters', () => {
      const a = fakeAdapter('claude');
      const b = fakeAdapter('cursor');
      registerTokenReaders([a, b]);

      const list = listRegisteredTokenReaders();
      expect(list).toContain(a);
      expect(list).toContain(b);
    });

    it('should return an empty array when none registered', () => {
      expect(listRegisteredTokenReaders()).toEqual([]);
    });
  });

  // ── scanRegisteredTokenProvider ──

  describe('scanRegisteredTokenProvider', () => {
    it('should delegate to the registered adapter scan()', async () => {
      const adapter = fakeAdapter('gemini', { sessionCount: 2 });
      registerTokenReader(adapter);

      const result = await scanRegisteredTokenProvider('gemini');

      expect(adapter.scan).toHaveBeenCalledOnce();
      expect(result.provider).toBe('gemini');
      expect(result.sessions).toHaveLength(2);
    });

    it('should forward options to the adapter', async () => {
      const adapter = fakeAdapter('codex');
      registerTokenReader(adapter);

      await scanRegisteredTokenProvider('codex', { estimateText: true });

      expect(adapter.scan).toHaveBeenCalledWith({ estimateText: true });
    });

    it('should return empty result with warning for missing provider', async () => {
      const result = await scanRegisteredTokenProvider('nonexistent');

      expect(result.provider).toBe('nonexistent');
      expect(result.sessions).toEqual([]);
      expect(result.scannedPaths).toEqual([]);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toMatch(/no token reader registered/i);
    });
  });

  // ── scanRegisteredTokenReaders ──

  describe('scanRegisteredTokenReaders', () => {
    it('should scan all registered readers and return results', async () => {
      registerTokenReaders([
        fakeAdapter('claude', { sessionCount: 1 }),
        fakeAdapter('codex', { sessionCount: 2 }),
        fakeAdapter('cursor', { sessionCount: 0 }),
      ]);

      const results = await scanRegisteredTokenReaders();

      expect(results).toHaveLength(3);
      const providers = results.map((r) => r.provider).sort();
      expect(providers).toEqual(['claude', 'codex', 'cursor']);
    });

    it('should return an empty array when no readers registered', async () => {
      const results = await scanRegisteredTokenReaders();
      expect(results).toEqual([]);
    });

    it('should forward options to every adapter', async () => {
      const a = fakeAdapter('claude');
      const b = fakeAdapter('gemini');
      registerTokenReaders([a, b]);

      await scanRegisteredTokenReaders({ estimateText: true });

      expect(a.scan).toHaveBeenCalledWith({ estimateText: true });
      expect(b.scan).toHaveBeenCalledWith({ estimateText: true });
    });
  });

  // ── getSessionUsage optional method ──

  describe('getSessionUsage (optional adapter method)', () => {
    it('should be callable when the adapter provides it', async () => {
      const adapter = fakeAdapter('claude', { hasGetSessionUsage: true });
      registerTokenReader(adapter);

      const reader = getRegisteredTokenReader('claude');
      expect(reader?.getSessionUsage).toBeDefined();

      const usage = await reader!.getSessionUsage!('test-id');
      expect(usage).not.toBeNull();
      expect(usage?.provider).toBe('claude');
    });

    it('should be undefined when the adapter omits it', () => {
      const adapter = fakeAdapter('codex', { hasGetSessionUsage: false });
      registerTokenReader(adapter);

      const reader = getRegisteredTokenReader('codex');
      expect(reader?.getSessionUsage).toBeUndefined();
    });
  });
});
