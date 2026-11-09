import { AgyCliHost } from '@ist/cli-host-agy'
import type {
  ApprovalKeyMap,
  IAICliAdapter,
  IExtendedPatternProvider,
  IStatusPatternProvider,
  PermissionRequest,
  StartupPromptHandler,
  StatusDetail,
  StatusPattern
} from '@ist/adapters-core'

/**
 * Antigravity (agy) CLI status pattern provider.
 *
 * Patterns CORRECTED against real agy 1.2.4 TUI output captured via tmux
 * capture-pane on 2026-09-17 (agy is "Antigravity CLI", a Gemini 3.x front-end).
 * Raw frames saved to /tmp/agy-cap-*.log during capture. Confirmed live states
 * are marked "CONFIRMED real"; a couple of error/stopped variants could not be
 * triggered and remain seeded from Gemini (flagged TODO(agy-unverified)).
 *
 * Real captured frames (verbatim, trimmed):
 *   BUSY:        "⣾  Generating..."   (+ status line "esc to cancel")
 *   THOUGHT:     "▸ Thought for 5s, 951 tokens"
 *   TOOL CALL:   "● Bash(echo INTEGRATION_TEST_MARKER) (ctrl+o to expand)"
 *                "● Edit(~/.gemini/.../hello.txt) (ctrl+o to expand)"
 *   PERMISSION:  "Requesting permission for:"
 *                "Run this command?"
 *                "> 1. Yes, run command"
 *                "  4. No, cancel"
 *                "↑/↓ Navigate · tab Amend · ctrl+g edit/expand command"
 *   TRUST:       "Do you trust the contents of this project?"
 *                "> Yes, I trust this folder" / "  No, exit"
 *   IDLE:        prompt ">" + status line "? for shortcuts"
 *
 * Detect CURRENT state indicators only.
 */
class AgyPatterns implements IExtendedPatternProvider {
  readonly cliType = 'agy'

  // ============ Waiting Input / Permission Patterns (highest priority) ============
  // CONFIRMED real (agy 1.2.4 tmux capture):
  private readonly REQUESTING_PERMISSION = /Requesting permission for:/i
  private readonly RUN_COMMAND_PROMPT = /Run this command\?/i
  private readonly YES_RUN_OPTION = /\d+\.\s*Yes, run command/i
  // Permission menu footer — nav hints unique to the approval prompt:
  private readonly PERMISSION_NAV = /tab Amend[\s\S]*?edit\/expand command/i
  // Trust-directory prompt (shown once on entering an untrusted folder):
  private readonly TRUST_PROMPT = /Do you trust the contents of this project\?/i

  // ============ Busy Patterns ============
  // CONFIRMED real: "⣾  Generating..." body + status line "esc to cancel".
  private readonly ESC_TO_CANCEL = /esc to cancel/i
  private readonly GENERATING = /Generating\.\.\./

  // ============ Activity Indicators ============
  // CONFIRMED real: agy uses the FULL braille spinner block (observed ⣾ ⣯ ⡿),
  // NOT the narrow ⠋⠙⠹ set Gemini used. Match the whole U+2800–U+28FF range.
  private readonly SPINNER = /[⠀-⣿]\s+\w+/
  // CONFIRMED real: tool calls render as "● Bash(...)" / "● Edit(...) (ctrl+o to expand)".
  private readonly TOOL_BOX = /●\s+\w+\(|\(ctrl\+o to expand\)/
  // CONFIRMED real: completed reasoning line, e.g. "▸ Thought for 5s, 951 tokens".
  private readonly THOUGHT = /▸\s*Thought for\s+\d+s/i

  // ============ Stopped/Error ============
  // TODO(agy-unverified): could not trigger interrupt/error frames during
  // capture; these remain the Gemini seed values and should be confirmed
  // against a real agy error/cancel frame before being trusted.
  private readonly STOPPED_INDICATOR = /Interrupted|Error:|cancelled/i

  isThinking(content: string): boolean {
    // NOTE: "esc to cancel" ALSO appears in the status line while the permission
    // prompt is on screen (confirmed in capture), so permission must win first.
    if (this.hasPermissionPrompt(content)) {
      return false
    }
    return (
      this.ESC_TO_CANCEL.test(content) ||
      this.GENERATING.test(content) ||
      this.SPINNER.test(content)
    )
  }

  isToolRunning(content: string): boolean {
    return this.isThinking(content) && this.TOOL_BOX.test(content)
  }

  isHookRunning(_content: string): boolean {
    return false
  }

  isStopped(content: string): boolean {
    const last5Lines = content.split('\n').slice(-5).join('\n')
    return this.STOPPED_INDICATOR.test(last5Lines)
  }

  hasPermissionPrompt(content: string): boolean {
    return (
      this.REQUESTING_PERMISSION.test(content) ||
      this.RUN_COMMAND_PROMPT.test(content) ||
      this.YES_RUN_OPTION.test(content) ||
      this.PERMISSION_NAV.test(content) ||
      this.TRUST_PROMPT.test(content)
    )
  }

  hasQuestionPrompt(content: string): boolean {
    // agy's tool-approval prompt is the observed interactive prompt; a distinct
    // free-form "question" prompt was not observed in capture.
    // TODO(agy-unverified): confirm whether ask_question renders differently.
    return this.PERMISSION_NAV.test(content)
  }

  /**
   * Extract a structured permission request from agy TUI content (ADDITIVE).
   *
   * CONFIRMED real (agy 1.2.4) command-approval shape:
   *   Requesting permission for:
   *      <command>
   *   Run this command?
   *   > 1. Yes, run command
   *
   * The command is the first non-empty line AFTER "Requesting permission for:"
   * and BEFORE "Run this command?". kind='exec'.
   *
   * TODO(agy-unverified): a file-write/apply approval frame could not be
   * triggered during capture (edits auto-ran once the folder was trusted). If
   * agy renders a distinct edit-approval header, add an 'apply_patch'/'write'
   * branch here — for now every recognized prompt is classified 'exec'.
   */
  extractPermissionRequest(content: string): PermissionRequest | null {
    if (!this.REQUESTING_PERMISSION.test(content)) {
      return null
    }
    const lines = content.split('\n')
    const start = lines.findIndex((l) => this.REQUESTING_PERMISSION.test(l))
    if (start === -1) return null
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i]
      if (this.RUN_COMMAND_PROMPT.test(line)) break
      const trimmed = line.trim()
      if (trimmed.length > 0) {
        return { kind: 'exec', target: trimmed }
      }
    }
    // Header present but the command line hasn't rendered yet.
    return { kind: 'exec', target: '' }
  }

  /**
   * Fire-safety gate (ADDITIVE): only auto-approve once the numbered approval
   * menu has FULLY rendered — the "Run this command?" question, the first
   * "Yes, run command" option, AND the terminal "No, cancel" option must all be
   * present. Requiring the last option guards against firing on a partially
   * painted menu.
   */
  canFire(content: string): boolean {
    return (
      this.RUN_COMMAND_PROMPT.test(content) &&
      this.YES_RUN_OPTION.test(content) &&
      /\d+\.\s*No,\s*cancel/i.test(content)
    )
  }

  detectDetail(_content: string): StatusDetail {
    return 'thinking'
  }

  getPatterns(): StatusPattern[] {
    return [
      { name: 'requesting_permission', pattern: this.REQUESTING_PERMISSION, description: 'Requesting permission for tool (confirmed)' },
      { name: 'run_command_prompt', pattern: this.RUN_COMMAND_PROMPT, description: 'Run this command? approval (confirmed)' },
      { name: 'yes_run_option', pattern: this.YES_RUN_OPTION, description: 'Yes, run command menu option (confirmed)' },
      { name: 'permission_nav', pattern: this.PERMISSION_NAV, description: 'Permission menu footer nav hints (confirmed)' },
      { name: 'trust_prompt', pattern: this.TRUST_PROMPT, description: 'Trust this project prompt (confirmed)' },
      { name: 'esc_to_cancel', pattern: this.ESC_TO_CANCEL, description: 'Esc to cancel (busy, confirmed)' },
      { name: 'generating', pattern: this.GENERATING, description: 'Generating... busy body (confirmed)' },
      { name: 'spinner', pattern: this.SPINNER, description: 'Full-range braille spinner (confirmed)' },
      { name: 'tool_box', pattern: this.TOOL_BOX, description: 'Tool call marker ● Name(...) (confirmed)' },
      { name: 'thought', pattern: this.THOUGHT, description: 'Thought for Ns reasoning line (confirmed)' },
      { name: 'stopped', pattern: this.STOPPED_INDICATOR, description: 'Stopped/error (unverified, Gemini seed)' }
    ]
  }

  hasActiveIndicator(content: string): boolean {
    return this.isThinking(content) || this.isToolRunning(content)
  }

  getLastActiveIndicatorLine(content: string): number {
    // IMPORTANT: do NOT key off "esc to cancel" here. In agy that string is the
    // PERSISTENT bottom status-bar hint and is also rendered BELOW the permission
    // menu while a prompt is up (confirmed in capture). Position-based detectors
    // compare this index against the permission-line index; counting the bottom
    // status bar as the last active indicator makes a waiting permission frame
    // misclassify as active. The reliable busy signals are the spinner and the
    // "Generating..." body line.
    const lines = content.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (line && (this.GENERATING.test(line) || this.SPINNER.test(line))) {
        return i
      }
    }
    return -1
  }

  getLastPermissionLine(content: string): number {
    const lines = content.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (
        line &&
        (this.REQUESTING_PERMISSION.test(line) ||
          this.RUN_COMMAND_PROMPT.test(line) ||
          this.YES_RUN_OPTION.test(line) ||
          this.PERMISSION_NAV.test(line) ||
          this.TRUST_PROMPT.test(line))
      ) {
        return i
      }
    }
    return -1
  }
}

/**
 * Google Antigravity (agy) CLI adapter.
 *
 * COMPATIBILITY WRAPPER (design 10 §5.2): launch + display (type, displayName,
 * command, displayConfig, supportedFeatures, getSessionIdArg, buildCommand,
 * buildArgs, generateSessionId) are inherited from `@ist/cli-host-agy`
 * `AgyCliHost`. This class only adds the legacy detection/response members
 * (status pattern provider, approval keys, startup prompt handlers) until they
 * move to detection-/response-agy.
 *
 * @see https://antigravity (Google Antigravity CLI, Gemini successor)
 */
export class AgyAdapter extends AgyCliHost implements IAICliAdapter {
  /** @deprecated detection domain — moves to @ist/detection-agy. */
  protected readonly statusPatternProvider: IStatusPatternProvider = new AgyPatterns()

  /** @deprecated detection domain — moves to @ist/detection-agy. */
  getStatusPatternProvider(): IStatusPatternProvider {
    return this.statusPatternProvider
  }

  /**
   * Approval-key map for the agy numbered-menu permission prompt (agy 1.2.4).
   *
   * CONFIRMED real menu shape:
   *   > 1. Yes, run command
   *     2. Yes, and always allow in this conversation for commands that start with '<x>'
   *     3. Yes, and always allow for commands that start with '<x>' (Persist to settings.json)
   *     4. No, cancel
   *
   * agy is a NUMBER-MENU CLI: each choice is selected by typing its number and
   * pressing Enter (confirmed end-to-end — `imessenger approve w1 1` worked, i.e.
   * number + Enter). So every ApprovalKey uses sendEnter:true.
   *
   * Generic-first: when `content` is supplied, the actual option numbers are
   * parsed from the rendered menu (guards against the numbering shifting between
   * prompt variants). Falls back to the measured 1 / 2 / 4 when a line is absent.
   * yesRemember maps to the "always allow in this conversation" option (session
   * scope) — NOT the "Persist to settings.json" one — and is omitted if no
   * "always allow" option is present.
   */
  getApprovalKeys(content?: string): ApprovalKeyMap {
    let yesNum = '1'
    let rememberNum: string | undefined = '2'
    let noNum = '4'

    if (content) {
      const lines = content.split('\n')
      const find = (re: RegExp): string | undefined => {
        for (const line of lines) {
          const m = line.match(re)
          if (m) return m[1]
        }
        return undefined
      }
      yesNum = find(/(\d+)\.\s*Yes,\s*run command/i) ?? yesNum
      // "always allow ... in this conversation" = session-scope remember.
      rememberNum = find(/(\d+)\.\s*Yes,\s*and always allow in this conversation/i)
      noNum = find(/(\d+)\.\s*No,\s*cancel/i) ?? noNum
    }

    const map: ApprovalKeyMap = {
      yes: { keys: yesNum, sendEnter: true },
      no: { keys: noNum, sendEnter: true }
    }
    if (rememberNum) {
      map.yesRemember = { keys: rememberNum, sendEnter: true }
    }
    return map
  }

  /**
   * agy CLI startup prompt handlers.
   *
   * Trust prompt (new/untrusted folder), agy 1.4.12, both platforms:
   *   Do you trust the contents of this project?
   *   > Yes, I trust this folder
   *     No, exit
   * The menu is UN-numbered (↑/↓ + Enter) and the cursor defaults to "Yes" — typing
   * '1' does nothing (win-agy-poc §3). So the response is EMPTY = Enter only
   * (cli-startup sends `response` then Enter). The pattern requires the "Yes, I
   * trust this folder" option to be painted, so the key is never sent before the
   * menu is drawn (keys sent earlier are dropped).
   */
  getStartupPromptHandlers(): StartupPromptHandler[] {
    return [
      {
        pattern: /Do you trust the contents of this project\?[\s\S]*Yes, I trust this folder/i,
        response: '',
        description: 'Trust directory prompt (Enter = default "Yes, I trust this folder")',
        delayAfter: 500
      }
    ]
  }
}
