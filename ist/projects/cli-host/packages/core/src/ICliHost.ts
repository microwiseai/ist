import type { BuildCommandOptions, CliFeature } from './launch/types'
import type { DisplayConfig } from './display/types'

/**
 * CLI host interface (launch + display) — one implementation per AI CLI.
 *
 * Successor of the launch/display half of `IAICliAdapter` (@ist/adapters-core).
 * INVARIANT: contains NO detection (status patterns) and NO response (approval
 * keys, startup prompt handlers) members. Those live in the detection/response
 * domains and are linked to a host only by the `type` string.
 */
export interface ICliHost {
  /** CLI identifier shared (as a plain string) by every domain, e.g. 'claude' */
  readonly type: string

  // ── display ───────────────────────────────────────────────────────────────
  readonly displayName: string
  getDisplayConfig(): DisplayConfig

  // ── launch ────────────────────────────────────────────────────────────────
  readonly command: string
  readonly defaultArgs: string[]

  /** Build a bash/POSIX SHELL STRING (single-quote wrapped + escaped) for the tmux path. */
  buildCommand(options: BuildCommandOptions): string

  /**
   * Build the CLI invocation as a CLEAN argv array — `[command, ...args]` with NO shell
   * quoting or escaping. For DIRECT process spawn (Windows ConPTY / node-pty).
   * Values are raw, unquoted and unsplit.
   *
   * WIN32 NOTE: element [0] is the LOGICAL command name (e.g. 'claude'); the launcher
   * resolves `.cmd`/`.ps1` shims (PATHEXT) and runs batch shims via `cmd.exe /c`.
   */
  buildArgs?(options: BuildCommandOptions): string[]

  getSessionIdArg(): string | undefined
  supportsFeature(feature: CliFeature): boolean

  /** Generate a unique session ID (provider-specific when needed). */
  generateSessionId(): Promise<string>

  /** Human-readable install hint for the underlying CLI binary (optional). */
  getInstallHint?(): string | undefined

  /**
   * Resolve the process prefix that actually launches this CLI (optional).
   *
   * CONTRACT: side-effect free (no file writes, no settings materialisation — so it must NOT
   * call `buildArgs`, which may write launch files, e.g. claude on win32). `prefix[0]` is the
   * executable: an ABSOLUTE path (caller may `fs.existsSync` it) or a bare name (caller does
   * its usual PATH lookup). Remaining elements are fixed leading args (e.g. copilot:
   * `[node, npm-loader.js]`). Callers use it for preflight/availability checks.
   * Default ({@link BaseCliHost}): `[command]`.
   */
  resolveLaunchPrefix?(): string[]

  /**
   * Env variable NAMES that must be REMOVED from the spawn env when launching this CLI
   * (optional). CLI knowledge: markers a parent session of the same CLI leaks to children
   * (e.g. claude's `CLAUDE_CODE_CHILD_SESSION`) that would make the new top-level session
   * behave as a nested child. User configuration variables are never listed.
   * The launcher (not the host) applies it. Default ({@link BaseCliHost}): `[]`.
   */
  getInheritedEnvToClear?(): string[]
}
