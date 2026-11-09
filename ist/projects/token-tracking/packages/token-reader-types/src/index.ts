export type TokenProvider = 'claude' | 'codex' | 'gemini' | 'cursor' | string;

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  estimatedCostUSD: number;
}

export type TokenUsageStatus = 'ok' | 'partial' | 'estimated' | 'unsupported';

export interface TokenSessionStats {
  provider: TokenProvider;
  sessionId: string;
  sourcePath: string;
  startTime?: Date;
  lastUpdated: Date;
  model?: string;
  tokenUsage: TokenUsage;
  messageCount: number;
  status: TokenUsageStatus;
  note?: string;
}

export interface TokenScanResult {
  provider: TokenProvider;
  sessions: TokenSessionStats[];
  scannedPaths: string[];
  warnings: string[];
}

export interface TokenScanOptions {
  estimateText?: boolean;
}

export interface TokenReaderAdapter {
  provider: TokenProvider;
  scan(options?: TokenScanOptions): Promise<TokenScanResult>;
  getSessionUsage?(
    sessionId: string,
    options?: TokenScanOptions
  ): Promise<TokenSessionStats | null>;
}

/**
 * Default bucket interval for time-bucketed usage: 15 minutes (matches the
 * token-worker D1 `bucket_time` granularity).
 */
export const DEFAULT_BUCKET_MS = 15 * 60 * 1000;

/**
 * A time-bucketed slice of token usage.
 *
 * Shared reader contract for the §3.5 "scan + per-entry timestamp bucketing"
 * producer: readers that retain per-entry timestamps (Claude full, Gemini
 * recoverable) emit usage anchored to the bucket of each entry's OWN timestamp
 * — NOT "now" — so re-scanning yields the same buckets and ingestion is
 * idempotent under the token-worker `mode: 'overwrite'` upsert.
 *
 * `bucketTime` is an ISO 8601 string floored to the bucket interval
 * (e.g. 2026-06-05T10:07Z with DEFAULT_BUCKET_MS → "2026-06-05T10:00:00.000Z").
 * Readers without per-entry timestamps (Codex: SQL-aggregated, session-level)
 * cannot populate this and stay on the session-sum path; documented, not a blocker.
 */
export interface UsageBucket {
  /** ISO 8601, floored to the bucket interval. */
  bucketTime: string;
  /** Per-provider usage accumulated within this bucket. */
  tokenUsage: TokenUsage;
  /** input + output + cacheCreation + cacheRead within this bucket. */
  totalTokens: number;
  /** Number of counted entries (post request-id dedup) in this bucket. */
  messageCount: number;
}
