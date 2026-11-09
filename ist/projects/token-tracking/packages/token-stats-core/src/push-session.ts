/**
 * Push session tokens to API
 * Extracted from CLI for programmatic use
 */

import * as fs from 'node:fs/promises';
import { getRegisteredTokenReader } from './reader-registry.js';

const TOKEN_API_URL = process.env.TOKEN_API_URL || 'https://tokens.ism.microwiseai.com';

export interface PushSessionOptions {
  userId: string;
  verbose?: boolean;
}

export interface PushSessionResult {
  success: boolean;
  delta?: {
    input: number;
    output: number;
    cache: number;
    total: number;
    cost: number;
  };
  bucketTime?: string;
  skipped?: boolean;
  error?: string;
}

/**
 * Push token usage for a Claude session to the stats API
 * Calculates delta from previous push and sends to API
 */
export async function pushSession(
  sessionId: string,
  options: PushSessionOptions
): Promise<PushSessionResult> {
  const { userId, verbose = false } = options;

  if (!sessionId || !userId) {
    return { success: false, error: 'sessionId and userId required' };
  }

  // Current 15-min bucket (aligned to hour: XX:00, XX:15, XX:30, XX:45)
  const now = new Date();
  const minutes = Math.floor(now.getMinutes() / 15) * 15;
  now.setMinutes(minutes, 0, 0);
  const bucketTime = now.toISOString();

  // State file for tracking previous push
  const stateFile = `/tmp/token-push-${sessionId}.json`;

  // Check if already pushed this bucket
  try {
    const content = await fs.readFile(stateFile, 'utf-8');
    const lastState = JSON.parse(content);
    if (lastState?.bucketTime === bucketTime) {
      return { success: true, skipped: true, bucketTime };
    }
  } catch (_err) {
    // intentional: state file may not exist on first push
  }

  if (verbose) console.log(`[PushSession] Session: ${sessionId}, Bucket: ${bucketTime}`);

  const reader = getRegisteredTokenReader('claude');
  if (!reader?.getSessionUsage) {
    return { success: false, error: 'No Claude token reader registered' };
  }

  const usage = await reader.getSessionUsage(sessionId);

  if (!usage) {
    return { success: false, error: 'Session not found' };
  }

  const current = {
    input: usage.tokenUsage.inputTokens,
    output: usage.tokenUsage.outputTokens,
    cache: usage.tokenUsage.cacheCreationInputTokens + usage.tokenUsage.cacheReadInputTokens,
    total:
      usage.tokenUsage.inputTokens +
      usage.tokenUsage.outputTokens +
      usage.tokenUsage.cacheCreationInputTokens +
      usage.tokenUsage.cacheReadInputTokens,
    cost: usage.tokenUsage.estimatedCostUSD,
  };

  if (verbose) console.log(`[PushSession] Current:`, current);

  // Load previous state
  let prev = { input: 0, output: 0, cache: 0, total: 0, cost: 0 };
  try {
    const content = await fs.readFile(stateFile, 'utf-8');
    const state = JSON.parse(content);
    if (state.bucketTime === bucketTime) {
      return { success: true, skipped: true, bucketTime };
    }
    prev = state.usage || prev;
  } catch (_err) {
    // intentional: state file may not exist on first push for this session
  }

  if (verbose) console.log(`[PushSession] Previous:`, prev);

  // Calculate delta
  const delta = {
    input: Math.max(0, current.input - prev.input),
    output: Math.max(0, current.output - prev.output),
    cache: Math.max(0, current.cache - prev.cache),
    total: Math.max(0, current.total - prev.total),
    cost: Math.max(0, current.cost - prev.cost),
  };

  if (verbose) console.log(`[PushSession] Delta:`, delta);

  if (delta.total <= 0) {
    return { success: true, skipped: true, delta, bucketTime };
  }

  // Push to API
  const payload = {
    machineId: userId,
    sessionId,
    tokens: {
      input: delta.input,
      output: delta.output,
      cache: delta.cache,
      total: delta.total,
    },
    costUSD: Math.round(delta.cost * 10000) / 10000,
    timestamp: bucketTime,
  };

  if (verbose) console.log(`[PushSession] Payload:`, JSON.stringify(payload));

  try {
    const resp = await fetch(`${TOKEN_API_URL}/api/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (resp.ok) {
      // Save state with current usage for next delta
      await fs.writeFile(stateFile, JSON.stringify({
        bucketTime,
        pushedAt: new Date().toISOString(),
        usage: current,
      }));
      return { success: true, delta, bucketTime };
    } else {
      const text = await resp.text();
      return { success: false, error: `API error: ${text}` };
    }
  } catch (err) {
    return { success: false, error: `Network error: ${err}` };
  }
}
