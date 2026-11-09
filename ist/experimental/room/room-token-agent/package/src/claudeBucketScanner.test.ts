/**
 * Tests for the Claude bucket scanner wiring (reader §3.5 seam, workspace-linked)
 * + the producer CLI arg parser. Reader calls are injected with fixture entries
 * (no real ~/.claude scan); POSTs go through a mock fetch (no real network).
 */
import { describe, it, expect } from 'vitest'
import {
  bucketUsageByTimestamp,
  mergeBuckets,
  floorToBucketTime,
  createClaudeBucketScanner,
  type ClaudeReaderDeps,
} from './claudeBucketScanner.js'
import { runBucketProducerOnce, type FetchLike } from './bucketProducer.js'
import { parseProducerArgs } from './producerCli.js'

// Minimal ParsedUsageEntry-shaped fixture (claude-token-reader contract).
function fx(ts: string, input: number, output: number, requestId?: string) {
  return {
    sessionId: 's',
    timestamp: new Date(ts),
    model: 'claude-sonnet-4-20250514',
    usage: { input_tokens: input, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    requestId,
  } as any
}

function mockFetch(status = 200) {
  const calls: Array<{ url: string; body: any }> = []
  const fn: FetchLike = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    return { ok: status >= 200 && status < 300, status, text: async () => 'ok' }
  }
  return { fn, calls }
}

describe('bucketUsageByTimestamp (reader seam, linked)', () => {
  it('buckets entries by their own 15-min timestamp', () => {
    const b = bucketUsageByTimestamp([fx('2026-06-05T10:07:00.000Z', 100, 0), fx('2026-06-05T10:22:00.000Z', 200, 0)])
    expect([...b.keys()].sort()).toEqual(['2026-06-05T10:00:00.000Z', '2026-06-05T10:15:00.000Z'])
    expect(b.get('2026-06-05T10:00:00.000Z')!.totalTokens).toBe(100)
    expect(b.get('2026-06-05T10:15:00.000Z')!.totalTokens).toBe(200)
  })
  it('dedups requestId within a scan call', () => {
    const b = bucketUsageByTimestamp([
      fx('2026-06-05T10:00:00.000Z', 100, 0, 'r1'),
      fx('2026-06-05T10:05:00.000Z', 999, 0, 'r1'), // duplicate request
    ])
    expect(b.get('2026-06-05T10:00:00.000Z')!.totalTokens).toBe(100)
    expect(b.get('2026-06-05T10:00:00.000Z')!.messageCount).toBe(1)
  })
  it('floorToBucketTime aligns to quarter hours', () => {
    expect(floorToBucketTime(new Date('2026-06-05T10:14:59.999Z'))).toBe('2026-06-05T10:00:00.000Z')
  })
})

describe('mergeBuckets', () => {
  it('sums buckets across files by bucketTime', () => {
    const a = bucketUsageByTimestamp([fx('2026-06-05T10:00:00.000Z', 100, 0)]) as any
    const b = bucketUsageByTimestamp([fx('2026-06-05T10:05:00.000Z', 50, 0)]) as any
    mergeBuckets(a, b)
    expect(a.get('2026-06-05T10:00:00.000Z')!.totalTokens).toBe(150)
  })
})

describe('createClaudeBucketScanner (injected reader)', () => {
  const deps: ClaudeReaderDeps = {
    listSessions: async () => [{ filePath: '/f1.jsonl' }, { filePath: '/f2.jsonl' }],
    readEntries: async (fp) =>
      fp === '/f1.jsonl'
        ? [fx('2026-06-05T10:07:00.000Z', 100, 10), fx('2026-06-05T10:40:00.000Z', 200, 20)]
        : [fx('2026-06-05T10:10:00.000Z', 5, 1)], // same 10:00 bucket as f1's first
  }

  it('returns one claude provider entry with buckets merged across files', async () => {
    const scan = createClaudeBucketScanner(deps)
    const result = await scan()
    expect(result).toHaveLength(1)
    expect(result[0].provider).toBe('claude')
    const buckets = result[0].buckets
    expect([...buckets.keys()].sort()).toEqual(['2026-06-05T10:00:00.000Z', '2026-06-05T10:30:00.000Z'])
    // 10:00 bucket = f1(100+10) + f2(5+1) = 116
    expect(buckets.get('2026-06-05T10:00:00.000Z')!.totalTokens).toBe(116)
    // 10:30 bucket = f1 second entry (200+20) = 220
    expect(buckets.get('2026-06-05T10:30:00.000Z')!.totalTokens).toBe(220)
  })

  it('end-to-end: scan → runBucketProducerOnce → idempotent overwrite POSTs', async () => {
    const { fn, calls } = mockFetch()
    const results = await runBucketProducerOnce(
      { machineId: 'uid-1', tokenWorkerUrl: 'https://tw', scanIntervalMs: 1000 },
      createClaudeBucketScanner(deps),
      fn,
    )
    expect(results.length).toBe(2)
    expect(calls.every(c => c.url === 'https://tw/api/tokens')).toBe(true)
    expect(calls.every(c => c.body.provider === 'claude' && c.body.mode === 'overwrite')).toBe(true)
    expect(calls.map(c => c.body.timestamp).sort()).toEqual(['2026-06-05T10:00:00.000Z', '2026-06-05T10:30:00.000Z'])
    const totals = Object.fromEntries(calls.map(c => [c.body.timestamp, c.body.tokens.total]))
    expect(totals['2026-06-05T10:00:00.000Z']).toBe(116)
    expect(totals['2026-06-05T10:30:00.000Z']).toBe(220)
  })

  it('returns [] when no sessions', async () => {
    const scan = createClaudeBucketScanner({ listSessions: async () => [], readEntries: async () => [] })
    expect(await scan()).toEqual([])
  })
})

describe('parseProducerArgs', () => {
  it('parses machineId, url, --once', () => {
    const a = parseProducerArgs(['uid-1', 'https://tw', '--once'])
    expect(a.machineId).toBe('uid-1')
    expect(a.config.tokenWorkerUrl).toBe('https://tw')
    expect(a.once).toBe(true)
  })
  it('defaults interval and url; daemon when no --once', () => {
    const a = parseProducerArgs(['uid-1'])
    expect(a.once).toBe(false)
    expect(a.config.scanIntervalMs).toBe(15 * 60 * 1000)
    expect(a.config.tokenWorkerUrl).toBe('http://localhost:8788')
  })
  it('honors --interval', () => {
    const a = parseProducerArgs(['uid-1', '--interval', '60000'])
    expect(a.config.scanIntervalMs).toBe(60000)
  })
  it('missing machineId → undefined (caller errors)', () => {
    expect(parseProducerArgs([]).machineId).toBeUndefined()
  })
})
