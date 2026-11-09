/**
 * @ist/adapters-core types.
 *
 * Since 0.4.3 the launch/display types and registry diagnostics are OWNED by
 * `@ist/cli-host-core` and re-exported here unchanged. The detection/response
 * types below remain here only for the compatibility period (design 10 §5.2);
 * they move to `@ist/detection-core` / `@ist/response-core` (P3).
 */
export type {
  AdapterRegistryDiagnostics,
  DisplayConfig,
  CliFeature,
  CliProfile,
  BuildCommandOptions
} from '@ist/cli-host-core'

// ─────────────────────────────────────────────────────────────────────────────
// Legacy detection types (→ @ist/detection-core, P3)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Status pattern definition
 * @deprecated detection domain — moves to @ist/detection-core.
 */
export interface StatusPattern {
  name: string
  pattern: RegExp
  description: string
}

/**
 * Status detail type
 * @deprecated detection domain — moves to @ist/detection-core.
 */
export type StatusDetail = 'thinking' | 'compacting' | 'tool_running' | 'hook_running' | null

/**
 * Interface for status pattern providers
 * @deprecated detection domain — moves to @ist/detection-core.
 */
export interface IStatusPatternProvider {
  readonly cliType: string
  isThinking(content: string): boolean
  isToolRunning(content: string): boolean
  isHookRunning(content: string): boolean
  isStopped(content: string): boolean
  hasPermissionPrompt(content: string): boolean
  hasQuestionPrompt(content: string): boolean
  getPatterns(): StatusPattern[]
}

/**
 * Structured permission request extracted from CLI terminal output.
 *
 * A normalized, ANSI-free description of what the CLI is asking the user to
 * approve. `kind` is a CLI-specific category (e.g. 'exec', 'apply_patch');
 * `target` is the normalized subject (a command line, a file path, etc.).
 * @deprecated detection domain — moves to @ist/detection-core.
 */
export interface PermissionRequest {
  /** CLI-specific request category, e.g. 'exec' | 'apply_patch' */
  kind: string
  /** Normalized subject of the request (command, file path, ...) — no raw ANSI */
  target: string
}

/**
 * Extended pattern provider with additional utilities
 *
 * These methods are optional and used for advanced detection features
 * like position-based priority checking.
 * @deprecated detection domain — moves to @ist/detection-core.
 */
export interface IExtendedPatternProvider extends IStatusPatternProvider {
  detectDetail(content: string): StatusDetail
  /** Check if content has any active indicator */
  hasActiveIndicator?(content: string): boolean
  /** Get line number of last active indicator */
  getLastActiveIndicatorLine?(content: string): number
  /** Get line number of last permission prompt */
  getLastPermissionLine?(content: string): number
  /**
   * Extract a structured permission request from terminal content (optional).
   * Returns null when no recognizable permission prompt is present.
   */
  extractPermissionRequest?(content: string): PermissionRequest | null
  /**
   * Fire-safety gate (optional): true only when the content shows a
   * fully-rendered, confirmable permission prompt safe to auto-approve.
   */
  canFire?(content: string): boolean
}

// ─────────────────────────────────────────────────────────────────────────────
// Legacy response types (→ @ist/response-core, P3)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A single approval keystroke sequence to send to the CLI.
 * `keys` is the literal key(s) to send (e.g. 'y', 'a', 'Escape'); `sendEnter`
 * indicates whether an Enter/Return must follow to confirm the choice.
 * @deprecated response domain — moves to @ist/response-core.
 */
export interface ApprovalKey {
  /** Literal key sequence to send (e.g. 'y', 'a', 'p', 'Escape') */
  keys: string
  /** Whether to send Enter/Return after `keys` to confirm */
  sendEnter: boolean
}

/**
 * Mapping of approval decisions to their keystroke sequences.
 * `yes`/`no` are always present; `yesRemember` is the optional "approve and
 * remember / approve for this session" variant when the CLI offers one.
 * @deprecated response domain — moves to @ist/response-core.
 */
export interface ApprovalKeyMap {
  /** Approve this single action */
  yes: ApprovalKey
  /** Approve + remember / approve for session (optional; CLI-dependent) */
  yesRemember?: ApprovalKey
  /** Reject / cancel */
  no: ApprovalKey
}

/**
 * Handler for CLI startup prompts (DIP interface)
 *
 * Some CLIs display interactive prompts during startup:
 * - Update prompts (e.g., "Update available, update now?")
 * - Trust prompts (e.g., "Do you trust this directory?")
 * @deprecated response domain — moves to @ist/response-core.
 */
/**
 * What to send when a startup handler matches. Same shape as @ist/cli-startup 0.3.0
 * `StartupResponse` (structurally identical, so handlers pass through unchanged).
 *
 * - `string` (legacy form): type it literally, then press Enter. `''` presses Enter only.
 * - `{ text?, keys? }`: type `text` (if any), then press `keys` (if any) — NO implicit Enter.
 *   e.g. `{ text: '1' }`, `{ keys: ['Down', 'Enter'] }`, `{ text: 'y', keys: ['Enter'] }`.
 *   Key names: @ist/terminal-backend v1 (`Enter`, `Escape`, `Up`, `Down`, `Tab`, …).
 *   At least one of text/keys must be non-empty (cli-startup throws TypeError otherwise).
 */
export type StartupResponse = string | { text?: string; keys?: readonly string[] }

export interface StartupPromptHandler {
  /** Pattern to match in terminal output */
  pattern: RegExp
  /** Response to send (e.g. "1", or { keys: ['Down', 'Enter'] }) — see {@link StartupResponse} */
  response: StartupResponse
  /** Human-readable description */
  description: string
  /** Optional delay after sending response (ms), default 500 */
  delayAfter?: number
  /**
   * Also require a numbered selection line (`❯`/`›`/`>` before `1.`/`1)`) on screen, so a
   * pattern that also appears in conversation text cannot fire on its own (cli-startup ≥ 0.3.0).
   */
  requireSelection?: boolean
  /**
   * Keys to press AFTER `response` only if this handler's prompt is STILL on screen once
   * `delayAfter` has elapsed (cli-startup ≥ 0.3.1). E.g. codex: `{ text: '2' }` +
   * `confirmIfStillShown: ['Enter']` — versions that act on the digit alone close the
   * prompt (no Enter sent); versions that only move the cursor still show it (Enter sent).
   * Key names: @ist/terminal-backend v1.
   */
  confirmIfStillShown?: readonly string[]
}
