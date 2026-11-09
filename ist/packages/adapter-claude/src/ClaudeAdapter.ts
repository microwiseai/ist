import {
  IAICliAdapter,
  IStatusPatternProvider,
  IStatusDetector,
  BuildCommandOptions,
  CliFeature,
  DisplayConfig
} from '@ist/core'
import { ClaudeStatusPatterns } from './ClaudeStatusPatterns'
import { ClaudeStatusDetector } from './ClaudeStatusDetector'

/**
 * Claude Code CLI adapter
 *
 * Supports:
 * - Session ID for conversation continuity (--session-id)
 * - System prompts (--system-prompt)
 * - Model selection (--model)
 *
 * @example
 * ```typescript
 * import { AdapterRegistry } from '@ist/core'
 * import { ClaudeAdapter } from '@ist/adapter-claude'
 *
 * AdapterRegistry.register(new ClaudeAdapter())
 *
 * const adapter = AdapterRegistry.get('claude')
 * const command = adapter.buildCommand({
 *   sessionId: 'abc-123',
 *   profile: { name: 'default', systemPrompt: 'You are helpful.' }
 * })
 * // Returns: "claude --session-id abc-123 --system-prompt 'You are helpful.'"
 * ```
 */
export class ClaudeAdapter implements IAICliAdapter {
  readonly type = 'claude'
  readonly displayName = 'Claude Code'
  readonly command = 'claude'
  readonly defaultArgs: string[] = []

  private readonly statusPatterns = new ClaudeStatusPatterns()
  private readonly statusDetector = new ClaudeStatusDetector()

  private readonly displayConfig: DisplayConfig = {
    icon: '✽',
    statusBarColor: 'blue',
    statusBarLabel: 'Claude Code'
  }

  buildCommand(options: BuildCommandOptions): string {
    const args: string[] = [this.command, ...this.defaultArgs]

    // Add session ID if provided
    if (options.sessionId) {
      args.push('--session-id', options.sessionId)
    }

    // Add system prompt if provided (Claude-specific feature)
    if (options.profile?.systemPrompt) {
      let prompt = options.profile.systemPrompt

      // Replace placeholders
      if (options.sessionName) {
        prompt = prompt.replace(/\{\{SESSION_NAME\}\}/g, options.sessionName)
      }

      // Escape single quotes for shell
      const escapedPrompt = prompt.replace(/'/g, "'\\''")
      args.push('--system-prompt', `'${escapedPrompt}'`)
    }

    // Add permission mode if provided
    if (options.profile?.permissionMode) {
      args.push('--permission-mode', options.profile.permissionMode)
    }

    // Add pre-approved tool patterns from permissions.allow
    if (options.profile?.permissions?.allow && options.profile.permissions.allow.length > 0) {
      for (const pattern of options.profile.permissions.allow) {
        args.push('--allowed-tools', `'${pattern}'`)
      }
    }

    // Add disallowed tool patterns from permissions.deny
    if (options.profile?.permissions?.deny && options.profile.permissions.deny.length > 0) {
      for (const pattern of options.profile.permissions.deny) {
        args.push('--disallowed-tools', `'${pattern}'`)
      }
    }

    return args.join(' ')
  }

  getSessionIdArg(): string | undefined {
    return '--session-id'
  }

  supportsFeature(feature: CliFeature): boolean {
    const supportedFeatures: CliFeature[] = [
      'session-id',
      'system-prompt',
      'model-selection',
      'hooks'
    ]
    return supportedFeatures.includes(feature)
  }

  getDisplayConfig(): DisplayConfig {
    return { ...this.displayConfig }
  }

  getStatusPatternProvider(): IStatusPatternProvider {
    return this.statusPatterns
  }

  getStatusDetector(): IStatusDetector {
    return this.statusDetector
  }
}
