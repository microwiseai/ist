/**
 * @ist/room-token-agent — public library surface.
 *
 * The package's primary entry point is the `room-token-agent` CLI (see
 * `bin` → `dist/cli.js`). This barrel exposes the underlying pieces for
 * programmatic use (e.g. embedding the scanner/pusher in another tool).
 */

export { startAgent } from './agent.js'
export { loadConfig } from './config.js'
export { scanAllProviders } from './scanner.js'
export { pushTokens } from './pusher.js'
export type { PushResult } from './pusher.js'
export type { AgentConfig, Provider, TokenSnapshot } from './types.js'

// §3.5 bucket producer — idempotent per-(provider, 15-min bucket) POST to token-worker
export {
  buildBucketBody,
  pushBuckets,
  runBucketProducerOnce,
  startBucketProducer,
} from './bucketProducer.js'
export type {
  UsageBucket,
  TokenWorkerBucketBody,
  BucketPushResult,
  BucketScanner,
  ProviderBuckets,
  BucketProducerConfig,
  ProducerHandle,
  FetchLike,
} from './bucketProducer.js'

// Real Claude scanner wiring for the bucket producer (reader §3.5 seam, linked)
export {
  createClaudeBucketScanner,
  mergeBuckets,
  bucketUsageByTimestamp,
  floorToBucketTime,
} from './claudeBucketScanner.js'
export type { ClaudeReaderDeps } from './claudeBucketScanner.js'

// Multi-provider scanner (claude per-entry + gemini per-entry + codex coarse)
export { createAllProvidersBucketScanner } from './multiProviderScanner.js'
export type { MultiScanDeps } from './multiProviderScanner.js'
