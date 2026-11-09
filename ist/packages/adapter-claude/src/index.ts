/**
 * @ist/adapter-claude
 *
 * Claude Code adapter for session-tools.
 * Implements IAICliAdapter for Claude Code CLI.
 *
 * @example
 * ```typescript
 * import { AdapterRegistry } from '@ist/core'
 * import { ClaudeAdapter } from '@ist/adapter-claude'
 *
 * // Register adapter
 * AdapterRegistry.register(new ClaudeAdapter())
 *
 * // Use with logsession
 * // logsession start my-session --cli claude
 * ```
 */

export { ClaudeAdapter } from './ClaudeAdapter'
export { ClaudeStatusPatterns } from './ClaudeStatusPatterns'
export { ClaudeStatusDetector } from './ClaudeStatusDetector'
