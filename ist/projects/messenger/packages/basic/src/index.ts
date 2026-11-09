/**
 * @ist/basic-messenger
 *
 * Minimal tmux-based messaging for AI CLI sessions.
 * Fire-and-forget send, session resolution, pure tmux operations.
 */

// Classes
export { BasicSender } from './sender'
export { SessionResolver } from './resolver'

// Convenience functions
export { send } from './sender'

// Low-level tmux operations
export * as tmux from './tmux'

// Input-injection event log (JSONL) — see README "Event log format"
export { eventLog } from './eventLog'
export type {
  EventScopeContext,
  EventRecord,
  EventLogConfig,
  EventVia,
  EventFromSrc,
  EventCallerSrc,
  EventStage,
  EventResultFields,
} from './eventLog'

// Types
export * from './types'
