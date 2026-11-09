import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { estimateTokensFromText } from '@ist/token-estimator';

const execFileAsync = promisify(execFile);

export type CliProvider = 'cursor';

export interface ScanCursorOptions {
  estimateText?: boolean;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  estimatedCostUSD: number;
}

export interface CliSessionTokenStats {
  provider: CliProvider;
  sessionId: string;
  sourcePath: string;
  startTime?: Date;
  lastUpdated: Date;
  model?: string;
  tokenUsage: TokenUsage;
  messageCount: number;
  status: 'ok' | 'partial' | 'estimated' | 'unsupported';
  note?: string;
}

export interface CliScanResult {
  provider: CliProvider;
  sessions: CliSessionTokenStats[];
  scannedPaths: string[];
  warnings: string[];
}

export async function scanCursorCli(
  options: ScanCursorOptions = {}
): Promise<CliScanResult> {
  const cursorDir = join(homedir(), '.cursor');
  const aiTrackingDb = join(cursorDir, 'ai-tracking', 'ai-code-tracking.db');
  const chatsDir = join(cursorDir, 'chats');
  const scannedPaths = [aiTrackingDb, chatsDir].filter(existsSync);
  const warnings: string[] = [];
  const sessions: CliSessionTokenStats[] = [];

  if (existsSync(aiTrackingDb)) {
    try {
      const rows = await sqliteRows(
        aiTrackingDb,
        'select conversationId, model, count(*), max(createdAt) from ai_code_hashes group by conversationId, model order by max(createdAt) desc limit 200;'
      );
      for (const [conversationId, model, count, maxCreatedAt] of rows) {
        const stats = createCliSession(
          'cursor',
          conversationId || 'unknown',
          aiTrackingDb,
          unixMillisToDate(maxCreatedAt),
          model
        );
        stats.messageCount = Number(count) || 0;
        stats.status = 'unsupported';
        stats.note =
          'Cursor ai-code-tracking.db stores AI code attribution, but no token usage columns were detected.';
        sessions.push(stats);
      }

      if (options.estimateText) {
        const contentRows = await sqliteRows(
          aiTrackingDb,
          'select conversationId, model, substr(group_concat(content, char(10)), 1, 20000), count(*), max(createdAt) from tracked_file_content group by conversationId, model order by max(createdAt) desc limit 200;'
        );
        for (const [conversationId, model, content, count, maxCreatedAt] of contentRows) {
          const estimate = estimateTokensFromText(content ?? '');
          const stats = createCliSession(
            'cursor',
            conversationId || 'unknown',
            aiTrackingDb,
            unixMillisToDate(maxCreatedAt),
            model
          );
          stats.tokenUsage.outputTokens = estimate.tokens;
          stats.messageCount = Number(count) || 0;
          stats.status = 'estimated';
          stats.note = `Estimated from Cursor tracked AI file content (${estimate.method}).`;
          sessions.push(stats);
        }
      }
    } catch (err) {
      warnings.push(`Failed to inspect Cursor ai-code-tracking.db: ${formatError(err)}`);
    }
  }

  if (existsSync(chatsDir)) {
    warnings.push(
      'Cursor chat store.db files were found but not dumped by default; local token fields are not documented and full DB scans can be expensive.'
    );
  }

  if (sessions.length === 0 && scannedPaths.length > 0) {
    sessions.push({
      ...createCliSession('cursor', 'local-cursor-logs', scannedPaths[0]),
      status: 'unsupported',
      note:
        'Cursor local logs/databases were found, but token usage was not exposed in the inspected local files.',
    });
  }

  return {
    provider: 'cursor',
    scannedPaths,
    warnings,
    sessions: sortCliSessions(sessions),
  };
}

async function sqliteRows(dbPath: string, sql: string): Promise<string[][]> {
  const { stdout } = await execFileAsync('sqlite3', ['-separator', '\t', dbPath, sql], {
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => line.split('\t'));
}

function createCliSession(
  provider: CliProvider,
  sessionId: string,
  sourcePath: string,
  startTime?: Date,
  model?: string
): CliSessionTokenStats {
  return {
    provider,
    sessionId,
    sourcePath,
    startTime,
    lastUpdated: startTime ?? new Date(0),
    model,
    tokenUsage: createEmptyTokenUsage(),
    messageCount: 0,
    status: 'partial',
  };
}

function createEmptyTokenUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    estimatedCostUSD: 0,
  };
}

function sortCliSessions(sessions: CliSessionTokenStats[]): CliSessionTokenStats[] {
  return sessions.sort(
    (a, b) => b.lastUpdated.getTime() - a.lastUpdated.getTime()
  );
}

function unixMillisToDate(value?: string): Date | undefined {
  const millis = Number(value);
  return Number.isFinite(millis) && millis > 0 ? new Date(millis) : undefined;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
