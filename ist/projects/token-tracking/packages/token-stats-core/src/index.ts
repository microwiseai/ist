/**
 * @ist/token-stats-core
 * Token statistics core library
 */

// Types
export type {
  SessionInfo,
  TokenUsage,
  SessionStats,
  AggregatedStats,
  StatsFilter,
  StoredStats,
  SessionMapping,
  IstSessionMetadata,
  DailyStats,
  HourlyStats,
  Summary,
} from './types.js';

// Session Mapper
export {
  listIstSessions,
  getClaudeSessionId,
  getSessionStats,
  getAllSessionStats,
  getAllSessionStatsWithNames,
  type SessionStatsWithName,
} from './session-mapper.js';

// Stats Calculator
export {
  filterSessions,
  calculateAggregatedStats,
  getDailyStats,
  getHourlyStats,
  getSummary,
  sumTokenUsage,
  totalTokenCount,
} from './stats-calculator.js';

// Local Store
export { LocalStore, type LocalStoreOptions } from './local-store.js';

// Push Session
export {
  pushSession,
  type PushSessionOptions,
  type PushSessionResult,
} from './push-session.js';

// CLI scanners
export {
  scanCliProvider,
  scanAllCliProviders,
} from './cli-scanner.js';

// Token reader registry
export {
  registerTokenReader,
  registerTokenReaders,
  clearTokenReaders,
  getRegisteredTokenReader,
  listRegisteredTokenReaders,
  scanRegisteredTokenProvider,
  scanRegisteredTokenReaders,
} from './reader-registry.js';
export { registerDefaultTokenReaders } from './default-readers.js';

export {
  estimateTokensFromText,
  type TokenEstimate,
  type TokenEstimateOptions,
} from './token-estimator.js';
