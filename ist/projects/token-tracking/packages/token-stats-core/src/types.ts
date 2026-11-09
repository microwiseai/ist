/**
 * Token statistics types
 */

import type { TokenProvider } from '@ist/token-reader-types';

export interface SessionInfo {
  sessionId: string;
  startTime: Date;
  endTime?: Date;
  workingDirectory?: string;
}

/**
 * Mapping between ilogsession and Claude session
 */
export interface SessionMapping {
  sessionName: string;
  claudeSessionId: string;
  startedAt: Date;
  profileName?: string;
}

/**
 * Metadata from ilogsession
 */
export interface IstSessionMetadata {
  name: string;
  started_at: string;
  claude_session_id?: string;
  profile_name?: string;
  log_files?: Array<{
    file: string;
    claude_session_id?: string;
  }>;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  estimatedCostUSD: number;
}

export interface DailyStats {
  date: string; // "2024-03-05"
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  totalCostUSD: number;
  sessionCount: number;
}

export interface HourlyStats {
  hour: string; // "2024-03-05T14:00"
  totalTokens: number;
  totalCostUSD: number;
}

export interface Summary {
  totalTokens: number;
  totalCostUSD: number;
  sessionCount: number;
  dateRange: { start: Date; end: Date };
}

export interface SessionStats extends SessionInfo {
  tokenUsage: TokenUsage;
  messageCount: number;
  duration?: number; // in seconds
}

export interface AggregatedStats {
  totalSessions: number;
  totalTokenUsage: TokenUsage;
  totalMessages: number;
  averageTokensPerSession: TokenUsage;
  timeRange: {
    start: Date;
    end: Date;
  };
}

export interface StatsFilter {
  startDate?: Date;
  endDate?: Date;
  sessionIds?: string[];
  workingDirectory?: string;
}

export interface StoredStats {
  version: string;
  lastUpdated: Date;
  sessions: SessionStats[];
}

/** @deprecated Use TokenProvider from @ist/token-reader-types directly */
export type CliProvider = TokenProvider;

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

export interface CliScanOptions {
  estimateText?: boolean;
}
