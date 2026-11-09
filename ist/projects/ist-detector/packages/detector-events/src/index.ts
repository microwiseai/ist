/**
 * @ist/detector-events — detector event log (types + writer + reader).
 * Pure leaf: no runtime dependencies besides node built-ins.
 */
export * from './types.js'
export {
  EventLog,
  type EventLogOptions,
  EVENT_LOG_FILE_RE,
  resolveEventLogDir,
  resolveRetentionDays,
  resolveMaxDayBytes,
  resolveMaxTotalBytes,
  resolveHeartbeatSec,
  repairEventLogTail,
  pruneEventLogs,
  sanitizeRetentionDays,
  sanitizeCapBytes,
  utcDay,
  newRunId,
} from './writer.js'
export {
  readEvents,
  listEventLogDays,
  parseEventLine,
  type ReadEventsOptions,
  type SkippedLine,
  type SkipReason,
} from './reader.js'
