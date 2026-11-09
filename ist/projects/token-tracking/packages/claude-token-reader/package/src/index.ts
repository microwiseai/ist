/**
 * @ist/claude-token-reader
 *
 * Read token usage from Claude Code JSONL session files
 */

// Types
export type {
  TokenUsage,
  SessionFileInfo,
  RawUsage,
  ModelPricing,
} from './types.js'

export { MODEL_PRICING, getModelPricing } from './types.js'

// Session reader (main API)
export {
  getSessionTokenUsage,
  getTokenUsageFromFile,
  getProjectTokenUsage,
  listProjectSessions,
  listAllSessions,
  findSessionFile,
  getClaudeProjectsDir,
  encodeProjectPath,
  decodeProjectPath,
} from './session-reader.js'

// Adapter contract
export { ClaudeTokenReader } from './adapter.js'

// Token calculator utilities
export {
  aggregateUsage,
  bucketUsageByTimestamp,
  floorToBucketTime,
  calculateEntryCost,
  formatTokenCount,
  formatCost,
} from './token-calculator.js'

// Shared time-bucketing contract (§3.5 reader seam)
export type { UsageBucket } from '@ist/token-reader-types'

// JSONL parser (low-level)
export type { ParsedUsageEntry } from './jsonl-parser.js'
export {
  parseJsonlFile,
  parseJsonlLine,
  readAllUsageEntries,
} from './jsonl-parser.js'

// Token tracker (for real-time delta tracking)
export type { TokenDelta } from './token-tracker.js'
export { TokenTracker } from './token-tracker.js'
