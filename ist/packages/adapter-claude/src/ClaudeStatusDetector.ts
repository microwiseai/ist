import type {
  IStatusDetector,
  CliStatus,
  PrimaryStatus,
  HealthState,
  DetectionReason
} from '@ist/core'

/**
 * Claude Code Status Detector
 *
 * Implements IStatusDetector for Claude Code CLI.
 * Detects Claude Code status from log output using pattern matching.
 *
 * Primary Status: idle, active, waiting, stuck, dead
 * Detail: thinking, using_tools, responding, permission, question, ready, waiting_input
 *
 * Key principles:
 * 1. Use 100-line tail window for detection
 * 2. Lazy ANSI: only use ANSI analysis when ambiguous (active + permission-like text)
 * 3. ANSI gray background (RGB ~55,55,55) identifies user prompt area
 * 4. Permission patterns are strict: must be at line start for menu detection
 */
export class ClaudeStatusDetector implements IStatusDetector {
  readonly cliType = 'claude'

  private previousOutput: string = ''
  private unchangedCount: number = 0
  private lastHealth: HealthState = 'ALIVE'
  private lastPrimary: PrimaryStatus = 'idle'
  private consecutiveIdleCount: number = 0
  private lastUserInputDetected: boolean = false
  private userInputStartTime: string | null = null

  // Active indicator patterns
  // Active indicators - must end with or ... (in progress)
  // Exclude: "Thought for", "Interrupted" (completed/stopped)
  private readonly THINKING_INDICATOR = /^[✽✶✢∴✻·*]\s+\S+.*(…|\.\.\.)\s*(\(|$)/m
  private readonly TOOL_RUNNING_INDICATOR = /^\s*⎿\s+\S+.*(…|\.\.\.)/m

  // Stopped/Interrupted - NOT "Thought for" (followed by more work)
  private readonly STOPPED_INDICATOR = /Interrupted/
  private readonly HOOK_RUNNING_INDICATOR = /Running\s+\S*[Hh]ooks?.*(…|\.\.\.)/m

  // User input detection - prompt with text after it
  // Claude Code prompt: > or at start of line with text following
  private readonly USER_INPUT_PATTERN = /^[>❯]\s+\S/m

  // ANSI gray background pattern for user prompt detection
  // Claude Code uses RGB around (55,55,55) for user prompt background
  private readonly GRAY_BG_PATTERN = /\x1b\[48;2;[4-6][0-9];[4-6][0-9];[4-6][0-9]m/

  /**
   * Extract content for detection - simple tail-based (no log-parser)
   * Uses 100 lines for detection window
   */
  private getContentForDetection(output: string): string {
    const lines = output.split('\n')
    return lines.slice(-100).join('\n')
  }

  /**
   * Check if content has potential permission-like text that could be false positive
   * Used to determine if ANSI analysis is needed
   */
  private hasPotentialPermissionText(content: string): boolean {
    return content.includes('Yes') || content.includes('❯') || content.includes('y/n')
  }

  /**
   * Analyze ANSI content to find user prompt lines (gray background)
   * Returns line numbers that are part of user prompt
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
   * Check if permission-like text is within user prompt area (false positive)
   * @param ansiContent - Content with ANSI codes
   * @param cleanContent - Content without ANSI codes
   */
  private isPermissionInUserPrompt(ansiContent: string, cleanContent: string): boolean {
    const userPromptLines = this.findUserPromptLines(ansiContent)
    if (userPromptLines.length === 0) return false

    const cleanLines = cleanContent.split('\n')

    // Check if permission patterns appear in user prompt lines
    for (const lineNum of userPromptLines) {
      if (lineNum < cleanLines.length) {
        const line = cleanLines[lineNum]
        // If this user prompt line contains permission-like text, it's a false positive
        if (line.includes('Yes') || line.includes('❯') || /\(y\/n\)/i.test(line)) {
          return true
        }
      }
    }

    return false
  }

  /**
   * Detect Claude status from log output
   * @param tmuxContent - Raw terminal output (no ANSI codes)
   * @param tmuxAnsi - Optional ANSI output for disambiguation (lazy loading)
   * @param rawLogTail - Optional raw log file tail for stale indicator detection
   */
  detect(tmuxContent: string, tmuxAnsi?: string, rawLogTail?: string): CliStatus {
    this.updateUnchangedCount(tmuxContent)

    const tailContent = this.getContentForDetection(tmuxContent)

    // Detect user input
    const { userInputDetected, userInputTimestamp } = this.detectUserInput(tailContent)

    const { status: primary, reason: primaryReason } = this.detectPrimaryStatus(
      tailContent,
      tmuxAnsi,
      rawLogTail
    )
    const detail = null // detail detection removed — always null
    const { health, reason: healthReason } = this.getHealth(primary)

    const reason: DetectionReason = {}
    if (primaryReason) reason.primary = primaryReason
    if (healthReason) reason.health = healthReason

    this.lastPrimary = primary

    return {
      cliType: this.cliType,
      primary,
      detail,
      health,
      timestamp: new Date().toISOString(),
      unchangedCount: this.unchangedCount,
      reason: Object.keys(reason).length > 0 ? reason : undefined,
      tailContent,

      // User input detection
      userInputDetected,
      userInputTimestamp,

      // Convenience flags
      isReady: primary === 'idle',
      isProcessing: primary === 'active',
      isIdle: primary === 'idle'
    }
  }

  /**
   * Check if ANSI analysis is needed for accurate detection
   * Call this before detect() to know if you should capture ANSI output
   */
  needsAnsiAnalysis(tmuxContent: string): boolean {
    const tailContent = this.getContentForDetection(tmuxContent)

    const hasActive =
      this.THINKING_INDICATOR.test(tailContent) ||
      this.HOOK_RUNNING_INDICATOR.test(tailContent)

    const hasPotentialPermission = this.hasPotentialPermissionText(tailContent)

    // Only need ANSI if BOTH active indicator AND potential permission text exist
    return hasActive && hasPotentialPermission
  }

  /**
   * Detect primary status
   *
   * Priority order (IMPORTANT):
   * 0. FAST PATH: Active indicator in last 10 lines - highest priority (prevents stale permission text)
   * 1. Stopped/Interrupted - active indicator is stale
   * 2. Explicit permission prompts (y/n) in last 15 lines only
   * 3. Active indicators with ANSI disambiguation (last 20 lines)
   * 4. Recent permission prompts (last 15 lines)
   * 5. Strict permission prompts (menu selectors)
   * 6. Question prompts
   * 7. Transition grace periods
   * 8. Default idle
   *
   * @param ansiOutput - Optional ANSI content for user prompt detection
   * @param rawLogTail - Optional raw log file tail for stale indicator detection
   */
  private detectPrimaryStatus(
    tailContent: string,
    ansiOutput?: string,
    rawLogTail?: string
  ): { status: PrimaryStatus; reason: string } {

    const last5Lines = tailContent.split('\n').slice(-5).join('\n')
    const last10Lines = tailContent.split('\n').slice(-10).join('\n')
    const last15Lines = tailContent.split('\n').slice(-15).join('\n')
    const last20Lines = tailContent.split('\n').slice(-20).join('\n')

    // 0. SMART POSITION CHECK: Compare active indicator vs permission position
    // If active indicator is MORE RECENT (lower in output) than permission active wins
    const lastActiveLine = this.getLastActiveIndicatorLine(tailContent)
    const lastPermissionLine = this.getLastPermissionLine(tailContent)

    if (lastActiveLine >= 0 && !this.STOPPED_INDICATOR.test(last5Lines)) {
      // Active indicator exists
      if (lastPermissionLine < 0 || lastActiveLine > lastPermissionLine) {
        // No permission OR active is more recent than permission active wins
        this.consecutiveIdleCount = 0
        return {
          status: 'active',
          reason: `active indicator at line ${lastActiveLine} (permission at ${lastPermissionLine})`
        }
      }
    }

    // 1. FAST PATH (backup): Active indicator in last 10 lines - still high priority
    const hasVeryRecentActive =
      this.THINKING_INDICATOR.test(last10Lines) ||
      this.HOOK_RUNNING_INDICATOR.test(last10Lines)

    if (hasVeryRecentActive && !this.STOPPED_INDICATOR.test(last5Lines)) {
      this.consecutiveIdleCount = 0
      if (this.THINKING_INDICATOR.test(last10Lines)) {
        return { status: 'active', reason: 'active indicator in last 10 lines (priority over stale permission)' }
      }
      return { status: 'active', reason: 'hook running in last 10 lines (priority over stale permission)' }
    }

    // 1. Stopped/Interrupted check - if present, active indicator is stale
    if (this.STOPPED_INDICATOR.test(last5Lines)) {
      this.consecutiveIdleCount++
      return { status: 'idle', reason: 'stopped or interrupted indicator in last 5 lines' }
    }

    // 2. Explicit (y/n) prompts - check ONLY in last 15 lines to avoid stale prompts
    // But check if it's in user prompt area (false positive)
    if (this.hasExplicitYesNoPrompt(last15Lines)) {
      if (ansiOutput && this.isPermissionInUserPrompt(ansiOutput, tailContent)) {
        // (y/n) is in user prompt text, not a real prompt - continue checking
      } else {
        return { status: 'waiting', reason: 'explicit y/n prompt detected (last 15 lines)' }
      }
    }

    // 3. Active indicators - check last 20 lines
    // Note: TOOL_RUNNING_INDICATOR () is NOT used here - it's just output, not running state
    const hasActiveIndicator =
      this.THINKING_INDICATOR.test(last20Lines) ||
      this.HOOK_RUNNING_INDICATOR.test(last20Lines)

    if (hasActiveIndicator) {
      // Check if this is a stale indicator using raw log comparison
      if (rawLogTail) {
        const rawLogLast20 = rawLogTail.split('\n').slice(-20).join('\n')
        const hasActiveInRawLog =
          this.THINKING_INDICATOR.test(rawLogLast20) ||
          this.HOOK_RUNNING_INDICATOR.test(rawLogLast20)

        if (!hasActiveInRawLog) {
          // Active indicator in tmux but NOT in raw log = stale indicator
          this.consecutiveIdleCount++
          return { status: 'idle', reason: 'stale indicator (tmux only, not in raw log)' }
        }
      }

      this.consecutiveIdleCount = 0

      // Check if there's also permission-like text
      const hasPotentialPermission = this.hasPotentialPermissionText(last20Lines)

      if (hasPotentialPermission && ansiOutput) {
        // Use ANSI to check if permission text is in user prompt (false positive)
        if (this.isPermissionInUserPrompt(ansiOutput, tailContent)) {
          // Permission text is in user prompt area - it's active, not waiting
          return { status: 'active', reason: 'active indicator (permission text in user prompt)' }
        }
      }

      if (this.THINKING_INDICATOR.test(last20Lines)) {
        return { status: 'active', reason: 'thinking indicator detected (last 20 lines)' }
      }
      return { status: 'active', reason: 'hook running detected (last 20 lines)' }
    }

    // 4. Recent permission prompts (last 15 lines)
    if (this.hasMenuPermissionPrompt(last15Lines)) {
      return { status: 'waiting', reason: 'recent permission prompt in last 15 lines' }
    }

    // 5. Strict permission prompts (full window) - only checked after active
    if (this.hasMenuPermissionPrompt(tailContent)) {
      return { status: 'waiting', reason: 'menu permission prompt detected' }
    }

    // 6. Question prompts - REMOVED
    // "Would you like", "Which" in past conversation is NOT waiting state
    // Real waiting = system prompts like (y/n), menu selectors, etc.
    // Those are already handled by hasExplicitYesNoPrompt and hasMenuPermissionPrompt

    // 7. Transition grace period (reduced to 1 for faster detection)
    if (this.lastPrimary === 'waiting' && this.unchangedCount < 1) {
      return { status: 'active', reason: 'transitioning from waiting (grace period)' }
    }

    // 8. Stable idle transition (reduced to 1 for faster detection)
    if (this.lastPrimary === 'active') {
      this.consecutiveIdleCount++
      if (this.consecutiveIdleCount < 1) {
        return { status: 'active', reason: `waiting for stable idle (${this.consecutiveIdleCount}/1)` }
      }
    }

    // 9. Queued active state detection (long prompt pushes active indicator out of window)
    if (ansiOutput) {
      const queuedResult = this.detectQueuedActiveState(ansiOutput, tailContent)
      if (queuedResult.isQueuedActive) {
        this.consecutiveIdleCount = 0
        return { status: 'active', reason: queuedResult.reason }
      }
    }

    // 10. Default: idle
    if (this.unchangedCount >= 15) {
      return { status: 'idle', reason: 'no active indicators (stable)' }
    }

    return { status: 'idle', reason: 'no active indicators' }
  }

  /** @deprecated Detail detection removed — always returns null */
  private detectDetail(_primary: PrimaryStatus, _output: string): { detail: null; reason: undefined } {
    return { detail: null, reason: undefined }
  }

  /**
   * Detect user input on prompt line
   */
  private detectUserInput(content: string): {
    userInputDetected: boolean
    userInputTimestamp: string | undefined
  } {
    const hasUserInput = this.USER_INPUT_PATTERN.test(content)

    if (hasUserInput && !this.lastUserInputDetected) {
      // New user input detected - record timestamp
      this.userInputStartTime = new Date().toISOString()
      this.lastUserInputDetected = true
      return {
        userInputDetected: true,
        userInputTimestamp: this.userInputStartTime
      }
    } else if (hasUserInput && this.lastUserInputDetected) {
      // Still has user input
      return {
        userInputDetected: true,
        userInputTimestamp: this.userInputStartTime || undefined
      }
    } else {
      // No user input - reset
      this.lastUserInputDetected = false
      this.userInputStartTime = null
      return {
        userInputDetected: false,
        userInputTimestamp: undefined
      }
    }
  }

  /**
   * Check for explicit (y/n) or (yes/no) prompts
   * These are unambiguous and should ALWAYS indicate waiting
   */
  private hasExplicitYesNoPrompt(content: string): boolean {
    return !!(content.match(/\(y\/n\)/i) || content.match(/\(yes\/no\)/i))
  }

  /**
   * Check for menu-based permission prompt
   *
   * VERY STRICT patterns to avoid false positives from user prompt content:
   * - Requires specific permission menu patterns, not just at line start
   * - This prevents matching "" in user prompt text like " Then deploy..."
   */
  private hasMenuPermissionPrompt(content: string): boolean {
    // Pattern 1: Direct menu patterns with Yes/No options
    // followed by "Yes" (with optional number prefix)
    // e.g., " Yes", " 1. Yes", " Yes, and don't ask"
    // This is the MOST reliable pattern - directly pointing at Yes option
    if (/^\s*❯\s*\d*\.?\s*Yes/m.test(content)) {
      return true
    }

    // Pattern 2: "allow all edits" option with menu selector
    if (content.includes('allow all edits') && /^\s*❯/m.test(content)) {
      return true
    }

    // Pattern 3: "Enter to select" - AskUserQuestion style
    if (content.includes('Enter to select')) {
      return true
    }

    // Pattern 4: "Esc to cancel" with menu - very specific to permission dialogs
    // This catches cases like Bash permission prompts
    if (content.includes('Esc to cancel') && /^\s*❯/m.test(content)) {
      return true
    }

    // Pattern 5: "Do you want to proceed?" specifically (not just "Do you want to")
    // with menu selector - this is the exact wording used in Claude Code
    if (content.includes('Do you want to proceed?') && /^\s*❯/m.test(content)) {
      return true
    }

    return false
  }

  /**
   * Legacy wrapper for backward compatibility
   */
  private hasPermissionPrompt(content: string): boolean {
    return this.hasExplicitYesNoPrompt(content) || this.hasMenuPermissionPrompt(content)
  }

  /**
   * Check for question prompt
   */
  private hasQuestionPrompt(content: string): boolean {
    return (
      content.includes('Would you like') ||
      content.includes('Which') ||
      content.includes('How would you')
    )
  }

  /**
   * Find the last line number where active indicator appears
   * Returns -1 if not found
   */
  private getLastActiveIndicatorLine(content: string): number {
    const lines = content.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      if (this.THINKING_INDICATOR.test(lines[i]) || this.HOOK_RUNNING_INDICATOR.test(lines[i])) {
        return i
      }
    }
    return -1
  }

  /**
   * Find the last line number where permission prompt appears
   * Returns -1 if not found
   */
  private getLastPermissionLine(content: string): number {
    const lines = content.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      // Check explicit y/n
      if (/\(y\/n\)/i.test(line) || /\(yes\/no\)/i.test(line)) {
        return i
      }
      // Check menu permission patterns (single line check)
      if (/^\s*❯\s*\d*\.?\s*Yes/m.test(line)) {
        return i
      }
      if (line.includes('Enter to select')) {
        return i
      }
    }
    return -1
  }

  /**
   * Detect queued active state when long prompt pushes active indicator out of 100-line window
   *
   * Problem: When a long user prompt is queued, the active indicator (, , etc.)
   * gets pushed out of the 100-line detection window, causing false idle detection.
   *
   * Solution: Use ANSI gray background pattern to detect queued prompt area,
   * then search for active indicator above that area.
   *
   * @param ansiOutput - Full ANSI output (not just tail)
   * @param tailContent - 100-line tail content (already checked, no active indicator found)
   * @returns { isQueuedActive: boolean, reason: string } if queued active state detected
   */
  private detectQueuedActiveState(
    ansiOutput: string,
    tailContent: string
  ): { isQueuedActive: boolean; reason: string } {
    // Check last 30 lines for gray background (user prompt area)
    const ansiLines = ansiOutput.split('\n')
    const last30AnsiLines = ansiLines.slice(-30)

    const hasGrayBgInLast30 = last30AnsiLines.some(line => this.GRAY_BG_PATTERN.test(line))

    if (!hasGrayBgInLast30) {
      return { isQueuedActive: false, reason: '' }
    }

    // Verify no active indicator in tailContent (should already be checked, but double-check)
    if (this.getLastActiveIndicatorLine(tailContent) >= 0) {
      return { isQueuedActive: false, reason: '' }
    }

    // Find the start of gray background block (search from bottom)
    let grayBlockStartIndex = -1
    for (let i = ansiLines.length - 1; i >= 0; i--) {
      if (this.GRAY_BG_PATTERN.test(ansiLines[i])) {
        grayBlockStartIndex = i
        // Continue searching upward to find the start of the block
        for (let j = i - 1; j >= 0; j--) {
          if (this.GRAY_BG_PATTERN.test(ansiLines[j])) {
            grayBlockStartIndex = j
          } else {
            // Found end of gray block going upward
            break
          }
        }
        break
      }
    }

    if (grayBlockStartIndex <= 0) {
      return { isQueuedActive: false, reason: '' }
    }

    // Search for active indicator above the gray background block
    // Check up to 50 lines above the gray block
    const searchStart = Math.max(0, grayBlockStartIndex - 50)
    const searchArea = ansiLines.slice(searchStart, grayBlockStartIndex).join('\n')

    // Strip ANSI codes for pattern matching
    const cleanSearchArea = searchArea.replace(/\x1b\[[0-9;]*m/g, '')

    if (this.THINKING_INDICATOR.test(cleanSearchArea) || this.HOOK_RUNNING_INDICATOR.test(cleanSearchArea)) {
      // Also check that there's no STOPPED_INDICATOR in the area above gray block
      if (!this.STOPPED_INDICATOR.test(cleanSearchArea)) {
        return {
          isQueuedActive: true,
          reason: `active indicator found above queued prompt (line ${grayBlockStartIndex})`
        }
      }
    }

    return { isQueuedActive: false, reason: '' }
  }

  /**
   * Get health state
   */
  private getHealth(_primary: PrimaryStatus): { health: HealthState; reason: string | undefined } {
    // Simplified: just return ALIVE (stuck detection removed)
    this.lastHealth = 'ALIVE'
    return { health: 'ALIVE', reason: undefined }
  }

  /**
   * Update unchanged count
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
   * Reset state
   */
  reset(): void {
    this.previousOutput = ''
    this.unchangedCount = 0
    this.lastHealth = 'ALIVE'
    this.lastPrimary = 'idle'
    this.consecutiveIdleCount = 0
    this.lastUserInputDetected = false
    this.userInputStartTime = null
  }
}
