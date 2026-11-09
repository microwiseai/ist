/**
 * @ist/messenger-inbox
 *
 * Message queue with auto-delivery.
 * When target is busy, messages are queued.
 * When target becomes ready, messages are auto-delivered.
 */

export { InboxManager } from './manager'
export { InboxProcessor, processAllInboxes } from './processor'
export * from './types'
