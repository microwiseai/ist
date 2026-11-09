import type {
  IExtendedPatternProvider,
  StatusPattern
} from '@ist/patterns-core'

/**
 * Claude Code status pattern provider
 *
 * Detects Claude Code's visual indicators in terminal output:
 * - Thinking: ✽ Working…, ✶, ✢, ∴, etc.
 * - Hook Running: Running Hooks…
 * - Done summary (turn complete): ✻ Worked for N (no ellipsis)
 * - Completed: ○ (hollow circle)
 * - Stopped: Interrupted, Thought for N
 *
 * NOTE: tool-running ("⎿ Running…") detection was intentionally removed — Claude
 * status now uses the DONE-indicator model (see getLastSpinnerLine).
 */
export class ClaudePatterns implements IExtendedPatternProvider {
  readonly cliType = 'claude'

  // === Active Indicators ===
  // Must end with … or ... (in progress)
  private readonly THINKING_INDICATOR = /^[✽✶✢∴✻·*]\s+\S+.*(…|\.\.\.)\s*(\(|$)/m
  private readonly HOOK_RUNNING_INDICATOR = /Running\s+\S*[Hh]ooks?.*(…|\.\.\.)/m

  // === Done-summary Indicator (turn complete) ===
  // When a turn finishes, the live spinner is replaced IN PLACE by a past-tense
  // summary line: "✻ Worked for 7m 35s", "✻ Cooked for 29s". The verb is random
  // (no whitelist) — match the STRUCTURE: spinner glyph + a word + " for " + digit,
  // and crucially NO ellipsis (that is what separates it from a LIVE spinner).
  private readonly DONE_INDICATOR = /^\s*[✽✶✢∴✻]\s+\S+\s+for\s+\d/m

  // === Stopped/Completed Indicators ===
  private readonly STOPPED_INDICATOR = /Interrupted|Thought for \d+/

  // === Compacting Pattern ===
  private readonly COMPACTING_PATTERN = /Compacting conversation/

  // === Permission/Question Patterns ===
  private readonly YN_PERMISSION_PATTERN = /\(y\/n\)/i
  private readonly YESNO_PERMISSION_PATTERN = /\(yes\/no\)/i
  private readonly MENU_PERMISSION_PATTERN = /^\s*❯\s*\d*\.?\s*Yes/m
  private readonly ENTER_SELECT_PATTERN = /Enter to select/
  private readonly ESC_CANCEL_PATTERN = /Esc to cancel/
  private readonly QUESTION_PATTERNS = [/Would you like/, /Which/, /How would you/]

  isThinking(content: string): boolean {
    return this.THINKING_INDICATOR.test(content)
  }

  isHookRunning(content: string): boolean {
    return this.HOOK_RUNNING_INDICATOR.test(content)
  }

  isStopped(content: string): boolean {
    const last5Lines = content.split('\n').slice(-5).join('\n')
    return this.STOPPED_INDICATOR.test(last5Lines)
  }

  hasPermissionPrompt(content: string): boolean {
    if (this.YN_PERMISSION_PATTERN.test(content)) return true
    if (this.YESNO_PERMISSION_PATTERN.test(content)) return true
    if (this.MENU_PERMISSION_PATTERN.test(content)) return true
    if (
      content.includes('❯') &&
      (content.includes('Do you want to') || content.includes('allow all edits'))
    ) {
      return true
    }
    if (this.ENTER_SELECT_PATTERN.test(content)) return true
    if (this.ESC_CANCEL_PATTERN.test(content) && /^\s*❯/m.test(content)) return true
    return false
  }

  hasQuestionPrompt(content: string): boolean {
    return this.QUESTION_PATTERNS.some((pattern) => pattern.test(content))
  }

  getPatterns(): StatusPattern[] {
    return [
      {
        name: 'thinking',
        pattern: this.THINKING_INDICATOR,
        description: 'Thinking indicator (✽ Working…, etc.)'
      },
      {
        name: 'hook_running',
        pattern: this.HOOK_RUNNING_INDICATOR,
        description: 'Hook running (Running Hooks…)'
      },
      {
        name: 'stopped',
        pattern: this.STOPPED_INDICATOR,
        description: 'Stopped/completed (Interrupted, Thought for N)'
      },
      {
        name: 'compacting',
        pattern: this.COMPACTING_PATTERN,
        description: 'Compacting conversation'
      },
      {
        name: 'yn_permission',
        pattern: this.YN_PERMISSION_PATTERN,
        description: 'Y/N prompt'
      },
      {
        name: 'menu_permission',
        pattern: this.MENU_PERMISSION_PATTERN,
        description: 'Menu prompt'
      },
      {
        name: 'enter_select',
        pattern: this.ENTER_SELECT_PATTERN,
        description: 'Enter to select'
      }
    ]
  }

  hasActiveIndicator(content: string): boolean {
    return this.isThinking(content) || this.isHookRunning(content)
  }

  getLastActiveIndicatorLine(content: string): number {
    const lines = content.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (
        line &&
        (this.THINKING_INDICATOR.test(line) || this.HOOK_RUNNING_INDICATOR.test(line))
      ) {
        return i
      }
    }
    return -1
  }

  /**
   * Classify the bottom-most "spinner-form" line in the content.
   *
   * Claude Code keeps exactly one spinner line just above the input box. While a
   * turn runs it is a LIVE spinner ("✻ Effecting… (2m · ↓ …)"); when the turn ends
   * it is REPLACED in place by a DONE summary ("✻ Worked for 7m 35s"). Queued user
   * messages can push it upward, but it remains the bottom-most spinner-form line —
   * so its position is irrelevant, only its kind matters.
   *
   * Scans bottom-up and returns the first line that is unambiguously a spinner:
   *   - LIVE  (THINKING_INDICATOR, ends with … / ...)        -> { kind: 'live' }
   *   - DONE  (DONE_INDICATOR, "✻ <word> for <n>", no …)     -> { kind: 'done' }
   * Lines that are neither (stray bullets, normal output, footers) are skipped so a
   * leading "·"/"*" bullet in prose cannot be mistaken for a spinner. Returns null
   * when there is no spinner-form line at all.
   */
  getLastSpinnerLine(
    content: string
  ): { index: number; kind: 'live' | 'done' } | null {
    const lines = content.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (!line) continue
      // LIVE takes precedence: a line like "✻ Waiting for 3 things…" is live, not done.
      if (this.THINKING_INDICATOR.test(line)) {
        return { index: i, kind: 'live' }
      }
      if (this.DONE_INDICATOR.test(line)) {
        return { index: i, kind: 'done' }
      }
      // Neither form -> not a spinner line, keep scanning upward.
    }
    return null
  }

  getLastPermissionLine(content: string): number {
    const lines = content.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (
        line &&
        (this.YN_PERMISSION_PATTERN.test(line) ||
          this.YESNO_PERMISSION_PATTERN.test(line) ||
          this.MENU_PERMISSION_PATTERN.test(line) ||
          this.ENTER_SELECT_PATTERN.test(line))
      ) {
        return i
      }
    }
    return -1
  }
}
