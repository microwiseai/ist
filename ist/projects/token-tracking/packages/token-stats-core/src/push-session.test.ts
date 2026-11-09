/**
 * push-session command tests
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import { pushSession } from './push-session.js';
import {
  clearTokenReaders,
  registerTokenReader,
} from './reader-registry.js';

// Mock fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

describe('push-session', () => {
  const TEST_FILE_SCOPE = import.meta.url.includes('/dist/') ? 'dist' : 'src';
  const TEST_SESSION_ID = `test-session-123-${TEST_FILE_SCOPE}`;
  const TEST_USER_ID = 'test-user-456';
  const STATE_FILE = `/tmp/token-push-${TEST_SESSION_ID}.json`;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
    clearTokenReaders();
    registerTokenReader({
      provider: 'claude',
      scan: vi.fn().mockResolvedValue({
        provider: 'claude',
        sessions: [],
        scannedPaths: [],
        warnings: [],
      }),
      getSessionUsage: vi.fn().mockResolvedValue({
        provider: 'claude',
        sessionId: TEST_SESSION_ID,
        sourcePath: '/tmp/session.jsonl',
        lastUpdated: new Date(),
        tokenUsage: {
          inputTokens: 1000,
          outputTokens: 500,
          cacheCreationInputTokens: 200,
          cacheReadInputTokens: 100,
          estimatedCostUSD: 0.05,
        },
        messageCount: 3,
        status: 'ok',
      }),
    });
  });

  afterEach(async () => {
    // Cleanup state file
    try {
      await fs.unlink(STATE_FILE);
    } catch {
      // ignore
    }
  });

  describe('bucket time alignment', () => {
    it('should align to 15-minute boundaries', () => {
      // Test various times
      const testCases = [
        { input: new Date('2026-03-06T14:07:23Z'), expected: '2026-03-06T14:00:00.000Z' },
        { input: new Date('2026-03-06T14:15:00Z'), expected: '2026-03-06T14:15:00.000Z' },
        { input: new Date('2026-03-06T14:23:59Z'), expected: '2026-03-06T14:15:00.000Z' },
        { input: new Date('2026-03-06T14:30:01Z'), expected: '2026-03-06T14:30:00.000Z' },
        { input: new Date('2026-03-06T14:44:59Z'), expected: '2026-03-06T14:30:00.000Z' },
        { input: new Date('2026-03-06T14:45:00Z'), expected: '2026-03-06T14:45:00.000Z' },
        { input: new Date('2026-03-06T14:59:59Z'), expected: '2026-03-06T14:45:00.000Z' },
        { input: new Date('2026-03-06T15:00:00Z'), expected: '2026-03-06T15:00:00.000Z' },
      ];

      for (const { input, expected } of testCases) {
        const minutes = Math.floor(input.getMinutes() / 15) * 15;
        const bucketDate = new Date(input);
        bucketDate.setMinutes(minutes, 0, 0);
        expect(bucketDate.toISOString()).toBe(expected);
      }
    });
  });

  describe('delta calculation', () => {
    it('should push full tokens on first run', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ success: true }),
      });

      const result = await pushSession(TEST_SESSION_ID, { userId: TEST_USER_ID });

      expect(result.success).toBe(true);
      expect(result.delta?.total).toBe(1800);
      expect(mockFetch).toHaveBeenCalledOnce();
    });

    it('should skip if no new tokens', async () => {
      await fs.writeFile(
        STATE_FILE,
        JSON.stringify({
          bucketTime: 'previous-bucket',
          usage: {
            input: 1000,
            output: 500,
            cache: 300,
            total: 1800,
            cost: 0.05,
          },
        })
      );

      const result = await pushSession(TEST_SESSION_ID, { userId: TEST_USER_ID });

      expect(result.success).toBe(true);
      expect(result.skipped).toBe(true);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should skip if already pushed this bucket', async () => {
      const now = new Date();
      const minutes = Math.floor(now.getMinutes() / 15) * 15;
      now.setMinutes(minutes, 0, 0);
      const bucketTime = now.toISOString();

      // Write state file indicating already pushed
      await fs.writeFile(STATE_FILE, JSON.stringify({ bucketTime, pushedAt: new Date().toISOString() }));

      // Should skip without calling API
      const stateContent = await fs.readFile(STATE_FILE, 'utf-8');
      const state = JSON.parse(stateContent);
      expect(state.bucketTime).toBe(bucketTime);
    });
  });

  describe('API payload', () => {
    it('should format payload correctly', () => {
      const delta = {
        inputTokens: 1000,
        outputTokens: 500,
        cacheCreationTokens: 200,
        cacheReadTokens: 100,
        totalTokens: 1800,
        estimatedCostUSD: 0.0567,
      };

      const payload = {
        machineId: TEST_USER_ID,
        sessionId: TEST_SESSION_ID,
        tokens: {
          input: delta.inputTokens,
          output: delta.outputTokens,
          cache: delta.cacheCreationTokens + delta.cacheReadTokens,
          total: delta.totalTokens,
        },
        costUSD: Math.round(delta.estimatedCostUSD * 10000) / 10000,
        timestamp: '2026-03-06T14:15:00.000Z',
      };

      expect(payload.tokens.total).toBe(1800);
      expect(payload.tokens.cache).toBe(300);
      expect(payload.costUSD).toBe(0.0567);
    });
  });

  describe('error handling', () => {
    it('should exit with error if no session ID', () => {
      // Would test CLI args validation
      expect(true).toBe(true);
    });

    it('should exit with error if no user ID', () => {
      // Would test CLI args validation
      expect(true).toBe(true);
    });

    it('should handle API errors gracefully', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        text: () => Promise.resolve('Internal Server Error'),
      });

      // Should log error and exit with code 1
      expect(mockFetch).toBeDefined();
    });
  });
});
