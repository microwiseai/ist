/**
 * gemini-token-reader unit tests
 *
 * Validates token mapping logic and scan result structure
 * without touching the filesystem.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock node:fs and node:fs/promises before importing the module
vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => false),
}));

vi.mock('node:fs/promises', () => ({
  readdir: vi.fn().mockResolvedValue([]),
  readFile: vi.fn().mockResolvedValue(''),
  stat: vi.fn().mockRejectedValue(new Error('not found')),
}));

vi.mock('node:os', () => ({
  homedir: vi.fn(() => '/fake/home'),
}));

import { existsSync } from 'node:fs';
import { readFile, stat, readdir } from 'node:fs/promises';
import { GeminiTokenReader, scanGeminiCli } from './index.js';
import type { TokenUsage } from './index.js';

// ── helpers ────────────────────────────────────────────────────────

/** Directly test the addGeminiTokens logic by importing it indirectly via scan */
function createEmptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    estimatedCostUSD: 0,
  };
}

function makeJsonlContent(entries: Record<string, unknown>[]): string {
  return entries.map((e) => JSON.stringify(e)).join('\n');
}

// ── tests ──────────────────────────────────────────────────────────

describe('gemini-token-reader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ── GeminiTokenReader class ──

  describe('GeminiTokenReader', () => {
    it('should have provider set to "gemini"', () => {
      const reader = new GeminiTokenReader();
      expect(reader.provider).toBe('gemini');
    });

    it('scan() should return a CliScanResult with correct structure', async () => {
      const reader = new GeminiTokenReader();
      const result = await reader.scan();

      expect(result).toHaveProperty('provider', 'gemini');
      expect(result).toHaveProperty('sessions');
      expect(result).toHaveProperty('scannedPaths');
      expect(result).toHaveProperty('warnings');
      expect(Array.isArray(result.sessions)).toBe(true);
      expect(Array.isArray(result.scannedPaths)).toBe(true);
      expect(Array.isArray(result.warnings)).toBe(true);
    });
  });

  // ── scanGeminiCli ──

  describe('scanGeminiCli', () => {
    it('should return empty sessions when no directories exist', async () => {
      vi.mocked(existsSync).mockReturnValue(false);

      const result = await scanGeminiCli();

      expect(result.provider).toBe('gemini');
      expect(result.sessions).toEqual([]);
      expect(result.scannedPaths).toEqual([]);
    });

    it('should scan .jsonl files and parse entries with tokens', async () => {
      // existsSync: true for gemini dirs
      vi.mocked(existsSync).mockReturnValue(true);

      // stat: return directory for root, file for session file
      const mockStat = vi.mocked(stat);
      mockStat
        .mockResolvedValueOnce({ isFile: () => false, isDirectory: () => true } as any) // root dir
        .mockResolvedValueOnce({ isFile: () => false, isDirectory: () => true } as any) // chats subdir
        .mockResolvedValueOnce({
          isFile: () => true,
          isDirectory: () => false,
        } as any); // session file

      // readdir: simulate chats/session-abc.jsonl
      vi.mocked(readdir)
        .mockResolvedValueOnce(['chats'] as any)
        .mockResolvedValueOnce(['session-abc.jsonl'] as any);

      // readFile: return JSONL with token data
      const jsonl = makeJsonlContent([
        {
          timestamp: '2026-01-15T10:00:00Z',
          model: 'gemini-2.5-pro',
          tokens: { input: 100, output: 50, cached: 10, thoughts: 30, tool: 20 },
        },
        {
          timestamp: '2026-01-15T10:01:00Z',
          model: 'gemini-2.5-pro',
          tokens: { input: 200, output: 80, cached: 5 },
        },
      ]);
      vi.mocked(readFile).mockResolvedValue(jsonl);

      const result = await scanGeminiCli();

      expect(result.sessions).toHaveLength(1);
      const session = result.sessions[0];
      expect(session.provider).toBe('gemini');
      expect(session.sessionId).toBe('abc');
      expect(session.model).toBe('gemini-2.5-pro');
      expect(session.messageCount).toBe(2);
      expect(session.status).toBe('ok');
    });

    it('should add warnings when file parsing fails', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      vi.mocked(stat)
        .mockResolvedValueOnce({ isFile: () => false, isDirectory: () => true } as any)
        .mockResolvedValueOnce({ isFile: () => false, isDirectory: () => true } as any)
        .mockResolvedValueOnce({ isFile: () => true, isDirectory: () => false } as any);

      vi.mocked(readdir)
        .mockResolvedValueOnce(['chats'] as any)
        .mockResolvedValueOnce(['session-bad.jsonl'] as any);

      vi.mocked(readFile).mockResolvedValue('not valid json');

      const result = await scanGeminiCli();

      expect(result.warnings.length).toBeGreaterThan(0);
      expect(result.warnings[0]).toContain('Failed to parse');
    });
  });

  // ── addGeminiTokens (tested indirectly via scan) ──

  describe('addGeminiTokens mapping', () => {
    it('should map thoughts and tool tokens to inputTokens, NOT cacheCreation', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      vi.mocked(stat)
        .mockResolvedValueOnce({ isFile: () => false, isDirectory: () => true } as any)
        .mockResolvedValueOnce({ isFile: () => false, isDirectory: () => true } as any)
        .mockResolvedValueOnce({ isFile: () => true, isDirectory: () => false } as any);

      vi.mocked(readdir)
        .mockResolvedValueOnce(['chats'] as any)
        .mockResolvedValueOnce(['session-tok.jsonl'] as any);

      const jsonl = makeJsonlContent([
        {
          timestamp: '2026-01-15T10:00:00Z',
          tokens: { input: 100, output: 50, cached: 10, thoughts: 30, tool: 20 },
        },
      ]);
      vi.mocked(readFile).mockResolvedValue(jsonl);

      const result = await scanGeminiCli();

      expect(result.sessions).toHaveLength(1);
      const usage = result.sessions[0].tokenUsage;

      // input(100) + thoughts(30) + tool(20) = 150
      expect(usage.inputTokens).toBe(150);
      expect(usage.outputTokens).toBe(50);
      expect(usage.cacheReadInputTokens).toBe(10);
      // thoughts and tool should NOT go to cacheCreation
      expect(usage.cacheCreationInputTokens).toBe(0);
    });

    it('should handle entries with missing token fields gracefully', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      vi.mocked(stat)
        .mockResolvedValueOnce({ isFile: () => false, isDirectory: () => true } as any)
        .mockResolvedValueOnce({ isFile: () => false, isDirectory: () => true } as any)
        .mockResolvedValueOnce({ isFile: () => true, isDirectory: () => false } as any);

      vi.mocked(readdir)
        .mockResolvedValueOnce(['chats'] as any)
        .mockResolvedValueOnce(['session-sparse.jsonl'] as any);

      const jsonl = makeJsonlContent([
        { timestamp: '2026-01-15T10:00:00Z', tokens: { input: 50 } },
      ]);
      vi.mocked(readFile).mockResolvedValue(jsonl);

      const result = await scanGeminiCli();

      const usage = result.sessions[0].tokenUsage;
      expect(usage.inputTokens).toBe(50);
      expect(usage.outputTokens).toBe(0);
      expect(usage.cacheReadInputTokens).toBe(0);
      expect(usage.cacheCreationInputTokens).toBe(0);
    });

    it('should skip entries without tokens field', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      vi.mocked(stat)
        .mockResolvedValueOnce({ isFile: () => false, isDirectory: () => true } as any)
        .mockResolvedValueOnce({ isFile: () => false, isDirectory: () => true } as any)
        .mockResolvedValueOnce({ isFile: () => true, isDirectory: () => false } as any);

      vi.mocked(readdir)
        .mockResolvedValueOnce(['chats'] as any)
        .mockResolvedValueOnce(['session-noop.jsonl'] as any);

      const jsonl = makeJsonlContent([
        { timestamp: '2026-01-15T10:00:00Z', type: 'info' },
        { timestamp: '2026-01-15T10:01:00Z', tokens: { input: 10, output: 5 } },
      ]);
      vi.mocked(readFile).mockResolvedValue(jsonl);

      const result = await scanGeminiCli();

      expect(result.sessions).toHaveLength(1);
      // Only 1 message counted (the one with tokens)
      expect(result.sessions[0].messageCount).toBe(1);
      expect(result.sessions[0].tokenUsage.inputTokens).toBe(10);
    });
  });
});
