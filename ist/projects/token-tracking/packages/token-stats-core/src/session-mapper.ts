/**
 * Session Mapper
 * Maps ilogsession metadata to registered token reader stats
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { getRegisteredTokenReader } from './reader-registry.js';
import type {
  SessionMapping,
  SessionStats,
  TokenUsage,
  IstSessionMetadata,
} from './types.js';
import type { TokenSessionStats } from '@ist/token-reader-types';

const IST_LOGS_DIR = join(homedir(), '.ist', 'logs');

/**
 * List all ilogsession sessions with Claude session mappings
 */
export async function listIstSessions(): Promise<SessionMapping[]> {
  const mappings: SessionMapping[] = [];

  try {
    const sessionDirs = await readdir(IST_LOGS_DIR);

    for (const sessionName of sessionDirs) {
      const metadata = await readSessionMetadata(sessionName);
      if (!metadata || !metadata.claude_session_id) continue;

      mappings.push({
        sessionName: metadata.name,
        claudeSessionId: metadata.claude_session_id,
        startedAt: new Date(metadata.started_at),
        profileName: metadata.profile_name,
      });
    }
  } catch (_err) {
    /* intentional: directory may not exist if ilogsession is not set up */
  }

  return mappings.sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
}

/**
 * Read session metadata from ilogsession directory
 */
async function readSessionMetadata(
  sessionName: string
): Promise<IstSessionMetadata | null> {
  const metadataPath = join(IST_LOGS_DIR, sessionName, 'metadata.json');

  try {
    const content = await readFile(metadataPath, 'utf-8');
    return JSON.parse(content) as IstSessionMetadata;
  } catch (_err) {
    /* intentional: metadata file may not exist or be malformed */
    return null;
  }
}

/**
 * Get Claude session ID for a given ilogsession name
 */
export async function getClaudeSessionId(
  sessionName: string
): Promise<string | null> {
  const metadata = await readSessionMetadata(sessionName);
  return metadata?.claude_session_id ?? null;
}

/**
 * Get token stats for a specific ilogsession
 */
export async function getSessionStats(
  sessionName: string
): Promise<SessionStats | null> {
  const metadata = await readSessionMetadata(sessionName);
  if (!metadata || !metadata.claude_session_id) {
    return null;
  }

  const tokenUsage = await getClaudeSessionUsage(metadata.claude_session_id);
  if (!tokenUsage) {
    return null;
  }

  return {
    sessionId: metadata.claude_session_id,
    startTime: new Date(metadata.started_at),
    workingDirectory: undefined, // Could be extracted from project path if needed
    tokenUsage: mapTokenUsage(tokenUsage),
    messageCount: tokenUsage.messageCount,
  };
}

/**
 * Get token stats for all ilogsessions
 */
export async function getAllSessionStats(): Promise<SessionStats[]> {
  const mappings = await listIstSessions();
  const stats: SessionStats[] = [];

  for (const mapping of mappings) {
    const tokenUsage = await getClaudeSessionUsage(mapping.claudeSessionId);
    if (!tokenUsage) continue;

    stats.push({
      sessionId: mapping.claudeSessionId,
      startTime: mapping.startedAt,
      tokenUsage: mapTokenUsage(tokenUsage),
      messageCount: tokenUsage.messageCount,
    });
  }

  return stats;
}

/**
 * Map adapter TokenUsage to our TokenUsage type
 */
function mapTokenUsage(usage: TokenSessionStats): TokenUsage {
  return {
    inputTokens: usage.tokenUsage.inputTokens,
    outputTokens: usage.tokenUsage.outputTokens,
    cacheCreationInputTokens: usage.tokenUsage.cacheCreationInputTokens,
    cacheReadInputTokens: usage.tokenUsage.cacheReadInputTokens,
    estimatedCostUSD: usage.tokenUsage.estimatedCostUSD,
  };
}

async function getClaudeSessionUsage(
  sessionId: string
): Promise<TokenSessionStats | null> {
  const reader = getRegisteredTokenReader('claude');
  if (!reader?.getSessionUsage) return null;
  return reader.getSessionUsage(sessionId);
}

/**
 * Get session stats with session name included
 */
export interface SessionStatsWithName extends SessionStats {
  sessionName: string;
  profileName?: string;
}

/**
 * Get all session stats with ilogsession names
 */
export async function getAllSessionStatsWithNames(): Promise<
  SessionStatsWithName[]
> {
  const mappings = await listIstSessions();
  const stats: SessionStatsWithName[] = [];

  for (const mapping of mappings) {
    const tokenUsage = await getClaudeSessionUsage(mapping.claudeSessionId);
    if (!tokenUsage) continue;

    stats.push({
      sessionId: mapping.claudeSessionId,
      sessionName: mapping.sessionName,
      profileName: mapping.profileName,
      startTime: mapping.startedAt,
      tokenUsage: mapTokenUsage(tokenUsage),
      messageCount: tokenUsage.messageCount,
    });
  }

  return stats;
}
