/**
 * Claude bucket scanner — the real-reader wiring of the §3.5 producer's injection
 * point (BucketScanner). Flow:
 *
 *   listAllSessions() → for each file: readAllUsageEntries() → bucketUsageByTimestamp
 *   (each entry into its own 15-min bucket) → merge across files by bucketTime.
 *
 * Uses @ist/claude-token-reader's §3.5 seam directly (workspace-linked):
 * listAllSessions, readAllUsageEntries, bucketUsageByTimestamp, floorToBucketTime.
 * No local bucketing mirror — the reader is the single source of truth. Pricing /
 * dedup live in the reader seam (per-file request-id dedup, matching aggregateUsage).
 *
 * Reader calls are dependency-injected (ClaudeReaderDeps) so this is unit-testable
 * with fixture entries — no real ~/.claude scan, no network.
 */
import {
  listAllSessions,
  readAllUsageEntries,
  bucketUsageByTimestamp,
  floorToBucketTime,
  type ParsedUsageEntry,
} from '@ist/claude-token-reader'
import type { Provider } from './types.js'
import type { BucketScanner, ProviderBuckets, UsageBucket } from './bucketProducer.js'

const FIFTEEN_MIN_MS = 15 * 60 * 1000

// Re-export the reader's §3.5 seam so callers/tests use the single linked source.
export { bucketUsageByTimestamp, floorToBucketTime }

/** Merge `source` buckets into `target` (sum by bucketTime). */
export function mergeBuckets(target: Map<string, UsageBucket>, source: Map<string, UsageBucket>): void {
  for (const [bucketTime, b] of source) {
    const existing = target.get(bucketTime)
    if (!existing) {
      target.set(bucketTime, b)
      continue
    }
    existing.tokenUsage.inputTokens += b.tokenUsage.inputTokens
    existing.tokenUsage.outputTokens += b.tokenUsage.outputTokens
    existing.tokenUsage.cacheCreationInputTokens += b.tokenUsage.cacheCreationInputTokens
    existing.tokenUsage.cacheReadInputTokens += b.tokenUsage.cacheReadInputTokens
    existing.tokenUsage.estimatedCostUSD += b.tokenUsage.estimatedCostUSD
    existing.totalTokens += b.totalTokens
    existing.messageCount += b.messageCount
  }
}

/** Reader surface used by the scanner (injectable for tests). */
export interface ClaudeReaderDeps {
  listSessions: () => Promise<Array<{ filePath: string }>>
  readEntries: (filePath: string) => Promise<ParsedUsageEntry[]>
}

const defaultDeps: ClaudeReaderDeps = {
  listSessions: async () => (await listAllSessions()).map(s => ({ filePath: s.filePath })),
  readEntries: (filePath) => readAllUsageEntries(filePath),
}

/**
 * Build a BucketScanner that scans local Claude sessions and returns time buckets,
 * merged across session files by bucketTime.
 */
export function createClaudeBucketScanner(
  deps: ClaudeReaderDeps = defaultDeps,
  bucketMs: number = FIFTEEN_MIN_MS,
): BucketScanner {
  return async (): Promise<ProviderBuckets[]> => {
    const merged = new Map<string, UsageBucket>()
    const files = await deps.listSessions()
    for (const file of files) {
      const entries = await deps.readEntries(file.filePath)
      mergeBuckets(merged, bucketUsageByTimestamp(entries, bucketMs) as Map<string, UsageBucket>)
    }
    if (merged.size === 0) return []
    return [{ provider: 'claude' as Provider, buckets: merged }]
  }
}
