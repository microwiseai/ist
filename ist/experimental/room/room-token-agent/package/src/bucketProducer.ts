/**
 * §3.5 bucket producer — POSTs per-(provider, 15-min bucket) usage to the
 * token-worker /api/tokens ingestion with `mode: 'overwrite'` (idempotent).
 *
 * This is the windowing-accurate successor to the cumulative one-shot
 * (`scripts/push-token-worker.ts`): instead of one "now" snapshot per provider,
 * it sends each entry's usage anchored to the bucket of its OWN timestamp, so:
 *   - the windowed (1h/24h/7d/30d) ranking is accurate, and
 *   - re-scanning re-POSTs the SAME (machineId, provider, bucketTime) and the
 *     worker overwrites instead of accumulating → idempotent / backfill-safe.
 *
 * Design:
 *   scan (per provider → Map<bucketTime, UsageBucket>)  ← injected (BucketScanner)
 *     → buildBucketBody → POST /api/tokens {…, timestamp: bucketTime, mode:'overwrite'}
 *
 * The scan step is dependency-injected so this module is fully unit-testable with
 * mock buckets + mock fetch (no real network, no reader import). The production
 * Claude scanner wires @ist/claude-token-reader's readAllUsageEntries +
 * bucketUsageByTimestamp (the §3.5 seam) — see createClaudeBucketScanner note below.
 */
import type { Provider } from './types.js'

/**
 * Local mirror of @ist/token-reader-types `UsageBucket`.
 *
 * The installed @ist/token-reader-types predates the UsageBucket contract (added
 * in the §3.5 seam commit but not yet published); this local copy keeps the
 * producer build-safe. Switch to `import type { UsageBucket } from
 * '@ist/token-reader-types'` once that package is republished.
 */
export interface UsageBucket {
  bucketTime: string
  tokenUsage: {
    inputTokens: number
    outputTokens: number
    cacheCreationInputTokens: number
    cacheReadInputTokens: number
    estimatedCostUSD: number
  }
  totalTokens: number
  messageCount: number
}

/** Body POSTed to token-worker /api/tokens for one bucket. */
export interface TokenWorkerBucketBody {
  machineId: string
  provider: Provider
  tokens: { input: number; output: number; cache: number; total: number }
  costUSD: number
  /** = bucket.bucketTime. The worker re-floors it to its own 15-min bucket
   *  (a boundary floors to itself), so re-POSTs hit the same row → idempotent. */
  timestamp: string
  /** Always 'overwrite' — re-scanning replaces the bucket, never double-counts. */
  mode: 'overwrite'
}

/** Build the idempotent overwrite POST body for a single bucket. */
export function buildBucketBody(
  machineId: string,
  provider: Provider,
  bucket: UsageBucket,
): TokenWorkerBucketBody {
  const u = bucket.tokenUsage
  return {
    machineId,
    provider,
    tokens: {
      input: u.inputTokens,
      output: u.outputTokens,
      // token-worker's bucket schema has a single `cache` field; the reader
      // splits creation/read, so fold them back together here.
      cache: u.cacheCreationInputTokens + u.cacheReadInputTokens,
      total: bucket.totalTokens,
    },
    costUSD: u.estimatedCostUSD,
    timestamp: bucket.bucketTime,
    mode: 'overwrite',
  }
}

/** Minimal fetch surface (injectable for tests). */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

export interface BucketPushResult {
  bucketTime: string
  ok: boolean
  status?: number
  error?: string
}

/**
 * POST every bucket for one provider to token-worker /api/tokens (overwrite mode).
 * One request per bucket; failures are captured per-bucket (never throws).
 */
export async function pushBuckets(
  tokenWorkerUrl: string,
  machineId: string,
  provider: Provider,
  buckets: Iterable<UsageBucket>,
  fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
): Promise<BucketPushResult[]> {
  const url = `${tokenWorkerUrl}/api/tokens`
  const results: BucketPushResult[] = []
  for (const bucket of buckets) {
    const body = buildBucketBody(machineId, provider, bucket)
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (res.ok) {
        results.push({ bucketTime: bucket.bucketTime, ok: true, status: res.status })
      } else {
        results.push({ bucketTime: bucket.bucketTime, ok: false, status: res.status, error: await res.text() })
      }
    } catch (err) {
      results.push({ bucketTime: bucket.bucketTime, ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  }
  return results
}

/** Per-provider scan output: the provider and its accumulated time buckets. */
export interface ProviderBuckets {
  provider: Provider
  buckets: Map<string, UsageBucket>
}

/**
 * Scans local CLI logs and returns per-provider time buckets.
 *
 * Production Claude impl (next integration step): list Claude session files,
 * `readAllUsageEntries(file)` → `bucketUsageByTimestamp(entries, 15m)` from
 * @ist/claude-token-reader (the §3.5 seam), merged across files per bucketTime.
 * Injected here so the producer is testable without that (yet-unpublished) reader.
 */
export type BucketScanner = () => Promise<ProviderBuckets[]>

export interface BucketProducerConfig {
  machineId: string
  tokenWorkerUrl: string
  /** Daemon tick interval (ms). Ignored in --once mode. */
  scanIntervalMs: number
}

/** Run one scan→push cycle and return every bucket's push result (flattened). */
export async function runBucketProducerOnce(
  config: BucketProducerConfig,
  scan: BucketScanner,
  fetchImpl?: FetchLike,
): Promise<BucketPushResult[]> {
  const scanned = await scan()
  const all: BucketPushResult[] = []
  for (const { provider, buckets } of scanned) {
    const r = await pushBuckets(config.tokenWorkerUrl, config.machineId, provider, buckets.values(), fetchImpl)
    all.push(...r)
  }
  return all
}

export interface ProducerHandle {
  /** Stop the daemon timer (no-op in --once mode). */
  stop(): void
}

/**
 * Start the bucket producer. Mirrors the room-token-server agent's lifecycle:
 * an initial tick, then (unless `once`) a setInterval daemon with a stop handle.
 * fetch + scan are injectable so this is exercised without real network/reader.
 */
export async function startBucketProducer(
  config: BucketProducerConfig,
  scan: BucketScanner,
  opts: { once?: boolean; fetchImpl?: FetchLike; log?: (msg: string) => void } = {},
): Promise<ProducerHandle> {
  const log = opts.log ?? ((m: string) => console.log(m))

  const tick = async () => {
    try {
      const results = await runBucketProducerOnce(config, scan, opts.fetchImpl)
      const ok = results.filter(r => r.ok).length
      const failed = results.length - ok
      log(`bucket producer: posted ${ok}/${results.length} bucket(s)${failed ? ` (${failed} failed)` : ''}`)
    } catch (err) {
      log(`bucket producer scan error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  await tick()

  if (opts.once) {
    return { stop: () => {} }
  }

  const timer = setInterval(tick, config.scanIntervalMs)
  return { stop: () => clearInterval(timer) }
}
