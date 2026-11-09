/**
 * CodexDetector - OpenAI Codex CLI Status Detection
 *
 * Implements IStatusDetector directly using DetectorUtils for shared logic.
 *
 * Key Codex patterns:
 * - Working: '• Working (7s • esc to interrupt)'
 * - Permission: 'Would you like to run the following command?'
 * - Stopped: '✗ You canceled' / '■ Conversation interrupted'
 *
 * Codex does NOT use:
 * - Gray background prompt areas (no ANSI analysis needed)
 * - Separator lines for prompt boundaries
 */

import type {
  PrimaryStatus,
  HealthState,
  DetectionReason,
  DetectorOptions,
  IStatusDetector,
  IExtendedPatternProvider
} from '@ist/patterns-core'
import type { DetectionResult } from '@ist/detection-types'
import { DetectorUtils } from '@ist/patterns-core'
import { CodexPatterns } from './CodexPatterns.js'

export class CodexDetector implements IStatusDetector {
  private readonly cliType: string
  private readonly tailWindowSize: number
  private readonly debug: boolean
  private readonly patterns: IExtendedPatternProvider

  // State tracking
  private previousOutput: string = ''
  private unchangedCount: number = 0
  private lastPrimary: PrimaryStatus = 'idle'
  private consecutiveIdleCount: number = 0
  private userInputState = { lastUserInputDetected: false, userInputStartTime: null as string | null }

  // Debouncing state
  private consecutiveWaitingCount: number = 0
  private consecutiveActiveCount: number = 0
  private readonly DEBOUNCE_THRESHOLD: number = 0

  // Result caching
  private cachedResult: DetectionResult | null = null
  private cachedOutputHash: string = ''

  // Line cache
  private lineCache = { lines: [] as string[], output: '' }

  constructor(options: DetectorOptions = {}) {
    this.cliType = options.cliType ?? 'codex'
    this.tailWindowSize = options.tailWindowSize ?? 100
    this.debug = options.debug ?? false
    this.patterns = (options.patternProvider as IExtendedPatternProvider) ?? new CodexPatterns()

    if (this.debug) {
      console.log(`[CodexDetector] Initialized for CLI type: ${this.cliType}`)
    }
  }

  detect(output: string, ansiOutput?: string, rawLogTail?: string): DetectionResult {
    this.updateUnchangedCount(output)

    const outputHash = DetectorUtils.hashOutput(output, ansiOutput)
    if (this.cachedResult && outputHash === this.cachedOutputHash && this.unchangedCount > 0) {
      return {
        ...this.cachedResult,
        timestamp: new Date().toISOString(),
        unchangedCount: this.unchangedCount
      }
    }

    const tailContent = DetectorUtils.getTailContent(output, this.tailWindowSize, this.lineCache)
    const { userInputDetected, userInputTimestamp } = DetectorUtils.detectUserInput(tailContent, this.userInputState)
    const rawResult = this.detectPrimaryStatusRaw(tailContent, ansiOutput, rawLogTail)
    const { status: primary, reason: primaryReason } = DetectorUtils.applyDebouncing(
      rawResult.status,
      rawResult.reason,
      {
        lastPrimary: this.lastPrimary,
        consecutiveWaitingCount: this.consecutiveWaitingCount,
        consecutiveActiveCount: this.consecutiveActiveCount,
        debounceThreshold: this.DEBOUNCE_THRESHOLD
      }
    )

    const reason: DetectionReason = {}
    if (primaryReason) reason.primary = primaryReason

    this.lastPrimary = primary

    const result: DetectionResult = {
      cliType: this.cliType,
      primary,
      health: 'ALIVE' as HealthState,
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

  needsAnsiAnalysis(_output: string): boolean {
    // Codex CLI doesn't use ANSI-based prompt areas (no gray background)
    return false
  }

  reset(): void {
    this.previousOutput = ''
    this.unchangedCount = 0
    this.lastPrimary = 'idle'
    this.consecutiveIdleCount = 0
    this.userInputState = { lastUserInputDetected: false, userInputStartTime: null }
    this.consecutiveWaitingCount = 0
    this.consecutiveActiveCount = 0
    this.cachedResult = null
    this.cachedOutputHash = ''
    this.lineCache = { lines: [], output: '' }
  }

  getPatternProvider(): IExtendedPatternProvider {
    return this.patterns
  }

  getCliType(): string {
    return this.cliType
  }

  private updateUnchangedCount(output: string): void {
    if (output === this.previousOutput) {
      this.unchangedCount++
    } else {
      this.unchangedCount = 0
    }
    this.previousOutput = output
  }

  private detectPrimaryStatusRaw(
    tailContent: string,
    _ansiOutput?: string,
    _rawLogTail?: string
  ): { status: PrimaryStatus; reason: string } {
    const last5Lines = DetectorUtils.getLastNLines(tailContent, 5)
    const last15Lines = DetectorUtils.getLastNLines(tailContent, 15)

    // 1. Codex framework-level active marker in the recent window.
    if (this.patterns.hasActiveIndicator?.(last15Lines) && !this.patterns.isStopped(last5Lines)) {
      this.consecutiveIdleCount = 0
      return { status: 'active', reason: 'working/interrupt indicator present' }
    }

    // 2. Stopped/Interrupted in last 5 lines → idle
    if (this.patterns.isStopped(last5Lines)) {
      this.consecutiveIdleCount++
      return { status: 'idle', reason: 'stopped/interrupted in last 5 lines' }
    }

    // 3. Permission prompt in last 15 lines → waiting
    if (this.patterns.hasPermissionPrompt(last15Lines)) {
      return { status: 'waiting', reason: 'permission prompt in last 15 lines' }
    }

    // 4. Stable idle transition
    if (this.lastPrimary === 'active') {
      this.consecutiveIdleCount++
      if (this.consecutiveIdleCount < 1) {
        return {
          status: 'active',
          reason: `waiting for stable idle (${this.consecutiveIdleCount}/1)`
        }
      }
    }

    // 5. Default: idle
    if (this.unchangedCount >= 15) {
      return { status: 'idle', reason: 'no active indicators (stable)' }
    }

    return { status: 'idle', reason: 'no active indicators' }
  }
}
