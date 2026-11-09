import { ClaudeCliHost } from '@ist/cli-host-claude'
import type {
  IAICliAdapter,
  IStatusPatternProvider,
  StartupPromptHandler
} from '@ist/adapters-core'
import { ClaudePatterns } from '@ist/patterns-claude'

/**
 * Claude Code CLI adapter — compatibility wrapper (design 10 §5.2).
 *
 * Launch + display (type, command, display config, features, session id,
 * buildCommand/buildArgs) come from {@link ClaudeCliHost} in
 * `@ist/cli-host-claude`. This class only adds the legacy detection member
 * (status patterns), which moves to `@ist/detection-claude` in P3.
 *
 * Supports:
 * - Session ID for conversation continuity (--session-id)
 * - System prompts (--system-prompt)
 * - Model selection (--model)
 * - Hooks
 * - Permission modes
 */
export class ClaudeAdapter extends ClaudeCliHost implements IAICliAdapter {
  /** @deprecated detection domain — moves to @ist/detection-claude. */
  protected readonly statusPatternProvider: IStatusPatternProvider = new ClaudePatterns()

  /** @deprecated detection domain — moves to @ist/detection-claude. */
  getStatusPatternProvider(): IStatusPatternProvider {
    return this.statusPatternProvider
  }

  /**
   * Default kept from BaseAdapter: no startup prompts to handle.
   * @deprecated response domain — moves to @ist/response-claude.
   */
  getStartupPromptHandlers(): StartupPromptHandler[] {
    return []
  }
}
