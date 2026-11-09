import { ActivityDetail, StatusPattern } from '../types/DisplayConfig'

/**
 * Interface for AI CLI status pattern detection
 *
 * Each AI CLI has different visual indicators in terminal output:
 * - Claude: ✽ (thinking), ● (tool running), ○ (completed)
 * - Cursor: ⬢ (generating), ⬡ (idle)
 * - Others may have their own patterns
 *
 * Implement this interface to support status detection for new CLIs.
 */
export interface IStatusPatternProvider {
  /** CLI type this provider handles */
  readonly cliType: string

  /**
   * Check if output indicates "thinking" state
   * @param content - Terminal output content
   */
  isThinking(content: string): boolean

  /**
   * Check if output indicates "tool running" state
   * (e.g., executing Bash, Read, Write commands)
   * @param content - Terminal output content
   */
  isToolRunning(content: string): boolean

  /**
   * Check if output indicates "hook running" state
   * @param content - Terminal output content
   */
  isHookRunning(content: string): boolean

  /**
   * Check if output indicates "stopped/completed" state
   * @param content - Terminal output content
   */
  isStopped(content: string): boolean

  /**
   * Check if output has permission prompt
   * (e.g., "Do you want to proceed? (y/n)")
   * @param content - Terminal output content
   */
  hasPermissionPrompt(content: string): boolean

  /**
   * Check if output has question prompt
   * (e.g., "Which option would you like?")
   * @param content - Terminal output content
   */
  hasQuestionPrompt(content: string): boolean

  /**
   * @deprecated Detail detection removed — always returns null
   * Detect activity detail from active state
   * @param content - Terminal output content
   * @returns Always null
   */
  detectActivityDetail(content: string): ActivityDetail

  /**
   * Get all patterns for debugging/logging
   */
  getPatterns(): StatusPattern[]
}
