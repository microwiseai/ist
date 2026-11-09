/**
 * @ist/patterns-core types
 *
 * Re-exports from @ist/detection-types (SSOT) and adds extension interfaces.
 */

// Re-export core types from detection-types (SSOT)
export type {
  PrimaryStatus,
  HealthState,
  DetectionReason,
  DetectionResult,
  StatusPattern,
  IStatusPatternProvider,
  StatusChangeEvent,
  StatusChangeListener
} from '@ist/detection-types'

// Alias for backwards compatibility
export type { DetectionResult as SessionStatus } from '@ist/detection-types'

/**
 * Extended pattern provider with additional utilities
 *
 * These methods are optional and used for advanced detection features
 * like position-based priority checking.
 */
export interface IExtendedPatternProvider {
  /** CLI type this provider handles */
  readonly cliType: string

  // === Core methods (from IStatusPatternProvider) ===
  isThinking(content: string): boolean
  isToolRunning(content: string): boolean
  isHookRunning(content: string): boolean
  isStopped(content: string): boolean
  hasPermissionPrompt(content: string): boolean
  hasQuestionPrompt(content: string): boolean
  getPatterns(): import('@ist/detection-types').StatusPattern[]

  // === Extended methods (optional utilities) ===
  /**
   * Check if content has any active indicator
   */
  hasActiveIndicator?(content: string): boolean

  /**
   * Get line number of last active indicator
   */
  getLastActiveIndicatorLine?(content: string): number

  /**
   * Get line number of last permission prompt
   */
  getLastPermissionLine?(content: string): number
}

// ============================================================================
// Detector Types - For full status detection (not just pattern matching)
// ============================================================================

/**
 * Detector configuration options
 */
export interface DetectorOptions {
  /** CLI type for pattern selection (default: 'claude') */
  cliType?: string

  /** Tail window size for detection (default: 100) */
  tailWindowSize?: number

  /** Enable debug logging (default: false) */
  debug?: boolean

  /** Custom pattern provider (overrides cliType lookup) */
  patternProvider?: IExtendedPatternProvider
}

/**
 * Interface for status detectors
 */
export interface IStatusDetector {
  /**
   * Detect session status from terminal output
   *
   * @param output - Terminal output (ANSI codes stripped)
   * @param ansiOutput - Optional ANSI output for disambiguation
   * @param rawLogTail - Optional raw log file tail for stale indicator detection
   */
  detect(
    output: string,
    ansiOutput?: string,
    rawLogTail?: string
  ): import('@ist/detection-types').DetectionResult

  /**
   * Check if ANSI analysis is needed for accurate detection
   */
  needsAnsiAnalysis(output: string): boolean

  /**
   * Reset detector state
   */
  reset(): void

  /**
   * Get CLI type
   */
  getCliType(): string

  /**
   * Get pattern provider
   */
  getPatternProvider(): IExtendedPatternProvider
}
