/**
 * @ist/messenger-inbox - Type definitions
 */

/** Inbox message */
export interface InboxMessage {
  id: string
  from: string
  to: string
  content: string
  timestamp: number
  /** Optional metadata */
  meta?: {
    priority?: 'normal' | 'high'
    retryCount?: number
  }
}

/** Delivery result */
export interface DeliveryResult {
  delivered: boolean
  messageId: string
  error?: string
}

/** Processor options */
export interface ProcessorOptions {
  /** Check interval in ms (default: 5000) */
  checkInterval?: number
  /** Max retries per message (default: 3) */
  maxRetries?: number
  /** Retry delay in ms (default: 2000) */
  retryDelay?: number
}
