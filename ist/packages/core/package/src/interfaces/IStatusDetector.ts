import type { CliStatus, PrimaryStatus, StatusDetail, ActivityDetail } from '../types/DisplayConfig'

/**
 * Interface for AI CLI status detection
 *
 * DIP: High-level modules depend on this interface,
 * low-level adapters implement CLI-specific detection logic.
 *
 * @example
 * ```typescript
 * class ClaudeStatusDetector implements IStatusDetector {
 *   readonly cliType = 'claude'
 *
 *   detect(tmuxContent: string): CliStatus {
 *     // Claude-specific detection logic
 *   }
 * }
 * ```
 */
export interface IStatusDetector {
  /** CLI type this detector handles */
  readonly cliType: string

  /**
   * Detect status from terminal content
   *
   * @param tmuxContent - Clean tmux capture content
   * @param tmuxAnsi - ANSI tmux capture (optional, for advanced detection)
   * @param rawLogTail - Raw log tail content (optional)
   * @returns Detected status
   */
  detect(
    tmuxContent: string,
    tmuxAnsi?: string,
    rawLogTail?: string
  ): CliStatus

  /**
   * Check if ANSI analysis is needed for current content
   *
   * Some states (like Cursor's generating indicators) require
   * ANSI code analysis. This method helps optimize by skipping
   * ANSI capture when not needed.
   *
   * @param tmuxContent - Clean tmux capture content
   * @returns True if ANSI analysis would help
   */
  needsAnsiAnalysis(tmuxContent: string): boolean

  /**
   * Reset internal state (e.g., consecutive unchanged count)
   */
  reset(): void
}

/**
 * Status change event
 */
export interface StatusChangeEvent {
  /** Session name */
  sessionName: string
  /** CLI type */
  cliType: string
  /** Previous status (null if first detection) */
  previousStatus: CliStatus | null
  /** Current status */
  currentStatus: CliStatus
  /** Event timestamp */
  timestamp: number
}

/**
 * Status change listener callback
 */
export type StatusChangeListener = (event: StatusChangeEvent) => void
