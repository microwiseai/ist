/**
 * Token Tracker - Tracks delta token usage from a Claude Code session
 *
 * Use this to monitor a specific session and get incremental token updates.
 */

import { stat } from 'node:fs/promises'
import type { TokenUsage } from './types.js'
import { findSessionFile, getTokenUsageFromFile } from './session-reader.js'

/**
 * Delta token info (change since last check)
 */
export interface TokenDelta {
  inputTokens: number
  outputTokens: number
  cacheCreationTokens: number
  cacheReadTokens: number
  totalTokens: number
  estimatedCostUSD: number
  messageCount: number
}

/**
 * Token tracker for a specific Claude Code session
 *
 * Tracks file changes and calculates delta usage between checks.
 *
 * Usage:
 * ```ts
 * const tracker = new TokenTracker('session-uuid-here')
 *
 * // In your polling loop:
 * const delta = await tracker.getDelta()
 * if (delta) {
 *   console.log(`New tokens: ${delta.totalTokens}`)
 * }
 * ```
 */
export class TokenTracker {
  private sessionId: string
  private filePath: string | null = null
  private lastUsage: TokenUsage | null = null
  private lastFileSize = 0
  private initialized = false

  constructor(sessionId: string) {
    this.sessionId = sessionId
  }

  /**
   * Initialize the tracker by finding the log file
   * Called automatically on first getDelta()
   */
  async init(): Promise<boolean> {
    if (this.initialized) return this.filePath !== null

    this.filePath = await findSessionFile(this.sessionId)
    this.initialized = true

    if (this.filePath) {
      // Get initial usage to establish baseline
      try {
        this.lastUsage = await getTokenUsageFromFile(this.filePath)
        const fileStat = await stat(this.filePath)
        this.lastFileSize = fileStat.size
      } catch {
        // File might not exist yet
      }
    }

    return this.filePath !== null
  }

  /**
   * Get delta token usage since last check
   *
   * @returns Delta usage, or null if:
   *   - Session file not found
   *   - No change since last check
   */
  async getDelta(): Promise<TokenDelta | null> {
    if (!this.initialized) {
      await this.init()
    }

    if (!this.filePath) {
      // Try to find file again (might be created later)
      this.filePath = await findSessionFile(this.sessionId)
      if (!this.filePath) return null
    }

    try {
      // Check if file has changed
      const fileStat = await stat(this.filePath)
      if (fileStat.size === this.lastFileSize && this.lastUsage) {
        return null // No change
      }

      // Read current usage
      const currentUsage = await getTokenUsageFromFile(this.filePath)

      // Calculate delta
      const delta = this.calculateDelta(this.lastUsage, currentUsage)

      // Update state
      this.lastUsage = currentUsage
      this.lastFileSize = fileStat.size

      return delta.totalTokens > 0 ? delta : null
    } catch {
      return null
    }
  }

  /**
   * Get current total usage (not delta)
   */
  async getTotal(): Promise<TokenUsage | null> {
    if (!this.initialized) {
      await this.init()
    }

    if (!this.filePath) {
      this.filePath = await findSessionFile(this.sessionId)
      if (!this.filePath) return null
    }

    try {
      return await getTokenUsageFromFile(this.filePath)
    } catch {
      return null
    }
  }

  /**
   * Reset tracking state (will re-establish baseline on next getDelta)
   */
  reset(): void {
    this.lastUsage = null
    this.lastFileSize = 0
  }

  /**
   * Get the session ID being tracked
   */
  getSessionId(): string {
    return this.sessionId
  }

  /**
   * Check if the tracker found the session file
   */
  hasFile(): boolean {
    return this.filePath !== null
  }

  /**
   * Calculate delta between two usage states
   */
  private calculateDelta(prev: TokenUsage | null, curr: TokenUsage): TokenDelta {
    if (!prev) {
      // First read - return current as delta
      return {
        inputTokens: curr.inputTokens,
        outputTokens: curr.outputTokens,
        cacheCreationTokens: curr.cacheCreationTokens,
        cacheReadTokens: curr.cacheReadTokens,
        totalTokens: curr.totalTokens,
        estimatedCostUSD: curr.estimatedCostUSD,
        messageCount: curr.messageCount,
      }
    }

    return {
      inputTokens: curr.inputTokens - prev.inputTokens,
      outputTokens: curr.outputTokens - prev.outputTokens,
      cacheCreationTokens: curr.cacheCreationTokens - prev.cacheCreationTokens,
      cacheReadTokens: curr.cacheReadTokens - prev.cacheReadTokens,
      totalTokens: curr.totalTokens - prev.totalTokens,
      estimatedCostUSD: Math.round((curr.estimatedCostUSD - prev.estimatedCostUSD) * 10000) / 10000,
      messageCount: curr.messageCount - prev.messageCount,
    }
  }
}
