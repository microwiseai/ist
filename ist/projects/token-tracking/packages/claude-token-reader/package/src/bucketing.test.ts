/**
 * Tests for the §3.5 reader seam: bucketUsageByTimestamp / floorToBucketTime.
 *
 * Verifies per-entry timestamp bucketing (15-min default), boundary flooring,
 * request-id dedup, the sum-equals-session invariant vs aggregateUsage, and
 * custom bucket widths. The existing session-sum path (aggregateUsage) is
 * unchanged and covered by token-calculator.test.ts.
 */
import { describe, it, expect } from 'vitest'
import { bucketUsageByTimestamp, floorToBucketTime, aggregateUsage } from './token-calculator.js'
import type { ParsedUsageEntry } from './jsonl-parser.js'

function entry(over: Partial<ParsedUsageEntry> & { ts: string }): ParsedUsageEntry {
  return {
    sessionId: over.sessionId ?? 's1',
    timestamp: new Date(over.ts),
    model: over.model ?? 'claude-sonnet-4-20250514',
    usage: over.usage ?? { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 5 },
    requestId: over.requestId,
  }
}

describe('floorToBucketTime', () => {
  it('floors to the 15-min boundary (UTC, epoch-aligned)', () => {
    expect(floorToBucketTime(new Date('2026-06-05T10:07:00.000Z'))).toBe('2026-06-05T10:00:00.000Z')
    expect(floorToBucketTime(new Date('2026-06-05T10:14:59.999Z'))).toBe('2026-06-05T10:00:00.000Z')
    expect(floorToBucketTime(new Date('2026-06-05T10:15:00.000Z'))).toBe('2026-06-05T10:15:00.000Z')
    expect(floorToBucketTime(new Date('2026-06-05T10:22:30.000Z'))).toBe('2026-06-05T10:15:00.000Z')
  })
  it('an exact boundary is idempotent (flooring it yields itself)', () => {
    const b = '2026-06-05T10:30:00.000Z'
    expect(floorToBucketTime(new Date(b))).toBe(b)
  })
  it('honors a custom bucket width (1h)', () => {
    const HOUR = 60 * 60 * 1000
    expect(floorToBucketTime(new Date('2026-06-05T10:47:00.000Z'), HOUR)).toBe('2026-06-05T10:00:00.000Z')
  })
})

describe('bucketUsageByTimestamp', () => {
  it('returns an empty map for no entries', () => {
    expect(bucketUsageByTimestamp([]).size).toBe(0)
  })

  it('splits entries into the bucket of their own timestamp', () => {
    const buckets = bucketUsageByTimestamp([
      entry({ ts: '2026-06-05T10:07:00.000Z', usage: { input_tokens: 100, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }),
      entry({ ts: '2026-06-05T10:22:00.000Z', usage: { input_tokens: 200, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }),
    ])
    expect([...buckets.keys()].sort()).toEqual(['2026-06-05T10:00:00.000Z', '2026-06-05T10:15:00.000Z'])
    expect(buckets.get('2026-06-05T10:00:00.000Z')!.totalTokens).toBe(100)
    expect(buckets.get('2026-06-05T10:15:00.000Z')!.totalTokens).toBe(200)
  })

  it('accumulates multiple entries in the same bucket', () => {
    const buckets = bucketUsageByTimestamp([
      entry({ ts: '2026-06-05T10:01:00.000Z', usage: { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 } }),
      entry({ ts: '2026-06-05T10:13:00.000Z', usage: { input_tokens: 20, output_tokens: 2, cache_creation_input_tokens: 4, cache_read_input_tokens: 6 } }),
    ])
    expect(buckets.size).toBe(1)
    const b = buckets.get('2026-06-05T10:00:00.000Z')!
    expect(b.tokenUsage.inputTokens).toBe(30)
    expect(b.tokenUsage.outputTokens).toBe(3)
    expect(b.tokenUsage.cacheCreationInputTokens).toBe(6)
    expect(b.tokenUsage.cacheReadInputTokens).toBe(9)
    expect(b.totalTokens).toBe(48)
    expect(b.messageCount).toBe(2)
  })

  it('dedups by requestId (does not double count)', () => {
    const u = { input_tokens: 100, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
    const buckets = bucketUsageByTimestamp([
      entry({ ts: '2026-06-05T10:05:00.000Z', requestId: 'req-1', usage: u }),
      entry({ ts: '2026-06-05T10:06:00.000Z', requestId: 'req-1', usage: u }), // duplicate
    ])
    expect(buckets.get('2026-06-05T10:00:00.000Z')!.totalTokens).toBe(100)
    expect(buckets.get('2026-06-05T10:00:00.000Z')!.messageCount).toBe(1)
  })

  it('per-bucket token sums add up exactly to aggregateUsage session total', () => {
    const entries = [
      entry({ ts: '2026-06-05T10:07:00.000Z', requestId: 'a' }),
      entry({ ts: '2026-06-05T10:22:00.000Z', requestId: 'b' }),
      entry({ ts: '2026-06-05T11:02:00.000Z', requestId: 'c' }),
    ]
    const session = aggregateUsage(entries)
    const buckets = [...bucketUsageByTimestamp(entries).values()]
    const sum = buckets.reduce((acc, b) => acc + b.totalTokens, 0)
    expect(sum).toBe(session.totalTokens)
    const inputSum = buckets.reduce((acc, b) => acc + b.tokenUsage.inputTokens, 0)
    expect(inputSum).toBe(session.inputTokens)
  })

  it('computes per-bucket cost', () => {
    const buckets = bucketUsageByTimestamp([
      entry({ ts: '2026-06-05T10:00:00.000Z', model: 'claude-opus-4-5-20251101', usage: { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }),
    ])
    // opus: 1000*15/1M + 500*75/1M = 0.015 + 0.0375 = 0.0525
    expect(buckets.get('2026-06-05T10:00:00.000Z')!.tokenUsage.estimatedCostUSD).toBeCloseTo(0.0525, 4)
  })
})
