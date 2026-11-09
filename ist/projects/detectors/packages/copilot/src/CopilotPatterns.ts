import type {
  IExtendedPatternProvider,
  StatusPattern
} from '@ist/patterns-core'

/**
 * GitHub Copilot CLI status pattern provider
 *
 * Detects CURRENT state indicators only (ccmanager-style), for `@github/copilot`.
 *
 * Sources for the patterns below:
 * - LIVE-MEASURED (v1.0.76, AUTHORITATIVE): captured from a real interactive
 *   tmux session driving `@github/copilot`. The actual rendered approval box is:
 *       <intention title, e.g. "Remove the specified temporary path">
 *       │ <command, e.g. "rm -rf /tmp/..."> │
 *       Do you want to run this command?
 *       ❯ 1. Yes
 *         2. Yes, and don't ask again for `<tool>` in this repo (<path>)
 *         3. No, and tell Copilot what to do differently (Esc to stop)
 *       ↑/↓ to navigate · enter to select · esc to cancel
 *   Busy hint (live): "◉ Working esc interrupt" (NOT "Esc to cancel/stop").
 *   → Primary approval anchor: "Do you want to run this command?" +
 *     "No, and tell Copilot …". Busy: "Working"/"Thinking"/"Generating" +
 *     "esc interrupt"/"esc to cancel|stop".
 * - BUNDLE-STRINGS (v1.0.76 app.js): "Allow once"/"Always allow"/"Deny"/
 *   "Execute shell command" were extracted from the CLI bundle but do NOT appear
 *   in the live-rendered box above — kept only as best-effort fallbacks for
 *   other/newer renderings, never relied upon as the primary signal.
 * - LEGACY (ported from ccmanager/src/services/stateDetector/github-copilot.ts):
 *   "confirm with … enter", "do you want". Backward-compatible fallbacks.
 *
 * State mapping:
 * - waiting_input → hasPermissionPrompt() / hasQuestionPrompt() = true
 * - busy          → isThinking() = true (interrupt / activity indicator)
 * - idle          → all false (no busy, no permission)
 */
export class CopilotPatterns implements IExtendedPatternProvider {
  readonly cliType = 'copilot'

  // ============ Busy / activity indicators (LIVE-MEASURED v1.0.76) ============
  // Interrupt hint shown while the agent is actively working. Live footer is
  // "esc interrupt" (no "to"); older/other renderings use "Esc to cancel|stop".
  // Matches all three.
  private readonly ESC_INTERRUPT = /esc\s+(to\s+)?(cancel|stop|interrupt)/i
  // "Thinking" / "Generating" reasoning words.
  private readonly THINKING_WORD = /\b(Thinking|Generating)\b/i
  // "Working" — shown while a tool/command runs.
  private readonly WORKING_WORD = /\bWorking\b/i
  // Tool execution marker (shell command line). Supportive tool-detail signal.
  private readonly TOOL_CMD = /^\s*\$\s+.+/m

  // ============ Permission approval box (LIVE-MEASURED v1.0.76) ============
  // PRIMARY anchor — the live box header for a tool/shell approval.
  private readonly RUN_CONFIRM = /Do you want to run this command\?/i
  // Reject-with-reason line from the live approval box (option 3).
  private readonly TELL_COPILOT = /No,\s*and tell Copilot/i
  // BUNDLE-STRING fallbacks (NOT seen in the live box; best-effort only).
  private readonly ALLOW_ONCE = /\bAllow once\b/i
  private readonly ALWAYS_ALLOW = /\bAlways allow\b/i
  private readonly PERMISSION_TITLE = /\bExecute shell command\b/i

  // ============ Legacy permission patterns (ported from ccmanager) ============
  private readonly CONFIRM_ENTER = /confirm with .+ enter/i
  private readonly DO_YOU_WANT = /do you want/i

  // ============ Question / binary-confirm footer (MEASURED v1.0.76) ============
  // "Enter to select · Y / N" — a binary yes/no confirmation footer.
  // NOTE: the free-form `ask_user` clarifying-question render string was NOT
  // captured (interactive TUI pty needed) → best-effort. See plan §4 R3.
  private readonly YN_FOOTER = /\bY\s*\/\s*N\b/i

  isThinking(content: string): boolean {
    // Permission prompt takes priority over busy (waiting_input wins).
    if (this.hasPermissionPrompt(content)) {
      return false
    }
    return (
      this.ESC_INTERRUPT.test(content) ||
      this.THINKING_WORD.test(content) ||
      this.WORKING_WORD.test(content)
    )
  }

  isToolRunning(content: string): boolean {
    // Tool running = busy AND a tool/command indicator is visible.
    return (
      this.isThinking(content) &&
      (this.WORKING_WORD.test(content) || this.TOOL_CMD.test(content))
    )
  }

  isHookRunning(_content: string): boolean {
    // Copilot exposes user-level hooks (~/.copilot/hooks/) but the CLI does not
    // surface a distinct "hook running" terminal indicator → always false.
    return false
  }

  isStopped(content: string): boolean {
    // Copilot's idle input-prompt exact string was not captured in
    // non-interactive runs (plan §4 R5) → infer idle by ABSENCE of any busy or
    // permission indicator in the recent output.
    const last10Lines = content.split('\n').slice(-10).join('\n')
    return (
      !this.isThinking(last10Lines) &&
      !this.hasPermissionPrompt(last10Lines) &&
      !this.hasQuestionPrompt(last10Lines)
    )
  }

  hasPermissionPrompt(content: string): boolean {
    return (
      // LIVE-MEASURED v1.0.76 approval box (primary)
      this.RUN_CONFIRM.test(content) ||
      this.TELL_COPILOT.test(content) ||
      // BUNDLE-STRING fallbacks (not in live box)
      this.ALLOW_ONCE.test(content) ||
      this.ALWAYS_ALLOW.test(content) ||
      this.PERMISSION_TITLE.test(content) ||
      // LEGACY (ccmanager) fallbacks
      this.CONFIRM_ENTER.test(content) ||
      this.DO_YOU_WANT.test(content)
    )
  }

  hasQuestionPrompt(content: string): boolean {
    // A standalone binary Y/N confirmation that is NOT the tool-permission box.
    // Best-effort: the dedicated ask_user prompt string is UNKNOWN (plan §4 R3).
    return this.YN_FOOTER.test(content) && !this.hasPermissionPrompt(content)
  }

  detectDetail(_content: string): null {
    // detail detection removed — always return null for backward compat
    // (matches the detection-patterns remove-detail refactor: codex/gemini).
    return null
  }

  getPatterns(): StatusPattern[] {
    return [
      {
        name: 'esc_interrupt',
        pattern: this.ESC_INTERRUPT,
        description: 'esc interrupt / Esc to cancel|stop (busy interrupt hint)'
      },
      {
        name: 'thinking_word',
        pattern: this.THINKING_WORD,
        description: 'Thinking/Generating activity word'
      },
      {
        name: 'working_word',
        pattern: this.WORKING_WORD,
        description: 'Working activity word (tool running)'
      },
      {
        name: 'tool_cmd',
        pattern: this.TOOL_CMD,
        description: 'Tool command ($ ...)'
      },
      {
        name: 'run_confirm',
        pattern: this.RUN_CONFIRM,
        description: 'Live approval box header: Do you want to run this command?'
      },
      {
        name: 'allow_once',
        pattern: this.ALLOW_ONCE,
        description: 'Bundle-string fallback: Allow once (not in live box)'
      },
      {
        name: 'always_allow',
        pattern: this.ALWAYS_ALLOW,
        description: 'Approval option: Always allow'
      },
      {
        name: 'tell_copilot',
        pattern: this.TELL_COPILOT,
        description: 'Approval reject-with-reason line'
      },
      {
        name: 'permission_title',
        pattern: this.PERMISSION_TITLE,
        description: 'Permission request title (Execute shell command)'
      },
      {
        name: 'confirm_enter',
        pattern: this.CONFIRM_ENTER,
        description: 'Legacy: confirm with ... enter'
      },
      {
        name: 'do_you_want',
        pattern: this.DO_YOU_WANT,
        description: 'Legacy: do you want prompt'
      },
      {
        name: 'yn_footer',
        pattern: this.YN_FOOTER,
        description: 'Binary Y / N confirmation footer'
      }
    ]
  }

  // ============ Extended methods ============

  hasActiveIndicator(content: string): boolean {
    return this.isThinking(content) || this.isToolRunning(content)
  }

  getLastActiveIndicatorLine(content: string): number {
    const lines = content.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (
        line &&
        (this.ESC_INTERRUPT.test(line) ||
          this.THINKING_WORD.test(line) ||
          this.WORKING_WORD.test(line))
      ) {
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
        (this.RUN_CONFIRM.test(line) ||
          this.TELL_COPILOT.test(line) ||
          this.ALLOW_ONCE.test(line) ||
          this.ALWAYS_ALLOW.test(line) ||
          this.PERMISSION_TITLE.test(line) ||
          this.CONFIRM_ENTER.test(line) ||
          this.DO_YOU_WANT.test(line))
      ) {
        return i
      }
    }
    return -1
  }
}
