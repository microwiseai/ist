import { execSync } from 'child_process'
import {
  ApprovalKeyMap,
  BaseAdapter,
  BuildCommandOptions,
  CliFeature,
  DisplayConfig,
  IExtendedPatternProvider,
  PermissionRequest,
  StatusDetail,
  StatusPattern
} from '@ist/adapters-core'
import { CursorPatterns } from '@ist/patterns-cursor'

/**
 * Extended Cursor status-pattern provider.
 *
 * COMPOSES (does not modify) the external `@ist/patterns-cursor` CursorPatterns:
 * every base IStatusPatternProvider method is delegated verbatim, and the
 * de-Claude additive surface (extractPermissionRequest / canFire) is layered on
 * top. This keeps pattern ownership in patterns-cursor while giving the adapter
 * the structured-permission contract smon needs.
 *
 * Cursor specifics (cursor-agent v2026.05.24, measured):
 * - Only an EXEC approval UI exists ("Run this command?"). File edits are
 *   auto-applied — there is NO apply_patch approval prompt.
 */
class CursorExtendedPatterns implements IExtendedPatternProvider {
  readonly cliType = 'cursor'

  private readonly base = new CursorPatterns()

  // EXEC approval box header + the "Not in allowlist: <cmd>" command line.
  private readonly RUN_PROMPT = /Run this command\?/i
  private readonly NOT_ALLOWLIST = /Not in allowlist:\s*(.+)/i

  // ── Delegated IStatusPatternProvider surface ──
  isThinking(content: string): boolean { return this.base.isThinking(content) }
  isToolRunning(content: string): boolean { return this.base.isToolRunning(content) }
  isHookRunning(content: string): boolean { return this.base.isHookRunning(content) }
  isStopped(content: string): boolean { return this.base.isStopped(content) }
  hasPermissionPrompt(content: string): boolean { return this.base.hasPermissionPrompt(content) }
  hasQuestionPrompt(content: string): boolean { return this.base.hasQuestionPrompt(content) }
  getPatterns(): StatusPattern[] { return this.base.getPatterns() }

  // ── Delegated optional extended helpers (present on CursorPatterns) ──
  hasActiveIndicator(content: string): boolean {
    return this.base.hasActiveIndicator(content)
  }
  getLastActiveIndicatorLine(content: string): number {
    return this.base.getLastActiveIndicatorLine(content)
  }
  getLastPermissionLine(content: string): number {
    return this.base.getLastPermissionLine(content)
  }

  /**
   * Required by IExtendedPatternProvider. CursorPatterns has no detectDetail, so
   * delegate when available and otherwise return null (maps to the safe
   * 'thinking' default via toLegacyCompatProvider).
   */
  detectDetail(content: string): StatusDetail {
    const b = this.base as unknown as { detectDetail?(c: string): StatusDetail }
    return typeof b.detectDetail === 'function' ? b.detectDetail(content) : null
  }

  /**
   * Extract a structured, ANSI-free permission request (cursor-agent v2026.05.24).
   *
   * EXEC only: header "Run this command?" → target is the command from the
   * "Not in allowlist: <cmd>" line. e.g. { kind:'exec', target:'rm -rf build' }.
   * No apply_patch (edits auto-apply). No header → null. Only the normalized
   * target is exposed — never raw ANSI/box text.
   */
  extractPermissionRequest(content: string): PermissionRequest | null {
    if (!this.RUN_PROMPT.test(content)) return null
    const m = content.match(this.NOT_ALLOWLIST)
    const target = m ? m[1].trim() : ''
    return { kind: 'exec', target }
  }

  /**
   * Fire-safety gate: the Cursor exec approval box is a single rendered unit, so
   * the presence of its "Run this command?" header is sufficient to fire.
   */
  canFire(content: string): boolean {
    return this.RUN_PROMPT.test(content)
  }
}

/**
 * Cursor Agent CLI adapter
 *
 * Supports:
 * - Session resume (--resume [chatId]) - conversation continuity
 * - Model selection (-m, --model)
 * - Mode selection (--mode agent|plan|ask)
 * - Print mode (-p, --print) for non-interactive use
 *
 * Does NOT support:
 * - System prompts (use AGENTS.md, CLAUDE.md, .cursor/rules instead)
 *
 * Chat logs are stored in SQLite: ~/.cursor/chats/{project-hash}/{chat-uuid}/store.db
 */
export class CursorAdapter extends BaseAdapter {
  readonly type = 'cursor'
  readonly displayName = 'Cursor Agent'
  readonly command = 'cursor-agent'

  protected readonly displayConfig: DisplayConfig = {
    icon: '⬢',
    statusBarColor: 'green',
    statusBarLabel: 'Cursor Agent'
  }

  protected readonly supportedFeatures: CliFeature[] = [
    'session-id',      // Via --resume
    'model-selection'  // Via -m, --model
    // Note: 'system-prompt' NOT supported - use project rules files
  ]

  protected readonly statusPatternProvider: IExtendedPatternProvider =
    new CursorExtendedPatterns()

  getSessionIdArg(): string | undefined {
    return '--resume'
  }

  /**
   * Generate a chat ID by calling cursor-agent create-chat
   * Falls back to UUID if the command fails
   */
  async generateSessionId(): Promise<string> {
    try {
      const output = execSync('cursor-agent create-chat', {
        encoding: 'utf8',
        timeout: 10000
      })
      const chatId = output.trim()
      if (!chatId) {
        throw new Error('Empty chat ID returned')
      }
      return chatId
    } catch (error) {
      // Fall back to UUID if cursor-agent fails
      console.error('Failed to create cursor chat, falling back to UUID:', error)
      return crypto.randomUUID()
    }
  }

  buildCommand(options: BuildCommandOptions): string {
    const args: string[] = [this.command, ...this.defaultArgs]

    // Add session resume if provided
    if (options.sessionId) {
      args.push('--resume', options.sessionId)
    }

    // Note: Cursor doesn't support --system-prompt
    // Use AGENTS.md, CLAUDE.md, or .cursor/rules files instead

    // Add extra args
    if (options.extraArgs) {
      args.push(...options.extraArgs)
    }

    return args.join(' ')
  }

  /**
   * Approval-key map for the Cursor exec approval box (cursor-agent v2026.05.24).
   *
   * Generic-first: when `content` contains the box, the displayed hotkeys are
   * parsed dynamically — "Run (once) (y)" → yes, "…to allowlist? (tab)" →
   * yesRemember — falling back to the measured y / Tab when absent.
   *
   * `no` is Cursor-specific: pressing 'n' opens a reason box that must be
   * submitted with Enter, so it is encoded as { keys:'n', sendEnter:true }.
   */
  getApprovalKeys(content?: string): ApprovalKeyMap {
    const parsed = content ? CursorAdapter.parseApprovalHotkeys(content) : {}

    const yesKeys = parsed.yes ? CursorAdapter.normalizeHotkey(parsed.yes) : 'y'
    const yesRememberKeys = parsed.yesRemember
      ? CursorAdapter.normalizeHotkey(parsed.yesRemember)
      : 'Tab'

    return {
      yes: { keys: yesKeys, sendEnter: false },
      yesRemember: { keys: yesRememberKeys, sendEnter: false },
      // Cursor-specific: n → reason box → Enter (multi-step reject).
      no: { keys: 'n', sendEnter: true }
    }
  }

  /**
   * Parse the displayed hotkeys from a Cursor exec approval box. Each
   * slash-separated option ends with its hotkey in parentheses; classify by the
   * option text ("Run … once" → yes, "allowlist" → yesRemember).
   */
  private static parseApprovalHotkeys(
    content: string
  ): { yes?: string; yesRemember?: string } {
    const result: { yes?: string; yesRemember?: string } = {}
    for (const line of content.split('\n')) {
      for (const segment of line.split('/')) {
        const parens = [...segment.matchAll(/\(([^)]+)\)/g)]
        if (parens.length === 0) continue
        const hotkey = parens[parens.length - 1][1].trim()
        if (/\brun\b/i.test(segment) && /\bonce\b/i.test(segment)) {
          result.yes = hotkey
        } else if (/allowlist/i.test(segment)) {
          result.yesRemember = hotkey
        }
      }
    }
    return result
  }

  /** Normalize a displayed hotkey token to a sendable key literal. */
  private static normalizeHotkey(hotkey: string): string {
    const t = hotkey.toLowerCase()
    if (t === 'tab') return 'Tab'
    if (t === 'shift+tab') return 'Shift+Tab'
    if (t === 'enter' || t === 'return') return 'Enter'
    if (t === 'esc' || t === 'escape') return 'Escape'
    return hotkey
  }
}
