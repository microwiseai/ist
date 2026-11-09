/**
 * Launch-domain types (cli-host · launch).
 */

/**
 * CLI feature identifiers
 */
export type CliFeature =
  | 'session-id'
  | 'system-prompt'
  | 'model-selection'
  | 'hooks'
  | 'mcp'
  | 'permissions'

/**
 * Profile configuration for CLI
 */
export interface CliProfile {
  name: string
  systemPrompt?: string
  permissionMode?: string
  permissions?: {
    allow?: string[]
    deny?: string[]
  }
}

/**
 * Options for building CLI commands
 */
export interface BuildCommandOptions {
  /** Session ID for continuity */
  sessionId?: string
  /** Session name for display/logging */
  sessionName?: string
  /** Profile configuration */
  profile?: CliProfile
  /** Additional arguments */
  extraArgs?: string[]
}
