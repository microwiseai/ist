import type {
  IExtendedPatternProvider,
  StatusPattern
} from '@ist/patterns-core'

/**
 * OpenAI Codex CLI status pattern provider
 *
 * Detects Codex CLI's visual indicators in terminal output (tmux capture-pane):
 *
 * Active:
 *   - '• Working (7s • esc to interrupt)' → primary busy marker
 *
 * Permission:
 *   - 'Do you trust the contents of this directory?'
 *   - 'Would you like to run the following command?'
 *   - '› 1. Yes, proceed (y)'
 *   - 'Press enter to confirm or esc to cancel'
 *
 * Stopped:
 *   - '✗ You canceled the request to run rm hello.txt'
 *   - '■ Conversation interrupted - tell the model what to do differently.'
 *
 * Idle:
 *   - '› Find and fix a bug in @filename' (input prompt placeholder)
 */
export class CodexPatterns implements IExtendedPatternProvider {
  readonly cliType = 'codex'

  // ============================================================================
  // Active Indicators
  // ============================================================================

  // '• Working (7s • esc to interrupt)' - primary busy marker
  private readonly WORKING_INDICATOR = /^• Working \(\d+s/m

  // 'esc to interrupt' appears in working line
  private readonly ESC_TO_INTERRUPT = /esc to interrupt/

  // ============================================================================
  // Permission Prompts
  // ============================================================================

  // 'Do you trust the contents of this directory?'
  private readonly TRUST_PROMPT = /Do you trust the contents/

  // 'Would you like to run the following command?'
  private readonly COMMAND_APPROVAL = /Would you like to run the following command/

  // '› 1. Yes, proceed (y)' / '› 2. Yes, and don't ask again... (p)'
  private readonly APPROVAL_CHOICE = /^\s*›\s+\d+\.\s+Yes/m

  // 'Press enter to confirm or esc to cancel'
  private readonly CONFIRM_PROMPT = /Press enter to confirm or esc to cancel/

  // ============================================================================
  // Stopped/Interrupted
  // ============================================================================

  // '✗ You canceled the request to run rm hello.txt'
  private readonly CANCELED = /^✗ You canceled/m

  // '■ Conversation interrupted - tell the model what to do differently.'
  private readonly CONVERSATION_INTERRUPTED = /^■ Conversation interrupted/m

  // ============================================================================
  // IExtendedPatternProvider - Core Methods
  // ============================================================================

  isThinking(content: string): boolean {
    return (
      this.WORKING_INDICATOR.test(content) ||
      this.ESC_TO_INTERRUPT.test(content)
    )
  }

  isToolRunning(content: string): boolean {
    return this.isThinking(content)
  }

  isHookRunning(_content: string): boolean {
    // Codex doesn't have hooks concept
    return false
  }

  isStopped(content: string): boolean {
    return (
      this.CANCELED.test(content) ||
      this.CONVERSATION_INTERRUPTED.test(content)
    )
  }

  hasPermissionPrompt(content: string): boolean {
    return (
      this.TRUST_PROMPT.test(content) ||
      this.COMMAND_APPROVAL.test(content) ||
      this.APPROVAL_CHOICE.test(content) ||
      this.CONFIRM_PROMPT.test(content)
    )
  }

  hasQuestionPrompt(content: string): boolean {
    // Codex uses structured approval prompts, not free-form questions
    return this.COMMAND_APPROVAL.test(content)
  }

  getPatterns(): StatusPattern[] {
    return [
      {
        name: 'working',
        pattern: this.WORKING_INDICATOR,
        description: 'Working indicator (• Working (Ns • esc to interrupt))'
      },
      {
        name: 'esc_to_interrupt',
        pattern: this.ESC_TO_INTERRUPT,
        description: 'Interrupt affordance (esc to interrupt)'
      },
      {
        name: 'canceled',
        pattern: this.CANCELED,
        description: 'Canceled (✗ You canceled...)'
      },
      {
        name: 'interrupted',
        pattern: this.CONVERSATION_INTERRUPTED,
        description: 'Interrupted (■ Conversation interrupted...)'
      },
      {
        name: 'trust_prompt',
        pattern: this.TRUST_PROMPT,
        description: 'Trust prompt (Do you trust...)'
      },
      {
        name: 'command_approval',
        pattern: this.COMMAND_APPROVAL,
        description: 'Command approval (Would you like to run...)'
      },
      {
        name: 'approval_choice',
        pattern: this.APPROVAL_CHOICE,
        description: 'Approval choice (› 1. Yes, proceed)'
      }
    ]
  }

  // ============================================================================
  // IExtendedPatternProvider - Extended Methods
  // ============================================================================

  hasActiveIndicator(content: string): boolean {
    return this.isThinking(content)
  }

  getLastActiveIndicatorLine(content: string): number {
    const lines = content.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (
        line != null &&
        (this.WORKING_INDICATOR.test(line) ||
          this.ESC_TO_INTERRUPT.test(line))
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
        line != null &&
        (this.TRUST_PROMPT.test(line) ||
          this.COMMAND_APPROVAL.test(line) ||
          this.APPROVAL_CHOICE.test(line) ||
          this.CONFIRM_PROMPT.test(line))
      ) {
        return i
      }
    }
    return -1
  }
}
