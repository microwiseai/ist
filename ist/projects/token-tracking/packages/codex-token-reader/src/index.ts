import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { estimateTokensFromText } from '@ist/token-estimator';
import type {
  TokenReaderAdapter,
  TokenScanOptions,
  UsageBucket,
} from '@ist/token-reader-types';

const execFileAsync = promisify(execFile);

export type CliProvider = 'codex';

export interface ScanCodexOptions {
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

export class CodexTokenReader implements TokenReaderAdapter {
  readonly provider = 'codex' as const;

  scan(options: TokenScanOptions = {}): Promise<CliScanResult> {
    return scanCodexCli(options);
  }
}

export async function scanCodexCli(
  options: ScanCodexOptions = {}
): Promise<CliScanResult> {
  const codexDir = join(homedir(), '.codex');
  const dbPath = join(codexDir, 'logs_2.sqlite');
  const stateDbPath = join(codexDir, 'state_5.sqlite');
  const scannedPaths = [dbPath, stateDbPath, join(codexDir, 'history.jsonl')].filter(existsSync);
  const warnings: string[] = [];
  const sessions = new Map<string, CliSessionTokenStats>();

  if (!existsSync(dbPath) && !existsSync(stateDbPath)) {
    warnings.push('Codex logs_2.sqlite and state_5.sqlite were not found.');
    return { provider: 'codex', sessions: [], scannedPaths, warnings };
  }

  try {
    if (existsSync(stateDbPath)) {
      const stateRows = await sqliteRows(
        stateDbPath,
        'select id, model, tokens_used, created_at_ms, updated_at_ms from threads order by updated_at_ms desc limit 500;'
      );
      for (const [threadId, model, tokensUsed, createdAtMs, updatedAtMs] of stateRows) {
        const stats = createCliSession(
          'codex',
          threadId || 'unknown',
          stateDbPath,
          unixMillisToDate(createdAtMs),
          model
        );
        stats.lastUpdated = unixMillisToDate(updatedAtMs) ?? stats.lastUpdated;
        stats.tokenUsage.inputTokens = Number(tokensUsed) || 0;
        stats.messageCount = 0;
        stats.status = stats.tokenUsage.inputTokens > 0 ? 'partial' : 'unsupported';
        stats.note =
          stats.status === 'partial'
            ? 'Read Codex state_5.sqlite threads.tokens_used (aggregate only, no input/output breakdown).'
            : 'Codex thread found, but tokens_used was empty.';
        sessions.set(stats.sessionId, stats);
      }
    }

    if (existsSync(dbPath)) {
      const sql = [
        'select coalesce(thread_id, process_uuid, "unknown"),',
        'min(ts), max(ts), count(*)',
        'from logs',
        'where feedback_log_body is not null',
        'group by coalesce(thread_id, process_uuid, "unknown")',
        'order by max(ts) desc',
        'limit 200;',
      ].join(' ');
      const rows = await sqliteRows(dbPath, sql);

      for (const row of rows) {
        const [sessionId, minTs, maxTs, count] = row;
        const usage = createEmptyTokenUsage();
        const stats =
          sessions.get(sessionId) ??
          createCliSession(
            'codex',
            sessionId || 'unknown',
            dbPath,
            unixSecondsToDate(minTs),
            undefined
          );
        stats.lastUpdated = unixSecondsToDate(maxTs) ?? stats.lastUpdated;
        stats.messageCount = Number(count) || 0;
        if (usageTotal(stats.tokenUsage) <= 0) {
          stats.tokenUsage = usage;
          stats.status = 'unsupported';
          stats.note = 'Codex local logs found, but no stable token usage fields were detected.';
        }
        sessions.set(stats.sessionId, stats);
      }

      const tokenRows = await sqliteRows(
        dbPath,
        'select coalesce(thread_id, process_uuid, "unknown"), substr(feedback_log_body, 1, 2000) from logs where feedback_log_body like "%token%" or feedback_log_body like "%usage%" order by ts desc limit 1000;'
      );
      for (const [sessionId, body] of tokenRows) {
        const usage = extractTokenUsageFromText(body ?? '');
        if (usageTotal(usage) <= 0) continue;
        const stats =
          sessions.get(sessionId) ??
          createCliSession('codex', sessionId || 'unknown', dbPath);
        if (stats.status === 'ok') continue;
        stats.tokenUsage.inputTokens += usage.inputTokens;
        stats.tokenUsage.outputTokens += usage.outputTokens;
        stats.tokenUsage.cacheCreationInputTokens += usage.cacheCreationInputTokens;
        stats.tokenUsage.cacheReadInputTokens += usage.cacheReadInputTokens;
        stats.status = 'partial';
        stats.note = 'Parsed token-like fields from Codex local log text.';
        sessions.set(stats.sessionId, stats);
      }

      if (options.estimateText) {
        const textRows = await sqliteRows(
          dbPath,
          'select coalesce(thread_id, process_uuid, "unknown"), substr(group_concat(feedback_log_body, char(10)), 1, 20000) from logs where feedback_log_body is not null group by coalesce(thread_id, process_uuid, "unknown") order by max(ts) desc limit 100;'
        );
        for (const [sessionId, text] of textRows) {
          const stats =
            sessions.get(sessionId) ??
            createCliSession('codex', sessionId || 'unknown', dbPath);
          if (usageTotal(stats.tokenUsage) > 0) continue;
          const estimate = estimateTokensFromText(text ?? '');
          stats.tokenUsage.inputTokens = estimate.tokens;
          stats.status = 'estimated';
          stats.note = `Estimated from Codex log text length (${estimate.method}).`;
          sessions.set(stats.sessionId, stats);
        }
      }
    }
  } catch (err) {
    warnings.push(`Failed to inspect Codex sqlite logs: ${formatError(err)}`);
  }

  return {
    provider: 'codex',
    scannedPaths,
    warnings,
    sessions: sortCliSessions(Array.from(sessions.values())),
  };
}

function extractTokenUsageFromText(text: string): TokenUsage {
  const usage = createEmptyTokenUsage();
  usage.inputTokens += sumMatches(text, [
    /input[_\s-]?tokens?["']?\s*[:=]\s*(\d+)/gi,
    /prompt[_\s-]?tokens?["']?\s*[:=]\s*(\d+)/gi,
    /promptTokenCount["']?\s*[:=]\s*(\d+)/gi,
  ]);
  usage.outputTokens += sumMatches(text, [
    /output[_\s-]?tokens?["']?\s*[:=]\s*(\d+)/gi,
    /completion[_\s-]?tokens?["']?\s*[:=]\s*(\d+)/gi,
    /candidatesTokenCount["']?\s*[:=]\s*(\d+)/gi,
  ]);
  usage.cacheCreationInputTokens += sumMatches(text, [
    /cache[_\s-]?write[_\s-]?tokens?["']?\s*[:=]\s*(\d+)/gi,
    /cacheCreation(?:Input)?Tokens?["']?\s*[:=]\s*(\d+)/gi,
  ]);
  usage.cacheReadInputTokens += sumMatches(text, [
    /cache[_\s-]?read[_\s-]?tokens?["']?\s*[:=]\s*(\d+)/gi,
    /cached[_\s-]?tokens?["']?\s*[:=]\s*(\d+)/gi,
  ]);
  return usage;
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

function sumMatches(text: string, patterns: RegExp[]): number {
  let total = 0;
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      total += Number(match[1]) || 0;
    }
  }
  return total;
}

function usageTotal(usage: TokenUsage): number {
  return (
    usage.inputTokens +
    usage.outputTokens +
    usage.cacheCreationInputTokens +
    usage.cacheReadInputTokens
  );
}

function sortCliSessions(sessions: CliSessionTokenStats[]): CliSessionTokenStats[] {
  return sessions.sort(
    (a, b) => b.lastUpdated.getTime() - a.lastUpdated.getTime()
  );
}

function unixSecondsToDate(value?: string): Date | undefined {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0
    ? new Date(seconds * 1000)
    : undefined;
}

function unixMillisToDate(value?: string): Date | undefined {
  const millis = Number(value);
  return Number.isFinite(millis) && millis > 0 ? new Date(millis) : undefined;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ============================================================================
// §3.5 timestamp-bucketing seam (Codex — SESSION-COARSE)
// ============================================================================
//
// ⚠️ LIMITATION: Codex stores token usage at SESSION level (SQLite aggregates:
// state_5 threads.tokens_used, logs min/max ts). There is NO per-entry timestamp
// for individual messages, so — unlike Claude/Gemini — we CANNOT bucket usage to
// the 15-min window of each message. The best we can do is emit ONE bucket per
// session, anchored to the session's lastUpdated time. Windowed totals are
// therefore coarse: a session counts fully in any window that contains its
// lastUpdated, and not at all otherwise. Accurate sub-session windowing would
// require per-entry token+timestamp data Codex does not expose.

const DEFAULT_BUCKET_MS = 15 * 60 * 1000;

/** Floor a timestamp to its bucket boundary (UTC, epoch-aligned) as an ISO string. */
export function floorToBucketTime(timestamp: Date, bucketMs: number = DEFAULT_BUCKET_MS): string {
  const floored = Math.floor(timestamp.getTime() / bucketMs) * bucketMs;
  return new Date(floored).toISOString();
}

/**
 * Map session-level Codex stats to coarse time buckets: one entry per session at
 * floor(session.lastUpdated). Sessions sharing a bucket are summed. Sessions with
 * no usable lastUpdated or zero usage are skipped (no "now" fallback → idempotent).
 * Pure (no I/O) — exported for unit testing.
 */
export function sessionsToBuckets(
  sessions: CliSessionTokenStats[],
  bucketMs: number = DEFAULT_BUCKET_MS,
): Map<string, UsageBucket> {
  const buckets = new Map<string, UsageBucket>();
  for (const s of sessions) {
    const total = usageTotal(s.tokenUsage);
    if (total <= 0) continue;
    if (!s.lastUpdated || s.lastUpdated.getTime() <= 0) continue;
    const bucketTime = floorToBucketTime(s.lastUpdated, bucketMs);
    let bucket = buckets.get(bucketTime);
    if (!bucket) {
      bucket = {
        bucketTime,
        tokenUsage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUSD: 0 },
        totalTokens: 0,
        messageCount: 0,
      };
      buckets.set(bucketTime, bucket);
    }
    bucket.tokenUsage.inputTokens += s.tokenUsage.inputTokens;
    bucket.tokenUsage.outputTokens += s.tokenUsage.outputTokens;
    bucket.tokenUsage.cacheCreationInputTokens += s.tokenUsage.cacheCreationInputTokens;
    bucket.tokenUsage.cacheReadInputTokens += s.tokenUsage.cacheReadInputTokens;
    bucket.tokenUsage.estimatedCostUSD += s.tokenUsage.estimatedCostUSD;
    bucket.totalTokens += total;
    bucket.messageCount += 1;
  }
  return buckets;
}

/**
 * Scan local Codex logs and return coarse (session-level) time buckets.
 * See the LIMITATION note above. For the §3.5 producer.
 */
export async function scanCodexBuckets(
  bucketMs: number = DEFAULT_BUCKET_MS,
  options: ScanCodexOptions = {},
): Promise<Map<string, UsageBucket>> {
  const result = await scanCodexCli(options);
  return sessionsToBuckets(result.sessions, bucketMs);
}
