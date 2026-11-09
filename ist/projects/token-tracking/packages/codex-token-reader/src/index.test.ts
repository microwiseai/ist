/**
 * codex-token-reader unit tests
 *
 * Validates token extraction, status logic, and scan result structure
 * with sqlite and filesystem access fully mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock child_process (sqlite3 calls)
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => false),
}));

vi.mock('node:os', () => ({
  homedir: vi.fn(() => '/fake/home'),
}));

vi.mock('@ist/token-estimator', () => ({
  estimateTokensFromText: vi.fn((text: string) => ({
    tokens: Math.ceil(text.length / 4),
    method: 'char-ratio',
  })),
}));

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { CodexTokenReader, scanCodexCli } from './index.js';

// ── helpers ────────────────────────────────────────────────────────

/**
 * Mock execFile to return tab-separated rows for sqlite3 queries.
 * Each call consumes one entry from the queue.
 */
function mockSqliteResults(results: string[][]) {
  const stdout = results.map((row) => row.join('\t')).join('\n');
  vi.mocked(execFile).mockImplementation(
    (_cmd: any, _args: any, _opts: any, callback?: any) => {
      if (typeof _opts === 'function') {
        callback = _opts;
      }
      if (callback) {
        callback(null, { stdout, stderr: '' });
      }
      return {} as any;
    }
  );
}

function mockSqliteSequence(resultSets: string[][][]) {
  let callIndex = 0;
  vi.mocked(execFile).mockImplementation(
    (_cmd: any, _args: any, _opts: any, callback?: any) => {
      if (typeof _opts === 'function') {
        callback = _opts;
      }
      const rows = resultSets[callIndex] ?? [];
      callIndex++;
      const stdout = rows.map((row) => row.join('\t')).join('\n');
      if (callback) {
        callback(null, { stdout, stderr: '' });
      }
      return {} as any;
    }
  );
}

// ── tests ──────────────────────────────────────────────────────────

describe('codex-token-reader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ── CodexTokenReader class ──

  describe('CodexTokenReader', () => {
    it('should have provider set to "codex"', () => {
      const reader = new CodexTokenReader();
      expect(reader.provider).toBe('codex');
    });

    it('scan() should return a CliScanResult with correct structure', async () => {
      vi.mocked(existsSync).mockReturnValue(false);

      const reader = new CodexTokenReader();
      const result = await reader.scan();

      expect(result).toHaveProperty('provider', 'codex');
      expect(result).toHaveProperty('sessions');
      expect(result).toHaveProperty('scannedPaths');
      expect(result).toHaveProperty('warnings');
      expect(Array.isArray(result.sessions)).toBe(true);
    });
  });

  // ── scanCodexCli ──

  describe('scanCodexCli', () => {
    it('should return warning when no db files exist', async () => {
      vi.mocked(existsSync).mockReturnValue(false);

      const result = await scanCodexCli();

      expect(result.provider).toBe('codex');
      expect(result.sessions).toEqual([]);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain('not found');
    });

    it('should return status="partial" when tokens_used is present', async () => {
      // existsSync: state_5.sqlite exists, logs_2 may not
      vi.mocked(existsSync).mockImplementation((path: any) => {
        if (String(path).includes('state_5.sqlite')) return true;
        return false;
      });

      // state_5.sqlite query returns a thread with tokens_used > 0
      const now = Date.now();
      mockSqliteResults([
        ['thread-123', 'o3-mini', '5000', String(now - 60000), String(now)],
      ]);

      const result = await scanCodexCli();

      expect(result.sessions).toHaveLength(1);
      const session = result.sessions[0];
      expect(session.sessionId).toBe('thread-123');
      expect(session.model).toBe('o3-mini');
      expect(session.status).toBe('partial');
      expect(session.tokenUsage.inputTokens).toBe(5000);
      expect(session.note).toContain('tokens_used');
    });

    it('should return status="unsupported" when tokens_used is 0', async () => {
      vi.mocked(existsSync).mockImplementation((path: any) => {
        if (String(path).includes('state_5.sqlite')) return true;
        return false;
      });

      const now = Date.now();
      mockSqliteResults([
        ['thread-empty', 'o3-mini', '0', String(now - 60000), String(now)],
      ]);

      const result = await scanCodexCli();

      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0].status).toBe('unsupported');
      expect(result.sessions[0].tokenUsage.inputTokens).toBe(0);
    });

    it('should merge state_5 and logs_2 data for the same thread', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      const now = Date.now();
      mockSqliteSequence([
        // state_5 query: thread with tokens_used
        [['thread-abc', 'o3-mini', '3000', String(now - 60000), String(now)]],
        // logs_2 grouped query
        [['thread-abc', String(now / 1000 - 60), String(now / 1000), '10']],
        // logs_2 token-like body query
        [['thread-abc', '"input_tokens": 1500, "output_tokens": 800']],
      ]);

      const result = await scanCodexCli();

      // Should have merged into 1 session
      expect(result.sessions).toHaveLength(1);
      const session = result.sessions[0];
      expect(session.sessionId).toBe('thread-abc');
      expect(session.messageCount).toBe(10);
    });

    it('should handle sqlite errors gracefully with warning', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      vi.mocked(execFile).mockImplementation(
        (_cmd: any, _args: any, _opts: any, callback?: any) => {
          if (typeof _opts === 'function') callback = _opts;
          if (callback) callback(new Error('sqlite3 not found'), { stdout: '', stderr: '' });
          return {} as any;
        }
      );

      const result = await scanCodexCli();

      expect(result.warnings.length).toBeGreaterThan(0);
      expect(result.warnings[0]).toContain('Failed to inspect Codex');
    });
  });
});
