/**
 * CopilotDetector - GitHub Copilot CLI Status Detection
 *
 * Implements IStatusDetector directly using DetectorUtils for shared logic
 * (patterns-core 0.5.x composition style; no base-class inheritance).
 *
 * Copilot uses "Esc to cancel" / "Esc to stop" as the busy interrupt hint and
 * "Thinking" / "Working" / "Generating" as activity words. Permission approval
 * boxes show "Allow once" / "Always allow" / "Deny". See
 * projects/adapters/architecture/07-copilot-integration-plan.md §1.5/§1.6.
 */

import type {
  PrimaryStatus,
  DetectorOptions,
  IStatusDetector,
  IExtendedPatternProvider,
  DetectionResult,
  DetectionReason
} from '@ist/patterns-core'
import { DetectorUtils } from '@ist/patterns-core'
import { CopilotPatterns } from './CopilotPatterns.js'

export class CopilotDetector implements IStatusDetector {
  private readonly cliType: string
  private readonly tailWindowSize: number
  private readonly debug: boolean
  private readonly patterns: IExtendedPatternProvider

  // State tracking
  private previousOutput = ''
  private unchangedCount = 0
  private lastPrimary: PrimaryStatus = 'idle'
  private consecutiveIdleCount = 0
  private userInputState: { lastUserInputDetected: boolean; userInputStartTime: string | null } = {
    lastUserInputDetected: false,
    userInputStartTime: null
  }

  // Debouncing state (persisted across detect() calls)
  private debounceState = {
    consecutiveWaitingCount: 0,
    consecutiveActiveCount: 0
  }
  private readonly DEBOUNCE_THRESHOLD = 1

  // Result caching
  private cachedResult: DetectionResult | null = null
  private cachedOutputHash = ''

  // Line cache
  private lineCache: { lines: string[]; output: string } = { lines: [], output: '' }

  constructor(options: DetectorOptions = {}) {
    this.cliType = options.cliType ?? 'copilot'
    this.tailWindowSize = options.tailWindowSize ?? 100
    this.debug = options.debug ?? false
    this.patterns = options.patternProvider ?? new CopilotPatterns()
    if (this.debug) {
      console.log(`[CopilotDetector] Initialized for CLI type: ${this.cliType}`)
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

    const tailContent = this.getTailContent(output)
    const { userInputDetected, userInputTimestamp } = DetectorUtils.detectUserInput(
      tailContent,
      this.userInputState
    )
    const raw = this.detectPrimaryStatusRaw(tailContent, ansiOutput, rawLogTail)
    const debounce = {
      lastPrimary: this.lastPrimary,
      consecutiveWaitingCount: this.debounceState.consecutiveWaitingCount,
      consecutiveActiveCount: this.debounceState.consecutiveActiveCount,
      debounceThreshold: this.DEBOUNCE_THRESHOLD
    }
    const { status: primary, reason: primaryReason } = DetectorUtils.applyDebouncing(
      raw.status,
      raw.reason,
      debounce
    )
    this.debounceState.consecutiveWaitingCount = debounce.consecutiveWaitingCount
    this.debounceState.consecutiveActiveCount = debounce.consecutiveActiveCount

    const reason: DetectionReason = {}
    if (primaryReason) reason.primary = primaryReason

    this.lastPrimary = primary

    const result: DetectionResult = {
      cliType: this.cliType,
      primary,
      health: 'ALIVE',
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

  needsAnsiAnalysis(output: string): boolean {
    const tailContent = this.getTailContent(output)
    const hasActive = this.patterns.isThinking(tailContent)
    const hasPotentialPermission =
      tailContent.includes('Allow once') ||
      tailContent.includes('Always allow') ||
      tailContent.includes('Deny')
    return hasActive && hasPotentialPermission
  }

  reset(): void {
    this.previousOutput = ''
    this.unchangedCount = 0
    this.lastPrimary = 'idle'
    this.consecutiveIdleCount = 0
    this.userInputState = { lastUserInputDetected: false, userInputStartTime: null }
    this.debounceState = { consecutiveWaitingCount: 0, consecutiveActiveCount: 0 }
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

  private getTailContent(output: string): string {
    return DetectorUtils.getTailContent(output, this.tailWindowSize, this.lineCache)
  }

  private getLastNLines(content: string, n: number): string {
    return DetectorUtils.getLastNLines(content, n)
  }

  private extractPromptArea(content: string): string | null {
    return DetectorUtils.extractPromptArea(content)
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
    rawLogTail?: string
  ): { status: PrimaryStatus; reason: string } {
    const last5Lines = this.getLastNLines(tailContent, 5)
    const last10Lines = this.getLastNLines(tailContent, 10)
    const last15Lines = this.getLastNLines(tailContent, 15)
    const last20Lines = this.getLastNLines(tailContent, 20)

    // 0. Prompt area permission check (highest priority)
    const promptArea = this.extractPromptArea(tailContent)
    if (promptArea && this.patterns.hasPermissionPrompt(promptArea)) {
      return { status: 'waiting', reason: 'permission prompt in prompt area (priority)' }
    }

    // 1. Position-based check (active vs permission — most recent wins)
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

    // 2. Fast path: active indicator in last 10 lines
    if (this.patterns.isThinking(last10Lines) && !this.patterns.isStopped(last5Lines)) {
      this.consecutiveIdleCount = 0
      return { status: 'active', reason: 'busy indicator in last 10 lines' }
    }

    // 3. Permission prompt in recent lines
    if (this.patterns.hasPermissionPrompt(last15Lines)) {
      return { status: 'waiting', reason: 'permission prompt in last 15 lines' }
    }

    // 4. Question prompt (binary Y/N) in recent lines
    if (this.patterns.hasQuestionPrompt(last15Lines)) {
      return { status: 'waiting', reason: 'question prompt in last 15 lines' }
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
      return { status: 'active', reason: 'busy indicator detected (last 20 lines)' }
    }

    // 6. Stable idle transition
    if (this.lastPrimary === 'active') {
      this.consecutiveIdleCount++
    }

    // 7. Default: idle
    if (this.unchangedCount >= 15) {
      return { status: 'idle', reason: 'no active indicators (stable)' }
    }

    return { status: 'idle', reason: 'no active indicators' }
  }
}
