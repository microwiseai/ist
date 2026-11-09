/**
 * What to send when a handler matches.
 *
 * - `string` (legacy form): type it literally, then press Enter. `''` presses Enter only.
 * - `{ text?, keys? }`: type `text` (if any), then press `keys` (if any) — NO implicit Enter.
 *   Key names are the @ist/terminal-backend v1 vocabulary (`Enter`, `Escape`, `Up`, `Down`,
 *   `Left`, `Right`, `Tab`, `BTab`, `Space`, `BSpace`, `C-c`, …). Aliases accepted here and
 *   mapped before reaching io: `Esc`→`Escape`, `ArrowUp/Down/Left/Right`→`Up/Down/Left/Right`,
 *   `Return`→`Enter`. At least one of text/keys must be non-empty.
 */
export type StartupResponse = string | { text?: string; keys?: readonly string[] }

/**
 * Handler for CLI startup prompts
 * Defines pattern to match and response to send
 */
export interface StartupPromptHandler {
  /** Pattern tested against the normalized plain-text screen (see StartupIO.capture). */
  pattern: RegExp
  /** Response to send (e.g. "1", or { keys: ['Down', 'Enter'] }) */
  response: StartupResponse
  /** Human-readable description */
  description: string
  /** Optional delay after sending response (ms), default 500 */
  delayAfter?: number
  /**
   * Also require a numbered selection line (`SELECTION_LINE`: `❯`/`›`/`>` marker before
   * `1.`/`1)`), so a pattern that also appears in conversation text cannot fire on its own.
   */
  requireSelection?: boolean
  /**
   * (0.3.1) Keys to press ONLY if this prompt is still on screen after `delayAfter` — for CLIs
   * where a digit commits the choice in new versions but only moves the cursor in old ones
   * (codex ≥0.166 vs older). "Still on screen" = the pattern's last match starts within the
   * last `CONFIRM_TAIL_LINES` non-empty lines and no OTHER handler matches the text from there on
   * (so a stale copy in scrollback, or the next prompt — e.g. codex's update window whose
   * default is "Update now" — never receives the Enter).
   */
  confirmIfStillShown?: readonly string[]
}

/**
 * Terminal access for startup handling, supplied by the caller (0.3.0: DIP — this package
 * runs no terminal command itself). Maps 1:1 onto @ist/terminal-backend v1 (`b`, session `name`):
 *   capture   → (await b.capture(name, { history: 50, onError: 'empty' })).text
 *   typeText  → b.typeText(name, text)
 *   pressKeys → b.pressKeys(name, keys)
 */
export interface StartupIO {
  /**
   * Current screen plus recent scrollback as PLAIN text (backend `.text`, not `.ansi`).
   * A failure should resolve to '' — a throw is also tolerated and counted as an empty screen.
   */
  capture(): Promise<string>
  /** Type `text` literally (no Enter). Errors propagate to the caller. */
  typeText(text: string): Promise<void>
  /** Press named keys in order (backend v1 key names). Errors propagate to the caller. */
  pressKeys(keys: string[]): Promise<void>
}

/**
 * Options for startup handler
 */
export interface StartupHandlerOptions {
  /** REQUIRED (0.3.0): how to read the screen and send input. */
  io?: StartupIO
  /** Maximum attempts to check for prompts */
  maxAttempts?: number
  /** Interval between checks (ms) */
  checkInterval?: number
  /** Enable debug logging */
  debug?: boolean
}

/**
 * Result of startup handling
 */
export interface StartupHandlerResult {
  /** Whether a prompt was handled */
  handled: boolean
  /** Description of handled prompt (if any) */
  description?: string
  /** Number of attempts made */
  attempts: number
}
