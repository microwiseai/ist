#!/usr/bin/env node
/**
 * room-token-producer CLI — runs the §3.5 bucket producer (scan Claude logs →
 * per-(provider, 15-min bucket) idempotent overwrite POST to token-worker).
 *
 * Separate entry from the legacy room-token-server agent (cli.ts) and the
 * cumulative one-shot (scripts/push-token-worker.ts) — both left untouched.
 *
 *   room-token-producer <machineId> [tokenWorkerUrl] [--once] [--interval <ms>]
 */
import { startBucketProducer, type BucketProducerConfig } from './bucketProducer.js'
import { createAllProvidersBucketScanner } from './multiProviderScanner.js'

export interface ProducerCliArgs {
  machineId?: string
  config: BucketProducerConfig
  once: boolean
}

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000 // 15 min — match the bucket width

/** Pure arg parser (exported for tests). */
export function parseProducerArgs(argv: string[]): ProducerCliArgs {
  const flags = argv.filter(a => a.startsWith('--'))
  const positional = argv.filter(a => !a.startsWith('--'))

  const once = flags.includes('--once')
  const intervalIdx = argv.indexOf('--interval')
  const scanIntervalMs = intervalIdx >= 0 && argv[intervalIdx + 1]
    ? parseInt(argv[intervalIdx + 1], 10)
    : DEFAULT_INTERVAL_MS

  const machineId = positional[0]
  const tokenWorkerUrl =
    positional[1] || process.env.TOKEN_WORKER_URL || 'http://localhost:8788'

  return {
    machineId,
    once,
    config: { machineId: machineId ?? '', tokenWorkerUrl, scanIntervalMs },
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const { machineId, config, once } = parseProducerArgs(argv)
  if (!machineId) {
    console.error('usage: room-token-producer <machineId> [tokenWorkerUrl] [--once] [--interval <ms>]')
    process.exit(1)
  }
  console.log(`room-token-producer → ${config.tokenWorkerUrl} (mode=${once ? 'once' : `daemon ${config.scanIntervalMs}ms`})`)
  const handle = await startBucketProducer(config, createAllProvidersBucketScanner(), { once })
  if (!once) {
    const shutdown = () => { handle.stop(); console.log('\nstopped.'); process.exit(0) }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  }
}

// Run only when invoked directly (not when imported by tests).
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => { console.error('Fatal:', err); process.exit(1) })
}
