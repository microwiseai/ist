import type {
  TokenReaderAdapter,
  TokenScanOptions,
  TokenScanResult,
  TokenSessionStats,
  TokenUsage as NormalizedTokenUsage,
} from '@ist/token-reader-types';
import {
  findSessionFile,
  getClaudeProjectsDir,
  getSessionTokenUsage,
  getTokenUsageFromFile,
  listAllSessions,
} from './session-reader.js';
import type { TokenUsage } from './types.js';

export class ClaudeTokenReader implements TokenReaderAdapter {
  readonly provider = 'claude' as const;

  async scan(_options: TokenScanOptions = {}): Promise<TokenScanResult> {
    const warnings: string[] = [];
    const scannedPaths = [getClaudeProjectsDir()];
    const sessions: TokenSessionStats[] = [];

    try {
      const files = await listAllSessions();

      for (const file of files) {
        try {
          const usage = await getTokenUsageFromFile(file.filePath);
          sessions.push(toTokenSessionStats(usage, file.filePath, file.lastModified));
        } catch (err) {
          warnings.push(`Failed to read ${file.filePath}: ${formatError(err)}`);
        }
      }
    } catch (err) {
      warnings.push(`Failed to scan Claude sessions: ${formatError(err)}`);
    }

    return { provider: 'claude', sessions, scannedPaths, warnings };
  }

  async getSessionUsage(sessionId: string): Promise<TokenSessionStats | null> {
    try {
      const usage = await getSessionTokenUsage(sessionId);
      if (!usage) return null;

      const filePath = await findSessionFile(sessionId);
      return toTokenSessionStats(usage, filePath ?? getClaudeProjectsDir());
    } catch (err) {
      throw new Error(`Failed to get session usage for ${sessionId}: ${formatError(err)}`);
    }
  }
}

function toTokenSessionStats(
  usage: TokenUsage,
  sourcePath: string,
  fallbackUpdated?: Date
): TokenSessionStats {
  return {
    provider: 'claude',
    sessionId: usage.sessionId,
    sourcePath,
    lastUpdated: usage.lastUpdated ?? fallbackUpdated ?? new Date(0),
    model: usage.model,
    tokenUsage: normalizeTokenUsage(usage),
    messageCount: usage.messageCount,
    status: 'ok',
  };
}

function normalizeTokenUsage(usage: TokenUsage): NormalizedTokenUsage {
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
