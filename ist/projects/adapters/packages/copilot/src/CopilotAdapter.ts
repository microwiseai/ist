import { CopilotCliHost } from '@ist/cli-host-copilot'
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
import { CopilotPatterns } from '@ist/patterns-copilot'

/**
 * Extended GitHub Copilot status-pattern provider.
 *
 * COMPOSES (does not modify) the external `@ist/patterns-copilot` CopilotPatterns:
 * every base IStatusPatternProvider method is delegated verbatim, and the
 * additive surface (extractPermissionRequest / canFire) required by smon's
 * structured-permission contract is layered on top. This keeps pattern ownership
 * in patterns-copilot while giving the adapter the adapters-core
 * IExtendedPatternProvider surface.
 *
 * Copilot specifics (@github/copilot v1.0.76, MEASURED from the CLI bundle
 * ~/.cache/copilot/pkg/linux-x64/1.0.76/app.js and live runs — see
 * projects/adapters/architecture/07-copilot-integration-plan.md §1.6):
 * - A single approval box with three options:
 *     allow_once  → "Allow once"     (approve this once)
 *     allow_always→ "Always allow"   (approve for the session)
 *     reject_once → "Deny"           (reject; Esc cancels)
 *   Navigated with ↑↓ + Enter; Esc cancels. A binary "Y / N" footer variant
 *   also exists for simple confirmations.
 * - Permission request title, e.g. "Execute shell command" (kind: execute),
 *   with the shell command shown in the box.
 */
class CopilotExtendedPatterns implements IExtendedPatternProvider {
  readonly cliType = 'copilot'

  private readonly base = new CopilotPatterns()

  // LIVE-MEASURED v1.0.76 (AUTHORITATIVE): the real shell-approval box header.
  private readonly RUN_CONFIRM = /Do you want to run this command\?/i
  // LIVE-MEASURED v1.0.105 file-operation box header (win-copilot-poc §5):
  //   "Do you want to create <full path>?" (path may wrap over several lines).
  private readonly FILE_CONFIRM =
    /Do you want to (create|edit|modify|update|overwrite|delete|remove|rename|move|write)\b/i
  // First numbered option painted ("❯ 1. Yes") — file box gate.
  private readonly FIRST_OPTION = /\b1\.\s*Yes\b/
  // BUNDLE-STRING fallback (not seen in the live box).
  private readonly ALLOW_ONCE = /\bAllow once\b/i
  // Permission request title kinds (BUNDLE strings; the live box shows a natural
  // -language intention title instead, so 'execute' is derived from RUN_CONFIRM).
  private readonly TITLE_EXECUTE = /\bExecute shell command\b/i
  private readonly TITLE_WRITE = /\b(Edit|Create|Write)\s+file\b/i
  private readonly TITLE_READ = /\bRead\s+file\b/i
  private readonly TITLE_URL = /\b(Fetch|Access)\s+URL\b/i

  // Box-drawing + cursor/arrow glyphs stripped when reading a target line.
  // NOTE: deliberately EXCLUDES shell-meaningful chars ('>', '<', '*', '|',
  // '&', etc.) so commands like `echo hi > f` or `rm *.tmp` survive intact.
  private readonly BOX_GLYPHS = /[│┃╭╮╰╯─━┈┄┉┅▔▁▄▀╻╹▸❯]/g

  // Option / footer labels to skip in the fallback target scan.
  private readonly OPTION_LINE =
    /^\s*[>▸•*\-│]?\s*(Do you want to run|\d+\.\s|Allow once|Always allow|Deny|No,\s*and tell Copilot|Yes,\s*and|Enter to select|↑\/↓|esc to|Esc to)/i

  // ── Delegated IStatusPatternProvider surface ──
  isThinking(content: string): boolean { return this.base.isThinking(content) }
  isToolRunning(content: string): boolean { return this.base.isToolRunning(content) }
  isHookRunning(content: string): boolean { return this.base.isHookRunning(content) }
  isStopped(content: string): boolean { return this.base.isStopped(content) }
  hasPermissionPrompt(content: string): boolean { return this.base.hasPermissionPrompt(content) }
  hasQuestionPrompt(content: string): boolean { return this.base.hasQuestionPrompt(content) }
  getPatterns(): StatusPattern[] { return this.base.getPatterns() }

  // ── Delegated optional extended helpers ──
  detectDetail(content: string): StatusDetail {
    // CopilotPatterns.detectDetail returns 'thinking' | 'tool_running' | null,
    // a subset of adapters-core StatusDetail — assignable verbatim.
    return this.base.detectDetail(content)
  }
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
   * Extract a structured, ANSI-free permission request (@github/copilot v1.0.76,
   * LIVE-MEASURED).
   *
   * The real approval box is:
   *     <intention title>
   *     │ <command> │            ← nested box, the actual shell command
   *     Do you want to run this command?
   *     ❯ 1. Yes / 2. Yes, and don't ask… / 3. No, and tell Copilot… (Esc to stop)
   *     ↑/↓ to navigate · enter to select · esc to cancel
   *
   * kind='execute' for the "run this command" box; target is the COMMAND from the
   * nested box (never the nav bar or the intention title). Only the normalized
   * target is exposed. Returns null when no approval box is present.
   */
  extractPermissionRequest(content: string): PermissionRequest | null {
    if (!this.base.hasPermissionPrompt(content)) return null

    const kind = this.detectKind(content)
    const target = this.extractTarget(content)
    return { kind, target }
  }

  /**
   * Fire-safety gate: fire only when the approval box is fully rendered. Live
   * signal is the "Do you want to run this command?" header (BUNDLE "Allow once"
   * kept as a fallback for other renderings).
   */
  canFire(content: string): boolean {
    if (this.RUN_CONFIRM.test(content) || this.ALLOW_ONCE.test(content)) return true
    // File-operation box: header + first option must both be painted.
    return this.FILE_CONFIRM.test(content) && this.FIRST_OPTION.test(content)
  }

  /** Classify the approval-box kind. Live "run this command" box → execute. */
  private detectKind(content: string): string {
    if (this.RUN_CONFIRM.test(content)) return 'execute'
    if (this.FILE_CONFIRM.test(content)) return 'write'
    if (this.TITLE_EXECUTE.test(content)) return 'execute'
    if (this.TITLE_WRITE.test(content)) return 'write'
    if (this.TITLE_READ.test(content)) return 'read'
    if (this.TITLE_URL.test(content)) return 'url'
    return 'unknown'
  }

  /** Strip box-drawing / bullet / prompt glyphs and collapse whitespace. */
  private stripBox(line: string): string {
    return line.replace(this.BOX_GLYPHS, ' ').replace(/\s+/g, ' ').trim()
  }

  /**
   * Extract the command shown in the live approval box. Anchoring on the
   * "Do you want to run this command?" header, walk UPWARD to the nearest
   * non-empty line inside the nested box — that is the command. This skips box
   * borders/separators/blanks, and never reaches the top nav bar or the
   * intention title (both sit above the command). Falls back to a title/option
   * -filtered scan when the live header is absent.
   */
  private extractTarget(content: string): string {
    const lines = content.split('\n')
    const anchor = lines.findIndex(l => this.RUN_CONFIRM.test(l))
    if (anchor > 0) {
      for (let i = anchor - 1; i >= 0; i--) {
        const s = this.stripBox(lines[i])
        if (s) return s // nearest non-empty content above header = the command
      }
    }
    const file = this.extractFileTarget(lines)
    if (file !== undefined) return file
    return this.extractTargetFallback(content)
  }

  /**
   * File-operation box: target = the path in "Do you want to <verb> <path>?".
   * The box wraps a long path at the box width mid-word, so continuation lines are
   * joined WITHOUT a separator until the line ending in "?". Undefined when absent.
   */
  private extractFileTarget(lines: string[]): string | undefined {
    const anchor = lines.findIndex(l => this.FILE_CONFIRM.test(l))
    if (anchor === -1) return undefined
    const first = this.stripBox(lines[anchor])
    const m = first.match(/Do you want to \w+\s*(.*)$/i)
    let text = m ? m[1] : ''
    for (let i = anchor + 1; !text.endsWith('?') && i < lines.length && i <= anchor + 20; i++) {
      const s = this.stripBox(lines[i])
      if (!s || this.OPTION_LINE.test(s)) break
      text += s
    }
    return text.replace(/\?$/, '').trim()
  }

  /** Fallback (no live header): first content line that is not a title/option. */
  private extractTargetFallback(content: string): string {
    const isTitle = (l: string): boolean =>
      this.TITLE_EXECUTE.test(l) ||
      this.TITLE_WRITE.test(l) ||
      this.TITLE_READ.test(l) ||
      this.TITLE_URL.test(l)

    for (const raw of content.split('\n')) {
      const line = this.stripBox(raw)
      if (!line) continue
      if (isTitle(line)) continue
      if (this.OPTION_LINE.test(raw) || this.OPTION_LINE.test(line)) continue
      return line
    }
    return ''
  }
}

/**
 * GitHub Copilot CLI adapter (`@github/copilot`, verified v1.0.76).
 *
 * COMPATIBILITY WRAPPER (design 10 §5.2): launch + display (type, displayName,
 * command, displayConfig, supportedFeatures, getSessionIdArg, buildCommand, …)
 * are inherited from `@ist/cli-host-copilot` `CopilotCliHost`. This class only
 * adds the legacy detection/response members (status pattern provider,
 * approval keys, startup prompt handlers) until they move to
 * detection-/response-copilot.
 */
export class CopilotAdapter extends CopilotCliHost implements IAICliAdapter {
  /** @deprecated detection domain — moves to @ist/detection-copilot. */
  protected readonly statusPatternProvider: IExtendedPatternProvider =
    new CopilotExtendedPatterns()

  /** @deprecated detection domain — moves to @ist/detection-copilot. */
  getStatusPatternProvider(): IStatusPatternProvider {
    return this.statusPatternProvider
  }

  /**
   * Startup prompt handlers (@github/copilot v1.0.105, LIVE-MEASURED, win-copilot-poc §3/§5).
   *
   * "Confirm folder trust" blocks EVERY session start in a folder not remembered
   * (its "1. Yes" is session-scoped, so it returns next session):
   *     Confirm folder trust … Do you trust the files in this folder?
   *     ❯ 1. Yes
   *       2. Yes, and remember this folder for future sessions
   *       3. No (Esc)
   * Response = '' → Enter only on the default row "1. Yes". "remember" (row 2) is never
   * used — it changes the user's persistent config. The pattern requires the
   * "1. Yes" row to be painted: an Enter sent before the box is drawn is dropped.
   * @deprecated response domain — moves to @ist/response-copilot.
   */
  getStartupPromptHandlers(): StartupPromptHandler[] {
    return [
      {
        pattern: /Confirm folder trust[\s\S]*Do you trust the files in this folder\?[\s\S]*\b1\.\s*Yes\b/i,
        response: '',
        description: 'Confirm folder trust (Enter = "1. Yes", this session only)',
        delayAfter: 500
      }
    ]
  }

  /**
   * Approval-key map for the Copilot approval box (@github/copilot v1.0.76,
   * LIVE-MEASURED).
   *
   * The real box is a numbered select navigated with ↑/↓ + enter (esc cancels),
   * with the cursor "❯" pre-highlighting row 1 "Yes":
   *     ❯ 1. Yes
   *       2. Yes, and don't ask again for `<tool>` in this repo
   *       3. No, and tell Copilot what to do differently (Esc to stop)
   *     ↑/↓ to navigate · enter to select · esc to cancel
   * → yes = Enter (row 1 default), no = Escape (= aborts the whole turn, not
   *   "deny and continue"). These were confirmed against the live footer.
   *
   * NO yesRemember (0.1.4): Down+Enter is unsafe — on Windows PowerShell boxes
   * (`canOfferSessionApproval=false`) there are only 2 rows, so Down lands on "No…"
   * where Enter does nothing and the session hangs until Esc; on Linux row 2 is
   * persisted to ~/.copilot/permissions-config.json (not session-scoped).
   * (win-copilot-poc §5, 1.0.105)
   *
   * The numbered hotkeys (1/2/3) were displayed but pressing them directly was
   * NOT verified, so we keep the confirmed arrow/enter navigation rather than
   * guess a digit mapping. A binary "Y / N" footer variant maps to literal y/n.
   */
  getApprovalKeys(content?: string): ApprovalKeyMap {
    // Binary Y/N confirmation variant (not the numbered select box).
    if (
      content &&
      /\bY\s*\/\s*N\b/i.test(content) &&
      !/Do you want to run this command\?/i.test(content) &&
      !/\bAllow once\b/i.test(content)
    ) {
      return {
        yes: { keys: 'y', sendEnter: false },
        no: { keys: 'n', sendEnter: false }
      }
    }

    // Numbered select list (2 or 3 rows) — never yesRemember (see above).
    return {
      yes: { keys: 'Enter', sendEnter: false },        // "1. Yes" (default row)
      no: { keys: 'Escape', sendEnter: false }         // cancel (Esc measured; aborts the turn)
    }
  }
}
