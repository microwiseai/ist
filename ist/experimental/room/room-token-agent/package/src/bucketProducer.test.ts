/**
 * Tests for the §3.5 bucket producer: payload correctness + transport behavior
 * using a mock fetch (no real network). Verifies every bucket is POSTed once with
 * the idempotent overwrite shape (timestamp = bucketTime, mode = 'overwrite').
 */
import { describe, it, expect, vi } from 'vitest'
import {
  buildBucketBody,
  pushBuckets,
  runBucketProducerOnce,
  startBucketProducer,
  type UsageBucket,
  type FetchLike,
  type ProviderBuckets,
} from './bucketProducer.js'

function bucket(over: Partial<UsageBucket> & { bucketTime: string }): UsageBucket {
  return {
    bucketTime: over.bucketTime,
    tokenUsage: over.tokenUsage ?? {
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationInputTokens: 10,
      cacheReadInputTokens: 5,
      estimatedCostUSD: 0.123,
    },
    totalTokens: over.totalTokens ?? 165,
    messageCount: over.messageCount ?? 3,
  }
}

/** Mock fetch that records every call and returns a configurable status. */
function mockFetch(status = 200, responseText = '{"success":true}') {
  const calls: Array<{ url: string; body: any }> = []
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    return { ok: status >= 200 && status < 300, status, text: async () => responseText }
  }
  return { fn, calls }
}

describe('buildBucketBody', () => {
  it('produces the idempotent overwrite payload', () => {
    const body = buildBucketBody('uid-1', 'claude', bucket({ bucketTime: '2026-06-05T10:00:00.000Z' }))
    expect(body).toEqual({
      machineId: 'uid-1',
      provider: 'claude',
      tokens: { input: 100, output: 50, cache: 15, total: 165 }, // cache = creation(10)+read(5)
      costUSD: 0.123,
      timestamp: '2026-06-05T10:00:00.000Z', // == bucketTime
      mode: 'overwrite',
    })
  })

  it('folds cache creation + read into a single cache field', () => {
    const b = bucket({
      bucketTime: '2026-06-05T10:15:00.000Z',
      tokenUsage: { inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: 7, cacheReadInputTokens: 11, estimatedCostUSD: 0 },
      totalTokens: 21,
    })
    expect(buildBucketBody('u', 'codex', b).tokens.cache).toBe(18)
  })
})

describe('pushBuckets', () => {
  it('POSTs one request per bucket to /api/tokens with overwrite mode', async () => {
    const { fn, calls } = mockFetch()
    const buckets = [
      bucket({ bucketTime: '2026-06-05T10:00:00.000Z', totalTokens: 100 }),
      bucket({ bucketTime: '2026-06-05T10:15:00.000Z', totalTokens: 200 }),
    ]
    const results = await pushBuckets('https://tw.example', 'uid-1', 'claude', buckets, fn)

    expect(calls).toHaveLength(2)
    expect(calls.every(c => c.url === 'https://tw.example/api/tokens')).toBe(true)
    expect(calls.every(c => c.body.mode === 'overwrite')).toBe(true)
    expect(calls.map(c => c.body.timestamp)).toEqual(['2026-06-05T10:00:00.000Z', '2026-06-05T10:15:00.000Z'])
    expect(calls.map(c => c.body.tokens.total)).toEqual([100, 200])
    expect(results.every(r => r.ok)).toBe(true)
  })

  it('captures non-2xx per bucket without throwing', async () => {
    const { fn } = mockFetch(400, '{"error":"bad"}')
    const results = await pushBuckets('https://tw', 'u', 'claude', [bucket({ bucketTime: '2026-06-05T10:00:00.000Z' })], fn)
    expect(results[0].ok).toBe(false)
    expect(results[0].status).toBe(400)
    expect(results[0].error).toContain('bad')
  })

  it('captures network errors per bucket without throwing', async () => {
    const fn: FetchLike = async () => { throw new Error('ECONNREFUSED') }
    const results = await pushBuckets('https://tw', 'u', 'claude', [bucket({ bucketTime: '2026-06-05T10:00:00.000Z' })], fn)
    expect(results[0].ok).toBe(false)
    expect(results[0].error).toContain('ECONNREFUSED')
  })

  it('empty bucket set → no requests', async () => {
    const { fn, calls } = mockFetch()
    const results = await pushBuckets('https://tw', 'u', 'claude', [], fn)
    expect(calls).toHaveLength(0)
    expect(results).toHaveLength(0)
  })
})

describe('runBucketProducerOnce', () => {
  it('scans all providers and pushes every bucket once (provider-tagged)', async () => {
    const { fn, calls } = mockFetch()
    const scan = async (): Promise<ProviderBuckets[]> => [
      { provider: 'claude', buckets: new Map([
        ['2026-06-05T10:00:00.000Z', bucket({ bucketTime: '2026-06-05T10:00:00.000Z', totalTokens: 1000 })],
        ['2026-06-05T10:15:00.000Z', bucket({ bucketTime: '2026-06-05T10:15:00.000Z', totalTokens: 500 })],
      ]) },
      { provider: 'codex', buckets: new Map([
        ['2026-06-05T10:00:00.000Z', bucket({ bucketTime: '2026-06-05T10:00:00.000Z', totalTokens: 42 })],
      ]) },
    ]
    const results = await runBucketProducerOnce(
      { machineId: 'uid-1', tokenWorkerUrl: 'https://tw', scanIntervalMs: 1000 },
      scan,
      fn,
    )
    expect(results).toHaveLength(3)
    // provider tagging preserved across the flattened POSTs
    const byProvider = calls.reduce<Record<string, number>>((acc, c) => {
      acc[c.body.provider] = (acc[c.body.provider] ?? 0) + 1
      return acc
    }, {})
    expect(byProvider).toEqual({ claude: 2, codex: 1 })
    expect(calls.every(c => c.body.mode === 'overwrite')).toBe(true)
  })
})

describe('startBucketProducer (--once vs daemon)', () => {
  it('--once runs exactly one tick and sets no timer', async () => {
    const { fn, calls } = mockFetch()
    const scan = vi.fn(async (): Promise<ProviderBuckets[]> => [
      { provider: 'claude', buckets: new Map([['2026-06-05T10:00:00.000Z', bucket({ bucketTime: '2026-06-05T10:00:00.000Z' })]]) },
    ])
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const handle = await startBucketProducer(
      { machineId: 'u', tokenWorkerUrl: 'https://tw', scanIntervalMs: 1000 },
      scan,
      { once: true, fetchImpl: fn, log: () => {} },
    )
    expect(scan).toHaveBeenCalledTimes(1)
    expect(calls).toHaveLength(1)
    expect(setIntervalSpy).not.toHaveBeenCalled()
    handle.stop() // no-op
    setIntervalSpy.mockRestore()
  })

  it('daemon mode sets an interval and stop() clears it', async () => {
    const { fn } = mockFetch()
    const scan = async (): Promise<ProviderBuckets[]> => []
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    const handle = await startBucketProducer(
      { machineId: 'u', tokenWorkerUrl: 'https://tw', scanIntervalMs: 5000 },
      scan,
      { once: false, fetchImpl: fn, log: () => {} },
    )
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    handle.stop()
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    setIntervalSpy.mockRestore()
    clearIntervalSpy.mockRestore()
  })
})
