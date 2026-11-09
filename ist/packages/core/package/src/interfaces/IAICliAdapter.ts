import { BuildCommandOptions, CliFeature, DisplayConfig } from '../types/DisplayConfig'
import { IStatusPatternProvider } from './IStatusPatternProvider'
import { IStatusDetector } from './IStatusDetector'

/**
 * Core adapter interface for AI CLI tools
 *
 * Each AI CLI (Claude, Cursor, Copilot, Codeium, etc.) implements this interface.
 * This enables the Dependency Inversion Principle:
 * - High-level modules (loggable-session, logsession-monitor) depend on this abstraction
 * - Low-level modules (adapters) implement this abstraction
 *
 * @example
 * ```typescript
 * import { AdapterRegistry } from '@ist/core'
 * import { ClaudeAdapter } from '@ist/adapter-claude'
 *
 * // Register adapter
 * AdapterRegistry.register(new ClaudeAdapter())
 *
 * // Use adapter
 * const adapter = AdapterRegistry.get('claude')
 * const command = adapter.buildCommand({ sessionId: 'abc123' })
 * ```
 */
export interface IAICliAdapter {
  /**
   * Unique identifier for this CLI type
   * Used as key in AdapterRegistry
   * @example 'claude', 'cursor', 'copilot'
   */
  readonly type: string

  /**
   * Human-readable display name
   * @example 'Claude Code', 'Cursor Agent', 'GitHub Copilot'
   */
  readonly displayName: string

  /**
   * CLI executable command
   * @example 'claude', 'cursor-agent', 'gh copilot'
   */
  readonly command: string

  /**
   * Default command-line arguments
   */
  readonly defaultArgs: string[]

  /**
   * Build the full command to launch this CLI
   * @param options - Build options including sessionId, profile, etc.
   * @returns Full command string ready for execution
   */
  buildCommand(options: BuildCommandOptions): string

  /**
   * Get session ID argument name, if supported
   * @returns Argument name (e.g., "--session-id") or undefined if not supported
   */
  getSessionIdArg(): string | undefined

  /**
   * Check if this CLI supports a specific feature
   * @param feature - Feature to check
   */
  supportsFeature(feature: CliFeature): boolean

  /**
   * Get display configuration (colors, tags, icons)
   */
  getDisplayConfig(): DisplayConfig

  /**
   * Get status pattern provider for this CLI
   * Used by logsession-monitor for status detection
   */
  getStatusPatternProvider(): IStatusPatternProvider

  /**
   * Get status detector for this CLI (optional)
   * Used by pattern-collector for full status detection
   * If not implemented, pattern-collector will skip this CLI type
   */
  getStatusDetector?(): IStatusDetector

  /**
   * Generate a unique session ID for this CLI (optional)
   * Used for session continuity features
   * Default: crypto.randomUUID()
   */
  generateSessionId?(): Promise<string>
}
