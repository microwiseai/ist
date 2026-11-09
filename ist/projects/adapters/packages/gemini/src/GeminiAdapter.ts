import {
  BaseAdapter,
  BuildCommandOptions,
  CliFeature,
  DisplayConfig,
  IExtendedPatternProvider,
  IStatusPatternProvider,
  StartupPromptHandler,
  StatusDetail,
  StatusPattern
} from '@ist/adapters-core'

/**
 * Gemini CLI status pattern provider
 *
 * Detect CURRENT state indicators only.
 *
 * State detection:
 * - waiting_input: box prompts (│ Apply, │ Allow, │ Do you want), confirmation
 * - busy: "esc to cancel" (without waiting prompt)
 * - idle: no active indicators (default)
 */
class GeminiPatterns implements IExtendedPatternProvider {
  readonly cliType = 'gemini'

  // ============ Waiting Input Patterns (highest priority) ============
  private readonly USER_CONFIRMATION = /waiting for user confirmation/i
  private readonly APPLY_CHANGE = /│\s*Apply this change/
  private readonly ALLOW_EXECUTION = /│\s*Allow execution/
  private readonly PROCEED_PROMPT = /│\s*Do you want to proceed/
  private readonly MULTILINE_CONFIRM = /(allow execution|do you want|apply this change)[\s\S]*?\n+[\s\S]*?\byes\b/i

  // ============ Busy Patterns ============
  private readonly ESC_TO_CANCEL = /esc to cancel/i

  // ============ Activity Indicators ============
  private readonly SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+\w+/
  private readonly TIMER = /\(esc to cancel,\s*\d+s\)/
  private readonly TOOL_BOX = /[╭╰].*✓/

  // Stopped/Error
  private readonly STOPPED_INDICATOR = /Interrupted|Error:|cancelled/i

  isThinking(content: string): boolean {
    if (this.hasPermissionPrompt(content)) {
      return false
    }
    return this.ESC_TO_CANCEL.test(content)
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
      this.USER_CONFIRMATION.test(content) ||
      this.APPLY_CHANGE.test(content) ||
      this.ALLOW_EXECUTION.test(content) ||
      this.PROCEED_PROMPT.test(content) ||
      this.MULTILINE_CONFIRM.test(content)
    )
  }

  hasQuestionPrompt(content: string): boolean {
    return this.MULTILINE_CONFIRM.test(content)
  }

  detectDetail(_content: string): StatusDetail {
    return 'thinking'
  }

  getPatterns(): StatusPattern[] {
    return [
      { name: 'user_confirmation', pattern: this.USER_CONFIRMATION, description: 'Waiting for user confirmation' },
      { name: 'apply_change', pattern: this.APPLY_CHANGE, description: 'Apply this change prompt' },
      { name: 'allow_execution', pattern: this.ALLOW_EXECUTION, description: 'Allow execution prompt' },
      { name: 'proceed_prompt', pattern: this.PROCEED_PROMPT, description: 'Do you want to proceed prompt' },
      { name: 'esc_to_cancel', pattern: this.ESC_TO_CANCEL, description: 'Esc to cancel (busy)' },
      { name: 'spinner', pattern: this.SPINNER, description: 'Braille spinner' },
      { name: 'tool_box', pattern: this.TOOL_BOX, description: 'Tool execution box' },
      { name: 'stopped', pattern: this.STOPPED_INDICATOR, description: 'Stopped/error' }
    ]
  }

  hasActiveIndicator(content: string): boolean {
    return this.isThinking(content) || this.isToolRunning(content)
  }

  getLastActiveIndicatorLine(content: string): number {
    const lines = content.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (line && (this.ESC_TO_CANCEL.test(line) || this.SPINNER.test(line))) {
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
        (this.APPLY_CHANGE.test(line) ||
          this.ALLOW_EXECUTION.test(line) ||
          this.PROCEED_PROMPT.test(line) ||
          this.USER_CONFIRMATION.test(line))
      ) {
        return i
      }
    }
    return -1
  }
}

/**
 * Google Gemini CLI adapter
 *
 * Supports:
 * - Model selection (--model)
 * - Sandbox mode (--sandbox)
 *
 * Does NOT support:
 * - Session resumption (stateless by default)
 * - System prompts (use project files)
 *
 * @see https://github.com/google-gemini/gemini-cli
 */
export class GeminiAdapter extends BaseAdapter {
  readonly type = 'gemini'
  readonly displayName = 'Gemini CLI'
  readonly command = 'gemini'

  protected readonly displayConfig: DisplayConfig = {
    icon: '✦',
    statusBarColor: 'yellow',
    statusBarLabel: 'Gemini'
  }

  protected readonly supportedFeatures: CliFeature[] = [
    'model-selection'  // Via --model
    // Note: 'session-id' NOT supported - Gemini is stateless
  ]

  protected readonly statusPatternProvider: IStatusPatternProvider = new GeminiPatterns()

  getSessionIdArg(): string | undefined {
    // Gemini doesn't support session persistence
    return undefined
  }

  /**
   * Generate a UUID session ID for Gemini
   * Note: Gemini is stateless, but we still generate an ID for tracking purposes
   */
  async generateSessionId(): Promise<string> {
    return crypto.randomUUID()
  }

  /**
   * Gemini CLI startup prompt handlers
   *
   * Gemini has interactive prompts during startup:
   * 1. Trust prompt - when entering a new/untrusted directory
   */
  getStartupPromptHandlers(): StartupPromptHandler[] {
    return [
      {
        pattern: /Do you trust the files in this folder[\s\S]*1\.\s*Trust folder/,
        response: '1',  // Trust folder
        description: 'Trust directory prompt',
        delayAfter: 500
      }
    ]
  }

  buildCommand(options: BuildCommandOptions): string {
    const args: string[] = [this.command, ...this.defaultArgs]

    // Note: Gemini doesn't support session resumption
    // Each invocation is stateless

    // Add extra args
    if (options.extraArgs) {
      args.push(...options.extraArgs)
    }

    return args.join(' ')
  }
}
