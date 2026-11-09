import * as ClaudeReader from '@ist/claude-token-reader';
import * as CodexReader from '@ist/codex-token-reader';
import * as CursorReader from '@ist/cursor-token-reader';
import * as GeminiReader from '@ist/gemini-token-reader';
import type {
  TokenReaderAdapter,
  TokenScanOptions,
  TokenScanResult,
  TokenSessionStats,
  TokenUsage,
} from '@ist/token-reader-types';
import { registerTokenReaders } from './reader-registry.js';

type ReaderCtor = new () => TokenReaderAdapter;

let registered = false;

export function registerDefaultTokenReaders(): void {
  if (registered) return;

  registerTokenReaders([
    createClaudeReader(),
    createCodexReader(),
    createGeminiReader(),
    createCursorReader(),
  ]);
  registered = true;
}

function createClaudeReader(): TokenReaderAdapter {
  const reader = ClaudeReader as typeof ClaudeReader & {
    ClaudeTokenReader?: ReaderCtor;
  };
  if (reader.ClaudeTokenReader) return new reader.ClaudeTokenReader();

  return {
    provider: 'claude',
    async scan(_options: TokenScanOptions = {}): Promise<TokenScanResult> {
      const warnings: string[] = [];
      const scannedPaths = [ClaudeReader.getClaudeProjectsDir()];
      const sessions: TokenSessionStats[] = [];

      try {
        const files = await ClaudeReader.listAllSessions();
        for (const file of files) {
          try {
            const usage = await ClaudeReader.getTokenUsageFromFile(file.filePath);
            sessions.push(toClaudeSessionStats(usage, file.filePath, file.lastModified));
          } catch (err) {
            warnings.push(`Failed to read ${file.filePath}: ${formatError(err)}`);
          }
        }
      } catch (err) {
        warnings.push(`Failed to scan Claude sessions: ${formatError(err)}`);
      }

      return { provider: 'claude', sessions, scannedPaths, warnings };
    },
    async getSessionUsage(sessionId: string): Promise<TokenSessionStats | null> {
      const usage = await ClaudeReader.getSessionTokenUsage(sessionId);
      if (!usage) return null;
      const sourcePath = (await ClaudeReader.findSessionFile(sessionId)) ?? '';
      return toClaudeSessionStats(usage, sourcePath);
    },
  };
}

function createCodexReader(): TokenReaderAdapter {
  const reader = CodexReader as typeof CodexReader & {
    CodexTokenReader?: ReaderCtor;
  };
  if (reader.CodexTokenReader) return new reader.CodexTokenReader();

  return {
    provider: 'codex',
    scan: (options: TokenScanOptions = {}) =>
      CodexReader.scanCodexCli(options) as Promise<TokenScanResult>,
  };
}

function createGeminiReader(): TokenReaderAdapter {
  const reader = GeminiReader as typeof GeminiReader & {
    GeminiTokenReader?: ReaderCtor;
  };
  if (reader.GeminiTokenReader) return new reader.GeminiTokenReader();

  return {
    provider: 'gemini',
    scan: (_options: TokenScanOptions = {}) =>
      GeminiReader.scanGeminiCli() as Promise<TokenScanResult>,
  };
}

function createCursorReader(): TokenReaderAdapter {
  const reader = CursorReader as typeof CursorReader & {
    CursorTokenReader?: ReaderCtor;
  };
  if (reader.CursorTokenReader) return new reader.CursorTokenReader();

  return {
    provider: 'cursor',
    scan: (options: TokenScanOptions = {}) =>
      CursorReader.scanCursorCli(options) as Promise<TokenScanResult>,
  };
}

function toClaudeSessionStats(
  usage: ClaudeReader.TokenUsage,
  sourcePath: string,
  fallbackUpdated?: Date
): TokenSessionStats {
  return {
    provider: 'claude',
    sessionId: usage.sessionId,
    sourcePath,
    lastUpdated: usage.lastUpdated ?? fallbackUpdated ?? new Date(0),
    model: usage.model,
    tokenUsage: normalizeClaudeUsage(usage),
    messageCount: usage.messageCount,
    status: 'ok',
  };
}

function normalizeClaudeUsage(usage: ClaudeReader.TokenUsage): TokenUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheCreationInputTokens: usage.cacheCreationTokens,
    cacheReadInputTokens: usage.cacheReadTokens,
    estimatedCostUSD: usage.estimatedCostUSD,
  };
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
