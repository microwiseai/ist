/**
 * CursorDetector - Cursor Agent CLI Status Detection
 *
 * Extends BaseDetector with Cursor-specific detection logic.
 * Cursor uses "ctrl+c to stop" as busy indicator.
 * Waiting prompts: (y) (enter), keep (n), auto (shift+tab)
 */

import type { PrimaryStatus, DetectorOptions } from '@ist/patterns-core'
import { BaseDetector } from '@ist/patterns-core'
import { CursorPatterns } from './CursorPatterns.js'

export class CursorDetector extends BaseDetector {
  // Cursor-specific: streaming indicators
  private readonly STREAMING_PATTERN = /[⬢⬡]\s*(Generating|Running)/

  constructor(options: DetectorOptions = {}) {
    super('cursor', new CursorPatterns(), options)
  }

  needsAnsiAnalysis(output: string): boolean {
    const tailContent = this.getTailContent(output)
    const hasActive = this.patterns.isThinking(tailContent)
    const hasPotentialPermission =
      tailContent.includes('(y)') ||
      tailContent.includes('keep') ||
      tailContent.includes('auto')
    return hasActive && hasPotentialPermission
  }

  protected detectPrimaryStatusRaw(
    tailContent: string,
    ansiOutput?: string,
    rawLogTail?: string
  ): { status: PrimaryStatus; reason: string } {
    const last5Lines = this.getLastNLines(tailContent, 5)
    const last10Lines = this.getLastNLines(tailContent, 10)
    const last15Lines = this.getLastNLines(tailContent, 15)
    const last20Lines = this.getLastNLines(tailContent, 20)

    // 0. Prompt area permission check (highest priority)
    const { content: promptArea } = this.extractPromptArea(tailContent)
    if (promptArea) {
      if (this.patterns.hasPermissionPrompt(promptArea)) {
        return { status: 'waiting', reason: 'permission prompt in prompt area (priority)' }
      }
    }

    // 1. Position-based check
    const lastActiveLine = this.patterns.getLastActiveIndicatorLine?.(tailContent) ?? -1
    const lastPermissionLine = this.patterns.getLastPermissionLine?.(tailContent) ?? -1

    if (lastActiveLine >= 0 && !this.patterns.isStopped(last5Lines)) {
      if (lastPermissionLine < 0 || lastActiveLine > lastPermissionLine) {
        this.consecutiveIdleCount = 0
        return {
          status: 'active',
          reason: `active indicator at line ${lastActiveLine} (permission at ${lastPermissionLine})`
        }
      }
    }

    // 2. Fast path: Active indicator in last 10 lines
    if (this.patterns.isThinking(last10Lines) && !this.patterns.isStopped(last5Lines)) {
      this.consecutiveIdleCount = 0
      return { status: 'active', reason: 'ctrl+c to stop in last 10 lines' }
    }

    // 3. Stopped/Idle check (→ Add a follow-up prompt)
    if (this.patterns.isStopped(last5Lines)) {
      this.consecutiveIdleCount++
      return { status: 'idle', reason: 'idle prompt detected in last 5 lines' }
    }

    // 4. Check for streaming indicator (⬢/⬡)
    if (this.STREAMING_PATTERN.test(last10Lines)) {
      if (!this.patterns.hasPermissionPrompt(last10Lines)) {
        this.consecutiveIdleCount = 0
        return { status: 'active', reason: 'streaming indicator (⬢/⬡) in last 10 lines' }
      }
    }

    // 5. Active indicators in last 20 lines with stale check
    if (this.patterns.isThinking(last20Lines)) {
      if (rawLogTail) {
        const rawLogLast20 = rawLogTail.split('\n').slice(-20).join('\n')
        if (!this.patterns.isThinking(rawLogLast20)) {
          this.consecutiveIdleCount++
          return { status: 'idle', reason: 'stale indicator (tmux only, not in raw log)' }
        }
      }

      this.consecutiveIdleCount = 0

      // ANSI disambiguation
      if (ansiOutput && this.isPermissionInUserPrompt(ansiOutput, tailContent)) {
        return { status: 'active', reason: 'active indicator (permission text in user prompt)' }
      }

      return { status: 'active', reason: 'ctrl+c to stop detected (last 20 lines)' }
    }

    // 6. Fallback permission prompts
    if (!promptArea && this.patterns.hasPermissionPrompt(last15Lines)) {
      return { status: 'waiting', reason: 'permission prompt in last 15 lines (fallback)' }
    }

    // 7. Stable idle transition
    if (this.lastPrimary === 'active') {
      this.consecutiveIdleCount++
      if (this.consecutiveIdleCount < 1) {
        return { status: 'active', reason: `waiting for stable idle (${this.consecutiveIdleCount}/1)` }
      }
    }

    // 8. Queued active state detection
    if (ansiOutput) {
      const queuedResult = this.detectQueuedActiveState(ansiOutput, tailContent)
      if (queuedResult.isQueuedActive) {
        this.consecutiveIdleCount = 0
        return { status: 'active', reason: queuedResult.reason }
      }
    }

    // 9. Default: idle
    if (this.unchangedCount >= 15) {
      return { status: 'idle', reason: 'no active indicators (stable)' }
    }

    return { status: 'idle', reason: 'no active indicators' }
  }
}
