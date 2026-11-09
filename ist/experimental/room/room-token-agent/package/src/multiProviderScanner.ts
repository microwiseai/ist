/**
 * Multi-provider bucket scanner — combines per-provider §3.5 seams into one
 * BucketScanner for the producer. Each provider is scanned independently and
 * emitted under its own provider key (NO cross-provider summing):
 *
 *   claude → per-entry (accurate)            createClaudeBucketScanner
 *   gemini → per-entry (accurate)            @ist/gemini-token-reader scanGeminiBuckets
 *   codex  → session-level (COARSE)          @ist/codex-token-reader scanCodexBuckets
 *   cursor → no reader seam → not scanned    (tab shows empty; value 0)
 *
 * Provider scan fns are injectable so the combiner is unit-testable without real
 * fs. A provider that throws or yields no buckets is simply omitted.
 */
import { createClaudeBucketScanner } from './claudeBucketScanner.js'
import { scanGeminiBuckets } from '@ist/gemini-token-reader'
import { scanCodexBuckets } from '@ist/codex-token-reader'
import type { Provider } from './types.js'
import type { BucketScanner, ProviderBuckets, UsageBucket } from './bucketProducer.js'

type BucketMap = Map<string, UsageBucket>

export interface MultiScanDeps {
  /** claude scanner (default: real per-entry scanner). */
  claude?: BucketScanner
  /** gemini per-entry bucket scan (default: reader scanGeminiBuckets). */
  geminiScan?: (bucketMs?: number) => Promise<BucketMap>
  /** codex session-coarse bucket scan (default: reader scanCodexBuckets). */
  codexScan?: (bucketMs?: number) => Promise<BucketMap>
}

const FIFTEEN_MIN_MS = 15 * 60 * 1000

/**
 * Build a BucketScanner that scans claude + gemini + codex and returns one
 * ProviderBuckets entry per provider that has data.
 */
export function createAllProvidersBucketScanner(
  deps: MultiScanDeps = {},
  bucketMs: number = FIFTEEN_MIN_MS,
): BucketScanner {
  const claudeScanner = deps.claude ?? createClaudeBucketScanner()
  const geminiScan = deps.geminiScan ?? ((ms?: number) => scanGeminiBuckets(ms) as Promise<BucketMap>)
  const codexScan = deps.codexScan ?? ((ms?: number) => scanCodexBuckets(ms) as Promise<BucketMap>)

  return async (): Promise<ProviderBuckets[]> => {
    const out: ProviderBuckets[] = []

    // claude (per-entry)
    try {
      out.push(...(await claudeScanner()))
    } catch { /* skip provider on error */ }

    // gemini (per-entry)
    try {
      const g = await geminiScan(bucketMs)
      if (g.size > 0) out.push({ provider: 'gemini' as Provider, buckets: g })
    } catch { /* skip */ }

    // codex (session-coarse)
    try {
      const c = await codexScan(bucketMs)
      if (c.size > 0) out.push({ provider: 'codex' as Provider, buckets: c })
    } catch { /* skip */ }

    return out
  }
}
