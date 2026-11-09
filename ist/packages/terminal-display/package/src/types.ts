/**
 * Terminal Display Types
 *
 * All type definitions for terminal display utilities
 */

/**
 * CLI display configuration
 * Used for tmux status bar, process titles, and list displays
 */
export interface DisplayConfig {
  /** Short icon for tmux and process title (e.g., '✽', '⬢') */
  icon: string

  /** Tmux status bar background color */
  statusBarColor: string

  /** Tmux status bar label text (e.g., 'Claude Code', 'Cursor Agent') */
  statusBarLabel: string
}

/**
 * Options for applying session display settings
 */
export interface SessionDisplayOptions {
  /** Session name to display */
  sessionName: string

  /** CLI type (claude, cursor, etc.) - defaults to 'claude' */
  cliType?: string

  /** Tmux session target name (if provided, tmux settings will be applied) */
  tmuxSession?: string

  /**
   * Profile name to show in the tmux status bar (e.g. 'demo-worker').
   * Omitted/empty → not rendered.
   */
  profile?: string

  /**
   * Session role to show in the tmux status bar (e.g. 'worker').
   * Display-only: callers pass the profile's `sessionRole` frontmatter value (the role SSOT)
   * verbatim — this package never derives or interprets a role. Omitted/empty → not rendered.
   */
  role?: string
}

/**
 * Session identity segment rendered in the tmux status bar (profile · role).
 * Both fields are optional; empty/whitespace-only values are omitted.
 */
export interface StatusBarIdentity {
  /** Profile name */
  profile?: string

  /** Session role (the profile's `sessionRole`, passed through verbatim) */
  role?: string
}

/**
 * Result of applying display settings
 */
export interface DisplayApplyResult {
  /** The process title that was set */
  processTitle: string

  /** Whether terminal tab title was set via ANSI escape */
  terminalTab: boolean

  /** Whether tmux status bar was configured */
  tmuxStatusBar?: boolean

  /** Whether tmux window name was set */
  tmuxWindowName?: boolean

  /**
   * Whether the tmux set-titles path was applied (ADDITIVE macOS/detach fix).
   * true = tmux `set-titles on` + `set-titles-string "#W"` succeeded; false = tmux
   * unavailable / command failed (silent no-op); undefined = not attempted (no tmuxSession).
   */
  tmuxSetTitles?: boolean
}

/**
 * Options for tmux command execution
 */
export interface TmuxCommandOptions {
  /** Target tmux session name */
  session: string

  /** Whether to throw on error (default: true) */
  throwOnError?: boolean
}
