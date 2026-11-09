/**
 * Types for loggable-session
 */

/**
 * Session profile (frontmatter of a profile file).
 *
 * Declared here instead of re-exported from the shared core package, which is not a dependency
 * of loggable-core (a re-export broke consumers' type builds). Field-for-field identical to that
 * package's `Profile` (0.4.0), so the two are assignable to each other in both directions.
 */
export interface Profile {
  name: string
  /** Profile description */
  description?: string
  /** Free-form job label used by higher layers to group/classify sessions (e.g., 'manager', 'worker'); opaque to core */
  job?: string
  /** Session role declared by the profile itself (frontmatter `sessionRole`); free-form, not inherited. */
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

export interface SessionMetadata {
  name: string
  started_at: string
  ended_at?: string
  duration_seconds?: number
  compacting_count: number
  log_files: LogFileInfo[]
  tags?: string[]
  /** CLI session id (any CLI type) of the latest log — CLI-neutral name. */
  cli_session_id?: string
  /** @deprecated legacy alias of cli_session_id; still written (external readers) — read via getCliSessionId. */
  claude_session_id?: string
  profile_name?: string  // Profile used for this session
}

export interface LogFileInfo {
  file: string
  started_at: string
  ended_at?: string
  size_bytes?: number
  /** CLI session id (any CLI type) for this specific log — CLI-neutral name. */
  cli_session_id?: string
  /** @deprecated legacy alias of cli_session_id; still written (external readers) — read via getCliSessionId. */
  claude_session_id?: string
}

/** CLI session id of a metadata / log-file record: the CLI-neutral field first, legacy fallback. */
export function getCliSessionId(rec: { cli_session_id?: string; claude_session_id?: string } | null | undefined): string | undefined {
  return rec?.cli_session_id ?? rec?.claude_session_id
}

export interface ActiveSession {
  tmux_session: string
  log_dir: string
  started_at: string
  current_log_file: string
  current_timestamp: string
  processor_pid?: number  // Background processor PID for cleanup
  /**
   * processor_pid's start time captured right after spawn. Cleanup kills processor_pid only while
   * the live process has this start time (pid-reuse safe) AND its command line carries the
   * session's streamer marker. Older records without it: marker check only. No pid: nothing.
   */
  processor_identity?: { start: string }
  profile?: string  // Profile name used for this session (auto-loaded on restart)
  cliType?: CliType  // CLI type used for this session (claude or cursor)
  /**
   * The id passed to the adapter's buildArgs() as `sessionId` for this launch (core 0.10.0-beta.1).
   * Key for the adapter's releaseTempFiles?(id) once the session has ended. Older records: absent
   * → nothing is released (those launches never had launch files).
   */
  launch_session_id?: string
}

export interface AppConfig {
  log_retention_days: number
  auto_compress: boolean
}

export interface SessionListItem {
  name: string
  timestamp: string
  duration?: string
  log_count: number
  active: boolean
  path: string
  profile?: string
  cliType?: CliType
  /**
   * True when this session is currently surfaced in the IDE terminal panel (ISessionSurface).
   * Additive/optional; only set when a session-surface channel is wired (default: undefined).
   */
  ideSurfaced?: boolean
}

/**
 * CLI type for AI assistants
 * Now a string for extensibility - any registered adapter type is valid
 * @see AdapterRegistry
 */
export type CliType = string

