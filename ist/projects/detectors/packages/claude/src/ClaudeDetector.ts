/**
 * ClaudeDetector - Claude Code Status Detection (Stateless)
 *
 * Pure function-style detector: same input always produces same output.
 * No internal state affects detection results.
 *
 * Key features:
 * 1. 100-line tail window for detection
 * 2. Position-based priority: more recent patterns win
 * 3. Lazy ANSI analysis only when needed
 * 4. Gray background detection for user prompt area
 * 5. Queued active state detection (long prompts push indicators out of window)
 */

import type {
  SessionStatus,
  PrimaryStatus,
  HealthState,
  DetectionReason,
  DetectorOptions,
  IStatusDetector,
  IExtendedPatternProvider
} from '@ist/patterns-core'
import { ClaudePatterns } from './ClaudePatterns.js'

/**
 * Pattern provider that can classify the bottom-most spinner-form line.
 * Optional method layered on top of the core IExtendedPatternProvider so the
 * detector can consume it without a change to the shared @ist/patterns-core type.
 */
interface ISpinnerAwareProvider extends IExtendedPatternProvider {
  getLastSpinnerLine?(content: string): { index: number; kind: 'live' | 'done' } | null
}

export class ClaudeDetector implements IStatusDetector {
  private readonly cliType: string
  private readonly tailWindowSize: number
  private readonly debug: boolean
  private readonly patterns: IExtendedPatternProvider

  // Tracking state (does NOT affect detection results)
  private previousOutput: string = ''
  private unchangedCount: number = 0
  private lastPrimary: PrimaryStatus = 'idle'

  // ANSI patterns for user prompt detection
  private readonly GRAY_BG_PATTERN = /\x1b\[48;2;[4-6][0-9];[4-6][0-9];[4-6][0-9]m/
  private readonly USER_INPUT_PATTERN = /^[>❯]\s+\S/m

  constructor(options: DetectorOptions = {}) {
    this.cliType = options.cliType ?? 'claude'
    this.tailWindowSize = options.tailWindowSize ?? 100
    this.debug = options.debug ?? false
    this.patterns = (options.patternProvider as IExtendedPatternProvider) ?? new ClaudePatterns()

    if (this.debug) {
      console.log(`[ClaudeDetector] Initialized for CLI type: ${this.cliType}`)
    }
  }

  /**
   * Get content tail for detection
   */
  private getTailContent(output: string): string {
    const lines = output.split('\n')
    return lines.slice(-this.tailWindowSize).join('\n')
  }

  /**
   * Get last N lines as string
   */
  private getLastNLines(content: string, n: number): string {
    const lines = content.split('\n')
    return lines.slice(-n).join('\n')
  }

  /**
   * Check if ANSI analysis is needed for accurate detection
   */
  needsAnsiAnalysis(output: string): boolean {
    const tailContent = this.getTailContent(output)

    const hasActive =
      this.patterns.isThinking(tailContent) || this.patterns.isHookRunning(tailContent)

    const hasPotentialPermission =
      tailContent.includes('Yes') ||
      tailContent.includes('❯') ||
      tailContent.includes('y/n')

    return hasActive && hasPotentialPermission
  }

  /**
   * Detect session status from terminal output.
   * Stateless: same (output, ansiOutput, rawLogTail) → same result.
   */
  detect(output: string, ansiOutput?: string, rawLogTail?: string): SessionStatus {
    this.updateUnchangedCount(output)

    const tailContent = this.getTailContent(output)

    // Detect user input (stateless - just pattern match)
    const userInputDetected = this.USER_INPUT_PATTERN.test(tailContent)

    // Detect primary status (pure function of inputs)
    const { status: primary, reason: primaryReason } = this.detectPrimaryStatusRaw(
      tailContent,
      ansiOutput,
      rawLogTail
    )

    // Build reason object
    const reason: DetectionReason = {}
    if (primaryReason) reason.primary = primaryReason

    // Update tracking state (after detection, so it cannot influence result)
    this.lastPrimary = primary

    const result: SessionStatus = {
      cliType: this.cliType,
      primary,
      health: 'ALIVE' as HealthState,
      timestamp: new Date().toISOString(),
      unchangedCount: this.unchangedCount,
      reason: Object.keys(reason).length > 0 ? reason : undefined,
      tailContent,
      userInputDetected,
      userInputTimestamp: undefined,

      // Convenience flags
      isReady: primary === 'idle',
      isProcessing: primary === 'active',
      isIdle: primary === 'idle'
    }

    return result
  }

  /**
   * Primary status detection with position-based priority.
   * Pure function: depends only on arguments, not on instance state.
   *
   * Priority order:
   * 0. Prompt area permission check (highest - prevents flickering)
   * 1. Spinner-form recency: classify the bottom-most spinner-form line.
   *      LIVE form  -> active (turn in progress)
   *      DONE form  -> turn complete; gate the stale-tolerant fallbacks below
   * 2. Fast path: Active indicator in last 10 lines        (gated by turn-complete)
   * 3. Stopped/Interrupted indicator in last 5 lines
   * 4. Explicit permission prompts (y/n) in last 15 lines
   * 5. Active indicators with ANSI disambiguation (last 20) (gated by turn-complete)
   * 6. Recent permission prompts (last 15 lines)
   * 7. Strict permission prompts (menu selectors)
   * 8. Queued active state detection
   * 9. Default idle
   */
  private detectPrimaryStatusRaw(
    tailContent: string,
    ansiOutput?: string,
    rawLogTail?: string
  ): { status: PrimaryStatus; reason: string } {
    const last5Lines = this.getLastNLines(tailContent, 5)
    const last10Lines = this.getLastNLines(tailContent, 10)
    const last15Lines = this.getLastNLines(tailContent, 15)
    const last20Lines = this.getLastNLines(tailContent, 20)

    // 0. Prompt area permission check (highest priority)
    const promptArea = this.extractPromptArea(tailContent)
    if (promptArea) {
      if (this.hasExplicitYesNoPrompt(promptArea)) {
        return { status: 'waiting', reason: 'explicit y/n prompt in prompt area (priority)' }
      }
      if (this.patterns.hasPermissionPrompt(promptArea)) {
        return { status: 'waiting', reason: 'permission prompt in prompt area (priority)' }
      }
      if (this.patterns.hasQuestionPrompt(promptArea)) {
        return { status: 'waiting', reason: 'question prompt in prompt area (priority)' }
      }
    }

    // 1. Spinner-form recency (DONE-indicator model — replaces the old magic-number
    //    distance guard). Claude Code renders exactly one spinner line above the
    //    input box; when a turn finishes the LIVE spinner is replaced IN PLACE by a
    //    DONE summary ("✻ Worked for 7m 35s"). So the bottom-most spinner-form line
    //    *is* the current state, regardless of how far it sits from the window end
    //    (queued messages can push it up but it stays the lowest spinner-form line).
    //
    //      LIVE -> turn in progress -> active (honor permission ordering).
    //      DONE -> turn complete -> set a gate so the stale-tolerant active
    //              fallbacks (Step 2 / Step 5) cannot resurrect a leftover live
    //              spinner that still lingers higher up in tmux scrollback.
    let turnComplete = false
    const spinner =
      (this.patterns as ISpinnerAwareProvider).getLastSpinnerLine?.(tailContent) ?? null

    if (spinner) {
      if (spinner.kind === 'live' && !this.patterns.isStopped(last5Lines)) {
        const lastPermissionLine = this.patterns.getLastPermissionLine?.(tailContent) ?? -1
        if (lastPermissionLine < 0 || spinner.index > lastPermissionLine) {
          return { status: 'active', reason: 'live spinner (turn in progress)' }
        }
      } else if (spinner.kind === 'done') {
        turnComplete = true
      }
    }

    // 2. Fast path: Active indicator in last 10 lines (suppressed once the turn is
    //    known complete — a done-summary is the bottom-most spinner-form line).
    const hasVeryRecentActive =
      !turnComplete &&
      (this.patterns.isThinking(last10Lines) || this.patterns.isHookRunning(last10Lines))

    if (hasVeryRecentActive && !this.patterns.isStopped(last5Lines)) {
      if (this.patterns.isThinking(last10Lines)) {
        return { status: 'active', reason: 'thinking indicator in last 10 lines' }
      }
      return { status: 'active', reason: 'hook running in last 10 lines' }
    }

    // 3. Stopped/Interrupted check
    if (this.patterns.isStopped(last5Lines)) {
      return { status: 'idle', reason: 'stopped or interrupted indicator in last 5 lines' }
    }

    // 4. Fallback: Explicit (y/n) prompts
    if (!promptArea && this.hasExplicitYesNoPrompt(last15Lines)) {
      return { status: 'waiting', reason: 'explicit y/n prompt in last 15 lines (fallback)' }
    }

    // 5. Active indicators in last 20 lines (also gated by turn-complete).
    const hasActiveIndicator =
      !turnComplete &&
      (this.patterns.isThinking(last20Lines) || this.patterns.isHookRunning(last20Lines))

    if (hasActiveIndicator) {
      // Check stale indicator using raw log comparison
      if (rawLogTail) {
        const rawLogLast20 = rawLogTail.split('\n').slice(-20).join('\n')
        const hasActiveInRawLog =
          this.patterns.isThinking(rawLogLast20) || this.patterns.isHookRunning(rawLogLast20)

        if (!hasActiveInRawLog) {
          return { status: 'idle', reason: 'stale indicator (tmux only, not in raw log)' }
        }
      }

      // Check for potential permission text with ANSI
      const hasPotentialPermission =
        last20Lines.includes('Yes') ||
        last20Lines.includes('❯') ||
        last20Lines.includes('y/n')

      if (hasPotentialPermission && ansiOutput) {
        if (this.isPermissionInUserPrompt(ansiOutput, tailContent)) {
          return { status: 'active', reason: 'active indicator (permission text in user prompt)' }
        }
      }

      if (this.patterns.isThinking(last20Lines)) {
        return { status: 'active', reason: 'thinking indicator detected (last 20 lines)' }
      }
      return { status: 'active', reason: 'hook running detected (last 20 lines)' }
    }

    // 6. Fallback permission prompts
    if (!promptArea && this.patterns.hasPermissionPrompt(last15Lines)) {
      return { status: 'waiting', reason: 'permission prompt in last 15 lines (fallback)' }
    }

    // 7. Fallback question prompts
    if (!promptArea && this.patterns.hasQuestionPrompt(last15Lines)) {
      return { status: 'waiting', reason: 'question prompt in last 15 lines (fallback)' }
    }

    // 8. Queued active state detection
    if (ansiOutput) {
      const queuedResult = this.detectQueuedActiveState(ansiOutput, tailContent)
      if (queuedResult.isQueuedActive) {
        return { status: 'active', reason: queuedResult.reason }
      }
    }

    // 9. Default: idle
    return {
      status: 'idle',
      reason: turnComplete
        ? 'turn complete: done-summary is last spinner'
        : 'no active indicators'
    }
  }

  /**
   * Check for explicit (y/n) prompts
   */
  private hasExplicitYesNoPrompt(content: string): boolean {
    return /\(y\/n\)/i.test(content) || /\(yes\/no\)/i.test(content)
  }

  /**
   * Find user prompt lines (gray background) in ANSI content
   */
  private findUserPromptLines(ansiContent: string): number[] {
    const lines = ansiContent.split('\n')
    const promptLines: number[] = []

    lines.forEach((line, i) => {
      if (this.GRAY_BG_PATTERN.test(line)) {
        promptLines.push(i)
      }
    })

    return promptLines
  }

  /**
   * Check if permission text is in user prompt area (false positive)
   */
  private isPermissionInUserPrompt(ansiContent: string, cleanContent: string): boolean {
    const userPromptLines = this.findUserPromptLines(ansiContent)
    if (userPromptLines.length === 0) return false

    const cleanLines = cleanContent.split('\n')

    for (const lineNum of userPromptLines) {
      const line = cleanLines[lineNum]
      if (line && (line.includes('Yes') || line.includes('❯') || /\(y\/n\)/i.test(line))) {
        return true
      }
    }

    return false
  }

  /**
   * Detect queued active state (long prompt pushes indicator out of window)
   *
   * This handles the edge case where:
   * 1. User types a long prompt (fills screen with gray background)
   * 2. Active indicator is pushed above the visible window
   * 3. Without this, detector would incorrectly report 'idle'
   *
   * Detection logic:
   * 1. Check for gray background in last 30 ANSI lines (indicates user prompt)
   * 2. Find start of gray background block
   * 3. Search for active indicator ABOVE the gray block
   * 4. If found and not stopped, report 'active' with special reason
   */
  private detectQueuedActiveState(
    ansiOutput: string,
    tailContent: string
  ): { isQueuedActive: boolean; reason: string } {
    const ansiLines = ansiOutput.split('\n')
    const last30AnsiLines = ansiLines.slice(-30)

    // Check if there's gray background in recent lines
    const hasGrayBgInLast30 = last30AnsiLines.some((line) => this.GRAY_BG_PATTERN.test(line))

    if (!hasGrayBgInLast30) {
      return { isQueuedActive: false, reason: '' }
    }

    // If there's an active indicator in tail content, not queued
    const lastActiveLineQueued = this.patterns.getLastActiveIndicatorLine?.(tailContent) ?? -1
    if (lastActiveLineQueued >= 0) {
      return { isQueuedActive: false, reason: '' }
    }

    // Find start of gray background block
    let grayBlockStartIndex = -1
    for (let i = ansiLines.length - 1; i >= 0; i--) {
      const currentLine = ansiLines[i]
      if (currentLine && this.GRAY_BG_PATTERN.test(currentLine)) {
        grayBlockStartIndex = i
        for (let j = i - 1; j >= 0; j--) {
          const prevLine = ansiLines[j]
          if (prevLine && this.GRAY_BG_PATTERN.test(prevLine)) {
            grayBlockStartIndex = j
          } else {
            break
          }
        }
        break
      }
    }

    if (grayBlockStartIndex <= 0) {
      return { isQueuedActive: false, reason: '' }
    }

    // Search for active indicator above gray block
    const searchStart = Math.max(0, grayBlockStartIndex - 50)
    const searchArea = ansiLines.slice(searchStart, grayBlockStartIndex).join('\n')
    const cleanSearchArea = searchArea.replace(/\x1b\[[0-9;]*m/g, '')

    if (
      (this.patterns.isThinking(cleanSearchArea) || this.patterns.isHookRunning(cleanSearchArea)) &&
      !this.patterns.isStopped(cleanSearchArea)
    ) {
      return {
        isQueuedActive: true,
        reason: `active indicator found above queued prompt (line ${grayBlockStartIndex})`
      }
    }

    return { isQueuedActive: false, reason: '' }
  }

  /**
   * Update unchanged count (tracking only, does not affect detection)
   */
  private updateUnchangedCount(output: string): void {
    if (output === this.previousOutput) {
      this.unchangedCount++
    } else {
      this.unchangedCount = 0
    }
    this.previousOutput = output
  }

  /**
   * Reset detector state
   */
  reset(): void {
    this.previousOutput = ''
    this.unchangedCount = 0
    this.lastPrimary = 'idle'
  }

  /**
   * Get current pattern provider
   */
  getPatternProvider(): IExtendedPatternProvider {
    return this.patterns
  }

  /**
   * Get CLI type
   */
  getCliType(): string {
    return this.cliType
  }

  /**
   * Extract prompt area content (between --- lines)
   *
   * Claude Code UI structure:
   *   [output content]
   *   ------
   *   > user input or permission prompt
   *   ------
   *   [status bar]
   *
   * Returns content in prompt area, or null if no separator found.
   */
  private extractPromptArea(content: string): string | null {
    const lines = content.split('\n')
    const separatorIndices: number[] = []

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (line && /^─{10,}/.test(line)) {
        separatorIndices.push(i)
      }
    }

    if (separatorIndices.length === 0) {
      return null
    }

    if (separatorIndices.length >= 2) {
      const lastSepIdx = separatorIndices[separatorIndices.length - 1]!
      const secondLastSepIdx = separatorIndices[separatorIndices.length - 2]!
      // Content between the last two separators — the user input box area.
      const betweenLines = lines.slice(secondLastSepIdx + 1, lastSepIdx)
      // Content after the last separator — permission prompts
      // ("Do you want to proceed? ❯ 1. Yes / 2. No") render here when an extra
      // separator precedes them. Without this, a 3+ separator layout would miss
      // the prompt entirely (only the preceding work area would be inspected).
      const afterLines = lines.slice(lastSepIdx + 1)
      return [...betweenLines, ...afterLines].join('\n')
    }

    // Only 1 separator - get content after it
    const lastSepIdx = separatorIndices[0]!
    const promptLines = lines.slice(lastSepIdx + 1)
    return promptLines.join('\n')
  }
}
