import type {
  IExtendedPatternProvider,
  StatusPattern
} from '@ist/patterns-core'

/**
 * Cursor Agent status pattern provider
 *
 * Based on ccmanager's approach: detect CURRENT state indicators only
 * Reference: ccmanager/src/services/stateDetector/cursor.ts
 *
 * State detection:
 * - waiting_input: (y) (enter), keep (n), auto (shift+tab)
 * - busy: ctrl+c to stop
 * - idle: no active indicators (default)
 */
export class CursorPatterns implements IExtendedPatternProvider {
  readonly cliType = 'cursor'

  // ============ Waiting Input Patterns (highest priority) ============
  // "(y) (enter)" style prompt
  private readonly Y_ENTER = /\(y\)\s*\(enter\)/i
  // "keep (n)" option
  private readonly KEEP_N = /keep\s*\(n\)/i
  // "auto ... (shift+tab)"
  private readonly AUTO_SHIFT_TAB = /auto\s.*\(shift\+tab\)/i

  // ============ Busy Patterns ============
  // "ctrl+c to stop" indicates actively running
  private readonly CTRL_C_STOP = /ctrl\+c to stop/i

  // ============ Activity Indicators (for detail, not state) ============
  // Hexagon streaming: ⬢/⬡ Generating/Running
  private readonly STREAMING = /[⬢⬡]\s*(Generating|Running)/
  // Tool execution: $ command
  private readonly TOOL_CMD = /^\$\s+.+/m

  // Stopped/Idle
  private readonly IDLE_PROMPT = /→\s+(Add a follow-up|Start a new|Type a message)/

  isThinking(content: string): boolean {
    // Busy = "ctrl+c to stop" WITHOUT waiting_input patterns
    if (this.hasPermissionPrompt(content)) {
      return false  // waiting_input takes priority
    }
    return this.CTRL_C_STOP.test(content)
  }

  isToolRunning(content: string): boolean {
    // Tool running = busy + tool indicator visible
    return this.isThinking(content) && (this.TOOL_CMD.test(content) || this.STREAMING.test(content))
  }

  isHookRunning(_content: string): boolean {
    return false
  }

  isStopped(content: string): boolean {
    const last10Lines = content.split('\n').slice(-10).join('\n')
    return this.IDLE_PROMPT.test(last10Lines)
  }

  hasPermissionPrompt(content: string): boolean {
    // Check for specific cursor confirmation prompts
    return (
      this.Y_ENTER.test(content) ||
      this.KEEP_N.test(content) ||
      this.AUTO_SHIFT_TAB.test(content)
    )
  }

  hasQuestionPrompt(content: string): boolean {
    // Only match explicit question prompts with confirmation options
    return this.hasPermissionPrompt(content)
  }

  getPatterns(): StatusPattern[] {
    return [
      {
        name: 'y_enter',
        pattern: this.Y_ENTER,
        description: '(y) (enter) prompt'
      },
      {
        name: 'keep_n',
        pattern: this.KEEP_N,
        description: 'keep (n) option'
      },
      {
        name: 'auto_shift_tab',
        pattern: this.AUTO_SHIFT_TAB,
        description: 'auto (shift+tab) prompt'
      },
      {
        name: 'ctrl_c_stop',
        pattern: this.CTRL_C_STOP,
        description: 'ctrl+c to stop (busy)'
      },
      {
        name: 'streaming',
        pattern: this.STREAMING,
        description: 'Streaming indicator (⬢/⬡)'
      },
      {
        name: 'tool_cmd',
        pattern: this.TOOL_CMD,
        description: 'Tool command ($ ...)'
      },
      {
        name: 'idle_prompt',
        pattern: this.IDLE_PROMPT,
        description: 'Idle prompt (→ Add a follow-up)'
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
      if (line && this.CTRL_C_STOP.test(line)) {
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
        (this.Y_ENTER.test(line) || this.KEEP_N.test(line) || this.AUTO_SHIFT_TAB.test(line))
      ) {
        return i
      }
    }
    return -1
  }
}
