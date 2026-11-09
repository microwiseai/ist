import {
  IStatusPatternProvider,
  ActivityDetail,
  StatusPattern
} from '@ist/core'

/**
 * Claude Code status pattern provider
 *
 * Detects Claude Code's visual indicators in terminal output:
 * - Thinking: ✽ Working…, ✶, ✢, ∴, etc.
 * - Tool Running: ⎿ ToolName…
 * - Hook Running: Running Hooks…
 * - Completed: ○ (hollow circle)
 * - Stopped: Interrupted, Thought for N
 */
export class ClaudeStatusPatterns implements IStatusPatternProvider {
  readonly cliType = 'claude'

  // === Active Indicators ===
  // Must end with … or ... (in progress)
  private readonly THINKING_INDICATOR = /^[✽✶✢∴✻·*]\s+\S+.*(…|\.\.\.)\s*(\(|$)/m
  private readonly TOOL_RUNNING_INDICATOR = /^\s*⎿\s+\S+.*(…|\.\.\.)/m
  private readonly HOOK_RUNNING_INDICATOR = /Running\s+\S*[Hh]ooks?.*(…|\.\.\.)/m

  // === Stopped/Completed Indicators ===
  private readonly STOPPED_INDICATOR = /Interrupted|Thought for \d+/

  // === Tool Usage Pattern ===
  // ● + uppercase letter indicates tool in use
  private readonly TOOL_USAGE_PATTERN = /●\s+[A-Z]/

  isThinking(content: string): boolean {
    return this.THINKING_INDICATOR.test(content)
  }

  isToolRunning(content: string): boolean {
    return this.TOOL_RUNNING_INDICATOR.test(content)
  }

  isHookRunning(content: string): boolean {
    return this.HOOK_RUNNING_INDICATOR.test(content)
  }

  isStopped(content: string): boolean {
    // Check only last 5 lines to avoid matching past content
    const last5Lines = content.split('\n').slice(-5).join('\n')
    return this.STOPPED_INDICATOR.test(last5Lines)
  }

  hasPermissionPrompt(content: string): boolean {
    // Selection-style permission prompt
    if (
      content.includes('❯') &&
      (content.includes('Do you want to') ||
       content.includes('Yes') ||
       content.includes('allow all edits'))
    ) {
      return true
    }

    // y/n permission prompt
    if (/\(y\/n\)/i.test(content) || /\(yes\/no\)/i.test(content)) {
      return true
    }

    // AskUserQuestion style prompt
    if (content.includes('Enter to select')) {
      return true
    }

    return false
  }

  hasQuestionPrompt(content: string): boolean {
    return (
      content.includes('Would you like') ||
      content.includes('Which') ||
      content.includes('How would you')
    )
  }

  detectActivityDetail(content: string): ActivityDetail {
    // Compacting conversation (special system operation)
    if (content.includes('Compacting conversation')) {
      return 'compacting'
    }

    // Tool usage (● + uppercase)
    if (this.TOOL_USAGE_PATTERN.test(content)) {
      return 'using_tools'
    }

    // Default: thinking
    return 'thinking'
  }

  getPatterns(): StatusPattern[] {
    return [
      {
        name: 'thinking',
        pattern: this.THINKING_INDICATOR,
        description: 'Thinking indicator (✽ Working…, etc.)'
      },
      {
        name: 'tool_running',
        pattern: this.TOOL_RUNNING_INDICATOR,
        description: 'Tool running (⎿ ToolName…)'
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
        name: 'tool_usage',
        pattern: this.TOOL_USAGE_PATTERN,
        description: 'Tool in use (● + uppercase)'
      }
    ]
  }
}
