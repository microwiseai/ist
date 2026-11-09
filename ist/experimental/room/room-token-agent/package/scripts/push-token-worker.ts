/**
 * C step 2 producer (experiment): read REAL local 4-CLI usage and POST per-provider
 * buckets to the token-worker (CF+D1) /api/tokens ingestion.
 *
 * Reuses the agent's scanAllProviders (token-stats-core scanAllCliProviders) which
 * already returns one snapshot per provider. Each snapshot's cumulative total is sent
 * as a provider-tagged bucket — this proves real per-provider data ingests and surfaces
 * in the per-provider ranking. (Cumulative-into-now-bucket; true windowing = delta model,
 * a later refinement — see RANKING-CONSOLIDATION-PLAN.md C step 2.)
 *
 * Each (machine, provider, bucket) is POSTed with mode:'overwrite' by default, so the
 * scan is idempotent — re-running this script replaces the bucket value instead of adding
 * to it (no double-counting). Pass --accumulate to opt into the additive (legacy) behaviour.
 *
 * Usage:
 *   npx tsx scripts/push-token-worker.ts <userId> [tokenWorkerUrl] [--accumulate]
 */
import { scanAllProviders } from '../src/index.js'
import type { Provider } from '../src/index.js'

const argv = process.argv.slice(2)
const flags = argv.filter(a => a.startsWith('--'))
const positional = argv.filter(a => !a.startsWith('--'))

const userId = positional[0]
const tokenWorkerUrl = positional[1] || process.env.TOKEN_WORKER_URL || 'http://localhost:8788'
// Idempotent seeding by default; --accumulate restores additive upserts.
const mode: 'overwrite' | 'accumulate' = flags.includes('--accumulate') ? 'accumulate' : 'overwrite'

if (!userId) {
  console.error('usage: tsx scripts/push-token-worker.ts <userId> [tokenWorkerUrl] [--accumulate]')
  process.exit(1)
}

const providers: Provider[] = ['claude', 'codex', 'gemini', 'cursor']

const snapshots = await scanAllProviders(providers)
console.log(`scanned ${snapshots.length} provider(s) with usage; posting to ${tokenWorkerUrl} (mode=${mode})\n`)

for (const s of snapshots) {
  const body = {
    machineId: userId,
    provider: s.provider,
    tokens: {
      input: s.inputTokens,
      output: s.outputTokens,
      cache: (s.cacheCreationInputTokens ?? 0) + (s.cacheReadInputTokens ?? 0),
      total: s.totalTokens,
    },
    costUSD: s.estimatedCostUSD ?? 0,
    mode,
  }
  const res = await fetch(`${tokenWorkerUrl}/api/tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  console.log(
    `  ${s.provider.padEnd(7)} total=${s.totalTokens.toLocaleString().padStart(15)} ` +
    `cost=$${(s.estimatedCostUSD ?? 0).toFixed(2)} -> ${res.status} ${await res.text()}`,
  )
}
console.log('\ndone.')
