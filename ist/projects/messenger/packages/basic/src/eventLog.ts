/**
 * @ist/basic-messenger - Input-injection event log (re-export shim)
 *
 * Since 0.4.0 the event log lives in @ist/messenger-events (writer, reader, retention/size caps).
 * This module re-exports it so existing imports keep working, and registers this package as the
 * log's host so the `ver` field keeps meaning "@ist/basic-messenger version".
 *
 * Format and env vars: @ist/messenger-events README "Event log format".
 */

import { readFileSync } from 'fs'
import { join } from 'path'
import { _registerHostVersion } from '@ist/messenger-events'

_registerHostVersion(() => {
  try {
    return JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8')).version ?? null
  } catch {
    return null
  }
})

export {
  eventLog,
  configure,
  scope,
  current,
  filePath,
  logDir,
  reasonOf,
  extractTag,
  guessIstCaller,
  RETENTION_DAYS,
  _primitive,
  _resetForTests,
} from '@ist/messenger-events'

export type {
  EventVia,
  EventFromSrc,
  EventCallerSrc,
  EventStage,
  EventResultFields,
  EventScopeContext,
  EventRecord,
  EventLogConfig,
} from '@ist/messenger-events'
