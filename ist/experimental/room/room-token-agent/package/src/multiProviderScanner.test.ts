/**
 * Tests for multi-provider bucketing: the gemini per-entry seam and codex
 * session-coarse seam (imported from the workspace-linked readers) plus the
 * combined scanner. Pure inputs (fixtures) + mock fetch — no real fs/network.
 */
import { describe, it, expect } from 'vitest'
import { bucketGeminiEntries } from '@ist/gemini-token-reader'
import { sessionsToBuckets } from '@ist/codex-token-reader'
import { createAllProvidersBucketScanner } from './multiProviderScanner.js'
import { runBucketProducerOnce, type FetchLike, type UsageBucket } from './bucketProducer.js'

function mockFetch() {
  const calls: Array<{ body: any }> = []
  const fn: FetchLike = async (_url, init) => { calls.push({ body: JSON.parse(init.body) }); return { ok: true, status: 200, text: async () => 'ok' } }
  return { fn, calls }
}

describe('gemini seam (linked reader) — per-entry accurate', () => {
  it('buckets gemini entries by timestamp', () => {
    const b = bucketGeminiEntries([
      { timestamp: '2026-06-05T10:07:00.000Z', tokens: { input: 100, output: 50, cached: 10 } } as any,
      { timestamp: '2026-06-05T10:22:00.000Z', tokens: { input: 200, output: 0 } } as any,
    ])
    expect([...b.keys()].sort()).toEqual(['2026-06-05T10:00:00.000Z', '2026-06-05T10:15:00.000Z'])
    expect(b.get('2026-06-05T10:00:00.000Z')!.totalTokens).toBe(160)
  })
})

describe('codex seam (linked reader) — session coarse', () => {
  it('emits one bucket per session at floor(lastUpdated)', () => {
    const sessions = [
      { provider: 'codex', sessionId: 'a', sourcePath: 'x', lastUpdated: new Date('2026-06-05T10:07:00.000Z'), tokenUsage: { inputTokens: 100, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUSD: 0 }, messageCount: 3, status: 'partial' },
      { provider: 'codex', sessionId: 'b', sourcePath: 'x', lastUpdated: new Date('2026-06-05T10:12:00.000Z'), tokenUsage: { inputTokens: 50, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUSD: 0 }, messageCount: 1, status: 'partial' },
    ] as any
    const b = sessionsToBuckets(sessions)
    // both sessions floor to 10:00 → summed
    expect([...b.keys()]).toEqual(['2026-06-05T10:00:00.000Z'])
    expect(b.get('2026-06-05T10:00:00.000Z')!.totalTokens).toBe(150)
  })
  it('skips zero-usage / no-timestamp sessions', () => {
    const sessions = [
      { provider: 'codex', sessionId: 'z', sourcePath: 'x', lastUpdated: new Date('2026-06-05T10:00:00.000Z'), tokenUsage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUSD: 0 }, messageCount: 0, status: 'unsupported' },
    ] as any
    expect(sessionsToBuckets(sessions).size).toBe(0)
  })
})

describe('createAllProvidersBucketScanner (injected)', () => {
  const claudeBuckets = new Map<string, UsageBucket>([
    ['2026-06-05T10:00:00.000Z', { bucketTime: '2026-06-05T10:00:00.000Z', tokenUsage: { inputTokens: 1000, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUSD: 1 }, totalTokens: 1000, messageCount: 1 }],
  ])
  const geminiBuckets = new Map<string, UsageBucket>([
    ['2026-06-05T10:00:00.000Z', { bucketTime: '2026-06-05T10:00:00.000Z', tokenUsage: { inputTokens: 20, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUSD: 0 }, totalTokens: 20, messageCount: 1 }],
  ])
  const codexBuckets = new Map<string, UsageBucket>([
    ['2026-06-05T10:00:00.000Z', { bucketTime: '2026-06-05T10:00:00.000Z', tokenUsage: { inputTokens: 5, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, estimatedCostUSD: 0 }, totalTokens: 5, messageCount: 1 }],
  ])

  const scanner = createAllProvidersBucketScanner({
    claude: async () => [{ provider: 'claude' as any, buckets: claudeBuckets }],
    geminiScan: async () => geminiBuckets,
    codexScan: async () => codexBuckets,
  })

  it('returns one entry per provider with data (no cross-provider summing)', async () => {
    const result = await scanner()
    expect(result.map(r => r.provider).sort()).toEqual(['claude', 'codex', 'gemini'])
  })

  it('end-to-end: each provider POSTed under its own key, overwrite mode', async () => {
    const { fn, calls } = mockFetch()
    await runBucketProducerOnce({ machineId: 'u', tokenWorkerUrl: 'https://tw', scanIntervalMs: 1000 }, scanner, fn)
    const byProvider = Object.fromEntries(calls.map(c => [c.body.provider, c.body.tokens.total]))
    expect(byProvider).toEqual({ claude: 1000, gemini: 20, codex: 5 })
    expect(calls.every(c => c.body.mode === 'overwrite')).toBe(true)
  })

  it('omits providers with no data', async () => {
    const s = createAllProvidersBucketScanner({
      claude: async () => [],
      geminiScan: async () => new Map(),
      codexScan: async () => codexBuckets,
    })
    const result = await s()
    expect(result.map(r => r.provider)).toEqual(['codex'])
  })

  it('a throwing provider is skipped, others still returned', async () => {
    const s = createAllProvidersBucketScanner({
      claude: async () => [{ provider: 'claude' as any, buckets: claudeBuckets }],
      geminiScan: async () => { throw new Error('gemini fs error') },
      codexScan: async () => codexBuckets,
    })
    const result = await s()
    expect(result.map(r => r.provider).sort()).toEqual(['claude', 'codex'])
  })
})
