/**
 * @ist/messenger-events
 *
 * Messenger input-injection event log (JSONL): writer (scope / primitives), reader, retention and
 * size caps. Format: README "Event log format" (v:1).
 */

import {
  configure, scope, current, filePath, logDir, reasonOf, extractTag, guessIstCaller, RETENTION_DAYS,
  DAILY_MAX_MB, TOTAL_MAX_MB, retentionDays, dailyMaxBytes, totalMaxBytes,
} from './writer.js'

export {
  configure, scope, current, filePath, logDir, dayOf, reasonOf, extractTag, guessIstCaller,
  RETENTION_DAYS, DAILY_MAX_MB, TOTAL_MAX_MB, retentionDays, dailyMaxBytes, totalMaxBytes,
  _primitive, _registerHostVersion, _resetForTests,
} from './writer.js'
export { readEvents, daysBetween, isSendEvent, isKeyEvent, isCappedEvent, isOperationEvent } from './reader.js'
export type { ReadEventsOptions, ReadEventsError } from './reader.js'
export { DEFAULT_PREFIXES, stripKnownPrefix } from './prefixes.js'
export type * from './types.js'

/** Facade (same shape basic-messenger has exported as `eventLog` since 0.3.0, plus the cap helpers). */
export const eventLog = {
  configure, scope, current, filePath, logDir, reasonOf, extractTag, guessIstCaller, RETENTION_DAYS,
  DAILY_MAX_MB, TOTAL_MAX_MB, retentionDays, dailyMaxBytes, totalMaxBytes,
}
