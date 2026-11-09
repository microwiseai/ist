/**
 * @ist/istate-events — istate key-change history log (types + writer + reader).
 * Pure leaf: node built-ins only. CommonJS (require()-able; ESM can import it too).
 */

export * from './types'
export {
  HISTORY_CONFIG_ENV,
  resolveHistoryConfigPath,
  normalizeHistoryConfig,
  readHistoryConfig,
} from './config'
export {
  EVENTS_DIR_ENV,
  EVENTS_ENABLE_ENV,
  EVENTS_DEBUG_ENV,
  EVENT_FILE_RE,
  PRUNE_MARKER,
  resolveEventsDir,
  isEventsEnabled,
  utcDay,
  digestValue,
  buildIstateEvent,
  pruneEvents,
  IstateEventLog,
  recordIstateEvent,
  resetDefaultIstateEventLog,
  type IstateEventLogOptions,
} from './writer'
export {
  listIstateEventDays,
  parseIstateEventLine,
  readIstateEvents,
  type ReadIstateEventsOptions,
  type SkippedLine,
  type SkipReason,
} from './reader'
