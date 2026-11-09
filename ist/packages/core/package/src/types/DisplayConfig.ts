// Re-export DisplayConfig from terminal-display
export { DisplayConfig } from '@ist/terminal-display'

/**
 * Profile for session configuration
 * Allows customization per session
 */
export interface Profile {
  name: string
  /** Profile description */
  description?: string
  /** Free-form job label used by higher layers to group/classify sessions (e.g., 'manager', 'worker'); opaque to core */
  job?: string
  /**
   * Session role declared by the profile itself (frontmatter `sessionRole`).
   * This field is the single declaration site (SSOT) of the role type; it is a
   * free-form, kit-agnostic string — core attaches no meaning to its values.
   * Downstream packages must reference `Profile['sessionRole']` rather than
   * re-declaring it. Not inherited from any other profile.
   */
  sessionRole?: string
  systemPrompt?: string
  permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions'
  /** Default permission pack to apply */
  defaultPermissionPack?: string
  allowedTools?: string[]
  permissions?: {
    allow?: string[]
    deny?: string[]
  }
  /** CLI selection weights (e.g., { claude: 7, cursor: 3 }) */
  cliWeights?: Record<string, number>
  /** CLI hooks to enable in session (e.g., ['npm-guard', 'git-protect']) */
  hooks?: string[]
}

/**
 * Options for building CLI command
 */
export interface BuildCommandOptions {
  /** Session ID for continuity (if supported by CLI) */
  sessionId?: string

  /** Profile with system prompt and other settings */
  profile?: Profile

  /** Session name for placeholder replacement */
  sessionName?: string

  /** Working directory / workspace path */
  workspacePath?: string
}

/**
 * Features that CLI adapters may or may not support
 */
export type CliFeature =
  | 'session-id'       // Supports --session-id for session continuity
  | 'system-prompt'    // Supports custom system prompts
  | 'model-selection'  // Supports --model flag
  | 'workspace'        // Supports --workspace flag
  | 'hooks'            // Supports pre/post hooks

/**
 * Primary status of an AI session
 */
export type PrimaryStatus = 'idle' | 'active' | 'waiting' | 'stuck' | 'dead'

/**
 * @deprecated Detail detection removed — always null. Will be removed in next major.
 * Activity detail when status is 'active'
 */
export type ActivityDetail =
  | 'thinking'
  | 'using_tools'
  | 'compacting'
  | 'generating'
  | 'responding'
  | null

/**
 * @deprecated Detail detection removed — always null. Will be removed in next major.
 * Waiting detail when status is 'waiting'
 */
export type WaitingDetail = 'permission' | 'question' | null

/**
 * @deprecated Detail detection removed — always null. Will be removed in next major.
 * Idle detail when status is 'idle'
 */
export type IdleDetail = 'ready' | 'waiting_input' | null

/**
 * @deprecated Detail detection removed — always null. Will be removed in next major.
 * Combined status detail
 */
export type StatusDetail = ActivityDetail | WaitingDetail | IdleDetail

/**
 * Health state of session
 */
export type HealthState = 'ALIVE' | 'STUCK' | 'RECOVERED' | 'DEAD'

/**
 * Detection reason (for debugging)
 */
export interface DetectionReason {
  primary?: string
  detail?: string
  health?: string
}

/**
 * CLI Status result (DIP: generalized from ClaudeStatus)
 */
export interface CliStatus {
  /** CLI type (claude, cursor, etc.) */
  cliType: string
  /** Primary status */
  primary: PrimaryStatus
  /** @deprecated Detail always null — will be removed in next major */
  detail: StatusDetail
  /** Health state */
  health: HealthState
  /** Detection timestamp */
  timestamp: string
  /** Consecutive unchanged polls */
  unchangedCount: number
  /** Detection reason (for debugging) */
  reason?: DetectionReason
  /** Tail content (for debugging) */
  tailContent?: string
  /** User input detected */
  userInputDetected?: boolean
  /** User input timestamp */
  userInputTimestamp?: string

  // Convenience flags
  isReady: boolean
  isProcessing: boolean
  isIdle: boolean
}

/**
 * Pattern definition for debugging/logging
 */
export interface StatusPattern {
  name: string
  pattern: RegExp
  description: string
}
