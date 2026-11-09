/**
 * @ist/messenger-inbox - Inbox Processor
 *
 * NEW: Auto-delivers queued messages when target becomes ready.
 * This is the missing feature from legacy InboxNotifier.
 */

import { BasicSender } from '@ist/basic-messenger'
import { isSessionWaiting } from '@ist/messenger-status'
import { InboxManager } from './manager'
import { InboxMessage, DeliveryResult, ProcessorOptions } from './types'

const DEFAULT_CHECK_INTERVAL = 5000 // 5 seconds
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_RETRY_DELAY = 2000

/**
 * Inbox Processor - Auto-delivers queued messages
 *
 * Usage:
 *   const processor = new InboxProcessor()
 *   processor.start()  // Start background processing
 *   processor.stop()   // Stop processing
 */
export class InboxProcessor {
  private inbox: InboxManager
  private sender: BasicSender
  private options: Required<ProcessorOptions>
  private timer: NodeJS.Timeout | null = null
  private processing = false

  constructor(options?: ProcessorOptions) {
    this.inbox = new InboxManager()
    this.sender = new BasicSender()
    this.options = {
      checkInterval: options?.checkInterval ?? DEFAULT_CHECK_INTERVAL,
      maxRetries: options?.maxRetries ?? DEFAULT_MAX_RETRIES,
      retryDelay: options?.retryDelay ?? DEFAULT_RETRY_DELAY,
    }
  }

  /**
   * Start background processing
   */
  start(): void {
    if (this.timer) return

    // Initial check
    this.processAll()

    // Periodic check
    this.timer = setInterval(() => {
      this.processAll()
    }, this.options.checkInterval)
  }

  /**
   * Stop background processing
   */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /**
   * Process all sessions with pending messages
   */
  async processAll(): Promise<DeliveryResult[]> {
    if (this.processing) return []
    this.processing = true

    const results: DeliveryResult[] = []

    try {
      const sessions = this.inbox.listSessions()

      for (const session of sessions) {
        const result = await this.processSession(session)
        if (result) {
          results.push(result)
        }
      }
    } finally {
      this.processing = false
    }

    return results
  }

  /**
   * Process a single session's inbox
   * Delivers oldest message if target is ready
   */
  async processSession(session: string): Promise<DeliveryResult | null> {
    const message = this.inbox.peek(session)
    if (!message) return null

    // Check if target is ready (not waiting)
    const waitingState = await isSessionWaiting(session)

    if (waitingState.waiting) {
      // Target still busy, skip
      return null
    }

    // Target is ready, deliver the message
    return this.deliverMessage(message)
  }

  /**
   * Deliver a single message
   */
  async deliverMessage(message: InboxMessage): Promise<DeliveryResult> {
    const retryCount = message.meta?.retryCount ?? 0

    try {
      const result = await this.sender.send(message.to, message.content)

      if (result.success) {
        // Success - remove from inbox
        this.inbox.remove(message.to, message.id)
        return {
          delivered: true,
          messageId: message.id,
        }
      }

      // Failed - handle retry
      return this.handleDeliveryFailure(message, result.error)
    } catch (error) {
      return this.handleDeliveryFailure(
        message,
        error instanceof Error ? error.message : String(error)
      )
    }
  }

  /**
   * Handle delivery failure with retry logic
   */
  private handleDeliveryFailure(
    message: InboxMessage,
    error?: string
  ): DeliveryResult {
    const retryCount = (message.meta?.retryCount ?? 0) + 1

    if (retryCount >= this.options.maxRetries) {
      // Max retries reached - remove from inbox (give up)
      this.inbox.remove(message.to, message.id)
      return {
        delivered: false,
        messageId: message.id,
        error: `Max retries (${this.options.maxRetries}) reached: ${error}`,
      }
    }

    // Update retry count in message file
    // (In production, we'd update the file. For now, just return failure)
    return {
      delivered: false,
      messageId: message.id,
      error: `Retry ${retryCount}/${this.options.maxRetries}: ${error}`,
    }
  }

  /**
   * Process a specific session once (for manual triggering)
   */
  async processOnce(session: string): Promise<DeliveryResult | null> {
    return this.processSession(session)
  }

  /**
   * Get inbox manager instance
   */
  get manager(): InboxManager {
    return this.inbox
  }
}

/**
 * One-shot process all inboxes
 */
export async function processAllInboxes(): Promise<DeliveryResult[]> {
  const processor = new InboxProcessor()
  return processor.processAll()
}
