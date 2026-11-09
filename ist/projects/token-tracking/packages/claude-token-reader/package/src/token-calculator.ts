/**
 * Token usage calculator - aggregates and computes costs
 */

import type { TokenUsage, RawUsage } from './types.js'
import { getModelPricing } from './types.js'
import type { ParsedUsageEntry } from './jsonl-parser.js'
// Type-only import (erased at runtime — no @ist/token-reader-types value is pulled
// in, so this stays runtime-safe; resolved at build via tsconfig `paths`).
import type { UsageBucket } from '@ist/token-reader-types'

/**
 * Default bucket interval: 15 minutes. Mirrors @ist/token-reader-types
 * DEFAULT_BUCKET_MS (kept as a local value so token-calculator imports only the
 * TYPE from the shared contract, never a runtime value).
 */
const DEFAULT_BUCKET_MS = 15 * 60 * 1000

/**
 * Calculate cost for a single usage entry
 */
export function calculateEntryCost(usage: RawUsage, model: string): number {
  const pricing = getModelPricing(model)

  const inputCost = (usage.input_tokens || 0) * pricing.inputPer1M / 1_000_000
  const outputCost = (usage.output_tokens || 0) * pricing.outputPer1M / 1_000_000
  const cacheCreationCost =
    (usage.cache_creation_input_tokens || 0) * pricing.cacheCreationPer1M / 1_000_000
  const cacheReadCost =
    (usage.cache_read_input_tokens || 0) * pricing.cacheReadPer1M / 1_000_000

  return inputCost + outputCost + cacheCreationCost + cacheReadCost
}

/**
 * Aggregate multiple usage entries into a single TokenUsage summary
 */
export function aggregateUsage(entries: ParsedUsageEntry[]): TokenUsage {
  if (entries.length === 0) {
    return {
      sessionId: 'unknown',
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      estimatedCostUSD: 0,
      model: 'unknown',
      messageCount: 0,
      lastUpdated: new Date(),
    }
  }

  let inputTokens = 0
  let outputTokens = 0
  let cacheCreationTokens = 0
  let cacheReadTokens = 0
  let totalCost = 0
  let latestTimestamp = new Date(0)
  let latestModel = 'unknown'

  // Track unique request IDs to avoid double counting
  const seenRequests = new Set<string>()

  for (const entry of entries) {
    // Skip if we've already seen this request
    if (entry.requestId && seenRequests.has(entry.requestId)) {
      continue
    }
    if (entry.requestId) {
      seenRequests.add(entry.requestId)
    }

    const usage = entry.usage

    inputTokens += usage.input_tokens || 0
    outputTokens += usage.output_tokens || 0
    cacheCreationTokens += usage.cache_creation_input_tokens || 0
    cacheReadTokens += usage.cache_read_input_tokens || 0

    totalCost += calculateEntryCost(usage, entry.model)

    if (entry.timestamp > latestTimestamp) {
      latestTimestamp = entry.timestamp
      latestModel = entry.model
    }
  }

  const sessionId = entries[0]?.sessionId || 'unknown'
  const totalTokens = inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens

  return {
    sessionId,
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    totalTokens,
    estimatedCostUSD: Math.round(totalCost * 1000) / 1000, // Round to 3 decimal places
    model: latestModel,
    messageCount: seenRequests.size || entries.length,
    lastUpdated: latestTimestamp,
  }
}

/**
 * Floor a timestamp to the start of its bucket interval and return it as an
 * ISO 8601 string. Bucket boundaries are measured from the Unix epoch, so with
 * the 15-minute default they align to :00/:15/:30/:45 in UTC — matching the
 * token-worker `bucket_time`, which makes re-POSTed buckets idempotent.
 */
export function floorToBucketTime(timestamp: Date, bucketMs: number = DEFAULT_BUCKET_MS): string {
  const floored = Math.floor(timestamp.getTime() / bucketMs) * bucketMs
  return new Date(floored).toISOString()
}

/**
 * Bucket usage entries by the time bucket of each entry's OWN timestamp.
 *
 * This is the §3.5 reader seam: it is the per-entry-timestamp-preserving
 * counterpart to {@link aggregateUsage} (which collapses a session into one
 * total and loses time resolution). The session-sum path is untouched — this is
 * additive; producers that need windowed/idempotent ingestion consume buckets,
 * everyone else keeps using aggregateUsage.
 *
 * Properties (mirrors aggregateUsage for consistency):
 * - request-id dedup is applied globally across `entries`, so per-bucket token
 *   sums add up exactly to the session total from aggregateUsage.
 * - cost is kept at full precision per bucket (NOT rounded) so summing buckets
 *   does not compound rounding error; callers round at the edge if needed.
 *
 * @param entries  parsed usage entries (each carrying its own timestamp)
 * @param bucketMs bucket width in ms (default 15 min)
 * @returns Map keyed by ISO bucketTime → accumulated {@link UsageBucket}
 */
export function bucketUsageByTimestamp(
  entries: ParsedUsageEntry[],
  bucketMs: number = DEFAULT_BUCKET_MS,
): Map<string, UsageBucket> {
  const buckets = new Map<string, UsageBucket>()
  const seenRequests = new Set<string>()

  for (const entry of entries) {
    // Same dedup as aggregateUsage: count a requestId at most once.
    if (entry.requestId && seenRequests.has(entry.requestId)) {
      continue
    }
    if (entry.requestId) {
      seenRequests.add(entry.requestId)
    }

    const bucketTime = floorToBucketTime(entry.timestamp, bucketMs)
    const usage = entry.usage
    const input = usage.input_tokens || 0
    const output = usage.output_tokens || 0
    const cacheCreation = usage.cache_creation_input_tokens || 0
    const cacheRead = usage.cache_read_input_tokens || 0

    let bucket = buckets.get(bucketTime)
    if (!bucket) {
      bucket = {
        bucketTime,
        tokenUsage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          estimatedCostUSD: 0,
        },
        totalTokens: 0,
        messageCount: 0,
      }
      buckets.set(bucketTime, bucket)
    }

    bucket.tokenUsage.inputTokens += input
    bucket.tokenUsage.outputTokens += output
    bucket.tokenUsage.cacheCreationInputTokens += cacheCreation
    bucket.tokenUsage.cacheReadInputTokens += cacheRead
    bucket.tokenUsage.estimatedCostUSD += calculateEntryCost(usage, entry.model)
    bucket.totalTokens += input + output + cacheCreation + cacheRead
    bucket.messageCount += 1
  }

  return buckets
}

/**
 * Format token count for display (e.g., 1.2K, 3.4M)
 */
export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}K`
  }
  return tokens.toString()
}

/**
 * Format cost for display
 */
export function formatCost(costUSD: number): string {
  if (costUSD < 0.01) {
    return `$${costUSD.toFixed(4)}`
  }
  if (costUSD < 1) {
    return `$${costUSD.toFixed(3)}`
  }
  return `$${costUSD.toFixed(2)}`
}
