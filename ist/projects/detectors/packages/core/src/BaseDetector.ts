/**
 * BaseDetector - Common detection logic for all CLI detectors
 *
 * Provides shared functionality:
 * - 100-line tail window management
 * - Result caching
 * - Debouncing for state transitions
 * - User input detection
 * - Health state tracking
 *
 * Subclasses implement CLI-specific pattern matching.
 */

import type {
  SessionStatus,
  PrimaryStatus,
  HealthState,
  DetectionReason,
  DetectorOptions,
  IStatusDetector,
  IExtendedPatternProvider
} from './types.js'

export abstract class BaseDetector implements IStatusDetector {
  protected readonly cliType: string
  protected readonly tailWindowSize: number
  protected readonly debug: boolean
  protected readonly patterns: IExtendedPatternProvider

  // State tracking
  protected previousOutput: string = ''
  protected unchangedCount: number = 0
  protected lastHealth: HealthState = 'ALIVE'
  protected lastPrimary: PrimaryStatus = 'idle'
  protected consecutiveIdleCount: number = 0
  protected lastUserInputDetected: boolean = false
  protected userInputStartTime: string | null = null

  // Debouncing state
  protected consecutiveWaitingCount: number = 0
  protected consecutiveActiveCount: number = 0
  protected readonly DEBOUNCE_THRESHOLD: number = 1

  // Result caching
  protected cachedResult: SessionStatus | null = null
  protected cachedOutputHash: string = ''

  // Line cache
  protected cachedLines: string[] = []
  protected cachedLinesOutput: string = ''

  // Common ANSI pattern for user prompt detection (gray background)
  protected readonly GRAY_BG_PATTERN = /\x1b\[48;2;[4-6][0-9];[4-6][0-9];[4-6][0-9]m/
  protected readonly USER_INPUT_PATTERN = /^[>❯›]\s+\S/m

  constructor(
    defaultCliType: string,
    defaultPatterns: IExtendedPatternProvider,
    options: DetectorOptions = {}
  ) {
    this.cliType = options.cliType ?? defaultCliType
    this.tailWindowSize = options.tailWindowSize ?? 100
    this.debug = options.debug ?? false
    this.patterns = (options.patternProvider as IExtendedPatternProvider) ?? defaultPatterns

    if (this.debug) {
      console.log(`[${this.constructor.name}] Initialized for CLI type: ${this.cliType}`)
    }
  }

  // ============================================================================
  // Line/Content utilities (shared)
  // ============================================================================

  protected getLines(output: string): string[] {
    if (output !== this.cachedLinesOutput) {
      this.cachedLines = output.split('\n')
      this.cachedLinesOutput = output
    }
    return this.cachedLines
  }

  protected getTailContent(output: string): string {
    const lines = this.getLines(output)
    return lines.slice(-this.tailWindowSize).join('\n')
  }

  protected getLastNLines(output: string, n: number): string {
    const lines = this.getLines(output)
    return lines.slice(-n).join('\n')
  }

  protected hashOutput(output: string, ansiOutput?: string): string {
    const len = output.length
    const first = output.slice(0, 50)
    const last = output.slice(-50)
    const ansiLen = ansiOutput?.length ?? 0
    return `${len}:${first}:${last}:${ansiLen}`
  }

  // ============================================================================
  // Main detection (template method pattern)
  // ============================================================================

  detect(output: string, ansiOutput?: string, rawLogTail?: string): SessionStatus {
    this.updateUnchangedCount(output)

    const outputHash = this.hashOutput(output, ansiOutput)
    if (this.cachedResult && outputHash === this.cachedOutputHash && this.unchangedCount > 0) {
      return {
        ...this.cachedResult,
        timestamp: new Date().toISOString(),
        unchangedCount: this.unchangedCount
      }
    }

    const tailContent = this.getTailContent(output)
    const { userInputDetected, userInputTimestamp } = this.detectUserInput(tailContent)
    const { status: primary, reason: primaryReason } = this.detectPrimaryStatus(
      tailContent,
      ansiOutput,
      rawLogTail
    )
    const { health, reason: healthReason } = this.getHealth(primary)

    const reason: DetectionReason = {}
    if (primaryReason) reason.primary = primaryReason
    if (healthReason) reason.health = healthReason

    this.lastPrimary = primary

    const result: SessionStatus = {
      cliType: this.cliType,
      primary,
      detail: null,
      health,
      timestamp: new Date().toISOString(),
      unchangedCount: this.unchangedCount,
      reason: Object.keys(reason).length > 0 ? reason : undefined,
      tailContent,
      userInputDetected,
      userInputTimestamp,
      isReady: primary === 'idle',
      isProcessing: primary === 'active',
      isIdle: primary === 'idle'
    }

    this.cachedResult = result
    this.cachedOutputHash = outputHash

    return result
  }

  // ============================================================================
  // Abstract methods (CLI-specific)
  // ============================================================================

  abstract needsAnsiAnalysis(output: string): boolean

  protected abstract detectPrimaryStatusRaw(
    tailContent: string,
    ansiOutput?: string,
    rawLogTail?: string
  ): { status: PrimaryStatus; reason: string }

  // ============================================================================
  // Shared detection logic
  // ============================================================================

  protected detectPrimaryStatus(
    tailContent: string,
    ansiOutput?: string,
    rawLogTail?: string
  ): { status: PrimaryStatus; reason: string } {
    const rawResult = this.detectPrimaryStatusRaw(tailContent, ansiOutput, rawLogTail)

    // False waiting guard: if permission prompt is above (older than) last active indicator, it's stale
    if (rawResult.status === 'waiting' && this.patterns.getLastActiveIndicatorLine && this.patterns.getLastPermissionLine) {
      const lastActiveLine = this.patterns.getLastActiveIndicatorLine(tailContent)
      const lastPermissionLine = this.patterns.getLastPermissionLine(tailContent)

      if (lastActiveLine >= 0 && lastPermissionLine >= 0 && lastPermissionLine < lastActiveLine) {
        return this.applyDebouncing('active', `stale permission at line ${lastPermissionLine} (active at ${lastActiveLine})`)
      }
    }

    return this.applyDebouncing(rawResult.status, rawResult.reason)
  }

  protected applyDebouncing(
    rawStatus: PrimaryStatus,
    reason: string
  ): { status: PrimaryStatus; reason: string } {
    if (rawStatus === this.lastPrimary) {
      this.resetDebounceCounts(rawStatus)
      return { status: rawStatus, reason }
    }

    if (this.lastPrimary === 'active' && rawStatus === 'waiting') {
      this.consecutiveWaitingCount++
      this.consecutiveActiveCount = 0
      if (this.consecutiveWaitingCount < this.DEBOUNCE_THRESHOLD) {
        return {
          status: 'active',
          reason: `debouncing active->waiting (${this.consecutiveWaitingCount}/${this.DEBOUNCE_THRESHOLD})`
        }
      }
      return { status: rawStatus, reason }
    }

    if (this.lastPrimary === 'waiting' && rawStatus === 'active') {
      this.consecutiveActiveCount++
      this.consecutiveWaitingCount = 0
      if (this.consecutiveActiveCount < this.DEBOUNCE_THRESHOLD) {
        return {
          status: 'waiting',
          reason: `debouncing waiting->active (${this.consecutiveActiveCount}/${this.DEBOUNCE_THRESHOLD})`
        }
      }
      return { status: rawStatus, reason }
    }

    this.resetDebounceCounts(rawStatus)
    return { status: rawStatus, reason }
  }

  protected resetDebounceCounts(currentStatus: PrimaryStatus): void {
    if (currentStatus !== 'waiting') this.consecutiveWaitingCount = 0
    if (currentStatus !== 'active') this.consecutiveActiveCount = 0
  }

  protected detectUserInput(content: string): {
    userInputDetected: boolean
    userInputTimestamp: string | undefined
  } {
    const hasUserInput = this.USER_INPUT_PATTERN.test(content)

    if (hasUserInput && !this.lastUserInputDetected) {
      this.userInputStartTime = new Date().toISOString()
      this.lastUserInputDetected = true
      return { userInputDetected: true, userInputTimestamp: this.userInputStartTime }
    } else if (hasUserInput && this.lastUserInputDetected) {
      return { userInputDetected: true, userInputTimestamp: this.userInputStartTime || undefined }
    } else {
      this.lastUserInputDetected = false
      this.userInputStartTime = null
      return { userInputDetected: false, userInputTimestamp: undefined }
    }
  }

  protected hasExplicitYesNoPrompt(content: string): boolean {
    return /\(y\/n\)/i.test(content) || /\(yes\/no\)/i.test(content) || /\[y\/n\]/i.test(content)
  }

  protected getHealth(_primary: PrimaryStatus): { health: HealthState; reason: string | undefined } {
    this.lastHealth = 'ALIVE'
    return { health: 'ALIVE', reason: undefined }
  }

  protected updateUnchangedCount(output: string): void {
    if (output === this.previousOutput) {
      this.unchangedCount++
    } else {
      this.unchangedCount = 0
    }
    this.previousOutput = output
  }

  // ============================================================================
  // ANSI analysis helpers (shared for CLIs that need it)
  // ============================================================================

  protected findUserPromptLines(ansiContent: string): number[] {
    const lines = ansiContent.split('\n')
    const promptLines: number[] = []
    lines.forEach((line, i) => {
      if (this.GRAY_BG_PATTERN.test(line)) {
        promptLines.push(i)
      }
    })
    return promptLines
  }

  protected isPermissionInUserPrompt(ansiContent: string, cleanContent: string): boolean {
    const userPromptLines = this.findUserPromptLines(ansiContent)
    if (userPromptLines.length === 0) return false

    const cleanLines = cleanContent.split('\n')
    for (const lineNum of userPromptLines) {
      const line = cleanLines[lineNum]
      if (line && (line.includes('Yes') || line.includes('yes') || /\(y\/n\)/i.test(line))) {
        return true
      }
    }
    return false
  }

  protected detectQueuedActiveState(
    ansiOutput: string,
    tailContent: string
  ): { isQueuedActive: boolean; reason: string } {
    const ansiLines = ansiOutput.split('\n')
    const last30AnsiLines = ansiLines.slice(-30)
    const hasGrayBgInLast30 = last30AnsiLines.some((line) => this.GRAY_BG_PATTERN.test(line))

    if (!hasGrayBgInLast30) {
      return { isQueuedActive: false, reason: '' }
    }

    const lastActiveLine = this.patterns.getLastActiveIndicatorLine?.(tailContent) ?? -1
    if (lastActiveLine >= 0) {
      return { isQueuedActive: false, reason: '' }
    }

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

  protected extractPromptArea(content: string): { content: string | null; separatorLine: number } {
    const lines = content.split('\n')
    const separatorIndices: number[] = []

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (line && /^[─━═]{10,}/.test(line)) {
        separatorIndices.push(i)
      }
    }

    if (separatorIndices.length === 0) {
      return { content: null, separatorLine: -1 }
    }

    if (separatorIndices.length >= 2) {
      const lastSepIdx = separatorIndices[separatorIndices.length - 1]!
      const secondLastSepIdx = separatorIndices[separatorIndices.length - 2]!
      return {
        content: lines.slice(secondLastSepIdx + 1, lastSepIdx).join('\n'),
        separatorLine: secondLastSepIdx
      }
    }

    const lastSepIdx = separatorIndices[0]!
    return {
      content: lines.slice(lastSepIdx + 1).join('\n'),
      separatorLine: lastSepIdx
    }
  }

  // ============================================================================
  // Public interface
  // ============================================================================

  reset(): void {
    this.previousOutput = ''
    this.unchangedCount = 0
    this.lastHealth = 'ALIVE'
    this.lastPrimary = 'idle'
    this.consecutiveIdleCount = 0
    this.lastUserInputDetected = false
    this.userInputStartTime = null
    this.consecutiveWaitingCount = 0
    this.consecutiveActiveCount = 0
    this.cachedResult = null
    this.cachedOutputHash = ''
    this.cachedLines = []
    this.cachedLinesOutput = ''
  }

  getPatternProvider(): IExtendedPatternProvider {
    return this.patterns
  }

  getCliType(): string {
    return this.cliType
  }
}
