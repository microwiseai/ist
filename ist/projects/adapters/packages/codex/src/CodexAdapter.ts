import { CodexCliHost } from '@ist/cli-host-codex'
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

/**
 * OpenAI Codex status pattern provider
 *
 * Detect CURRENT state indicators only.
 *
 * State detection:
 * - waiting_input: confirmation prompts ([y/n], "press enter to confirm", etc.)
 * - busy: "esc to interrupt" or "esc.*interrupt"
 * - idle: no active indicators (default)
 */
class CodexPatterns implements IExtendedPatternProvider {
  readonly cliType = 'codex'

  // ============ Waiting Input Patterns (highest priority) ============
  private readonly CONFIRM_PROMPT = /press enter to confirm or esc to cancel/i
  private readonly CONFIRM_WITH = /confirm with .+ enter/i
  private readonly ALLOW_COMMAND = /allow command\?/i
  private readonly YN_PROMPT = /\[y\/n\]/i
  private readonly YES_OPTION = /yes \(y\)/i
  private readonly MULTILINE_CONFIRM = /(do you want|would you like)[\s\S]*?\n+[\s\S]*?\byes\b/i

  // ============ Structured Permission UI (codex-cli 0.151.0, LIVE-verified) ============
  // The command/patch approval UI is UNCHANGED from 0.144.6. Live-captured on real
  // authed codex 0.151.0 (docker ist-beta-handson): the EXEC prompt renders
  // byte-identically — same header, same "1. Yes, proceed (y) / 2. …(p) / 3. No,
  // …(esc)" options, same "Press enter to confirm or esc to cancel" footer (a new
  // situational "Reason:" line may precede "$ <cmd>" but does not affect any regex).
  // APPLY_PATCH header + "…these files" option are present verbatim in the 0.151.0
  // native binary; its live render was blocked only by the container's bwrap
  // namespace restriction (an env limitation, not a codex change). All regexes below
  // therefore remain valid. (The Phase-A "changed labels" from binary strings were a
  // false alarm — those belong to the separate network/MCP/permission-grant prompts.)
  // EXEC prompt header:  "Would you like to run the following command?"
  private readonly EXEC_UI = /Would you like to run the following command\?/i
  // The command itself is rendered on a "$ <cmd>" prompt line.
  private readonly EXEC_CMD_LINE = /^\s*\$ (.+?)\s*$/m
  // APPLY_PATCH prompt header:  "Would you like to make the following edits?"
  private readonly APPLY_PATCH_UI = /Would you like to make the following edits\?/i
  // Diff file header:  "• Added <file> (+N -M)"  (also Updated / Deleted)
  private readonly PATCH_FILE_HEADER =
    /^[•·]\s*(?:Added|Updated|Deleted)\s+(\S+)\s+\(\+\d+ -\d+\)/gm
  // Confirm footer present once the prompt is fully rendered (fire-safety gate).
  private readonly CONFIRM_FOOTER = /Press enter to confirm/i

  // ============ Busy Patterns ============
  private readonly INTERRUPT_INDICATOR = /esc.*interrupt/i

  // ============ Activity Indicators ============
  private readonly TOOL_TREE = /^\s*└\s+\w+/m
  private readonly THINKING = /^•\s+I'll\s+/m

  // Stopped/Error
  private readonly STOPPED_INDICATOR = /Interrupted|Error:|failed/i

  isThinking(content: string): boolean {
    if (this.hasPermissionPrompt(content)) {
      return false
    }
    return this.INTERRUPT_INDICATOR.test(content)
  }

  isToolRunning(content: string): boolean {
    return this.INTERRUPT_INDICATOR.test(content) && this.TOOL_TREE.test(content)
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
      this.CONFIRM_PROMPT.test(content) ||
      this.CONFIRM_WITH.test(content) ||
      this.ALLOW_COMMAND.test(content) ||
      this.YN_PROMPT.test(content) ||
      this.YES_OPTION.test(content) ||
      this.MULTILINE_CONFIRM.test(content)
    )
  }

  hasQuestionPrompt(content: string): boolean {
    return this.MULTILINE_CONFIRM.test(content)
  }

  detectDetail(_content: string): StatusDetail {
    return 'thinking'
  }

  /**
   * Extract a structured, ANSI-free permission request (codex-cli 0.151.0, LIVE-verified for
   * EXEC; APPLY_PATCH header verified, diff format unchanged — live apply_patch blocked only by
   * the container bwrap-namespace restriction, not a codex change).
   *
   * - EXEC: header "Would you like to run the following command?" → target is
   *   the command from the "$ <cmd>" line, e.g. { kind:'exec', target:'ls -la' }.
   * - APPLY_PATCH: header "Would you like to make the following edits?" → target
   *   is the affected file path(s) from the "• Added <file> (+N -M)" diff
   *   header(s); multiple files are comma-joined. e.g. { kind:'apply_patch', target:'src/a.ts' }.
   * - Neither header present → null.
   *
   * Only the normalized target is exposed — never raw ANSI/diff text.
   */
  extractPermissionRequest(content: string): PermissionRequest | null {
    if (this.EXEC_UI.test(content)) {
      const m = content.match(this.EXEC_CMD_LINE)
      const target = m ? m[1].trim() : ''
      return { kind: 'exec', target }
    }

    if (this.APPLY_PATCH_UI.test(content)) {
      const files: string[] = []
      // Fresh RegExp: PATCH_FILE_HEADER is /g (stateful lastIndex).
      const re = new RegExp(this.PATCH_FILE_HEADER.source, 'gm')
      let match: RegExpExecArray | null
      while ((match = re.exec(content)) !== null) {
        files.push(match[1])
      }
      return { kind: 'apply_patch', target: files.join(',') }
    }

    return null
  }

  /**
   * Fire-safety gate: only fire when a recognized permission UI (exec OR
   * apply_patch) is present AND its "Press enter to confirm" footer has
   * rendered — i.e. the prompt is complete and confirmable.
   */
  canFire(content: string): boolean {
    const hasPermUi = this.EXEC_UI.test(content) || this.APPLY_PATCH_UI.test(content)
    return hasPermUi && this.CONFIRM_FOOTER.test(content)
  }

  getPatterns(): StatusPattern[] {
    return [
      { name: 'confirm_prompt', pattern: this.CONFIRM_PROMPT, description: 'Press enter to confirm prompt' },
      { name: 'confirm_with', pattern: this.CONFIRM_WITH, description: 'Confirm with X Enter prompt' },
      { name: 'allow_command', pattern: this.ALLOW_COMMAND, description: 'Allow command? prompt' },
      { name: 'yn_prompt', pattern: this.YN_PROMPT, description: '[y/n] prompt' },
      { name: 'yes_option', pattern: this.YES_OPTION, description: 'yes (y) option' },
      { name: 'interrupt', pattern: this.INTERRUPT_INDICATOR, description: 'Esc to interrupt (busy)' },
      { name: 'tool_tree', pattern: this.TOOL_TREE, description: 'Tool tree indicator' },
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
      if (line && this.INTERRUPT_INDICATOR.test(line)) {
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
        (this.CONFIRM_PROMPT.test(line) ||
          this.YN_PROMPT.test(line) ||
          this.YES_OPTION.test(line) ||
          this.ALLOW_COMMAND.test(line))
      ) {
        return i
      }
    }
    return -1
  }
}

/**
 * OpenAI Codex CLI adapter — compatibility wrapper (design 10 §5.2).
 *
 * Launch + display (type, command, display config, features, prompt-file writer,
 * buildCommand/buildArgs) come from {@link CodexCliHost} in `@ist/cli-host-codex`.
 * This class only adds the legacy members: detection (CodexPatterns, moves to
 * `@ist/detection-codex`) and response (startup prompts, approval keys, move to
 * `@ist/response-codex`).
 *
 * Supports:
 * - System prompts via `-c model_instructions_file="..."` (file-based)
 * - Model selection (--model)
 * - Session resume (via 'codex resume' subcommand)
 * - bypassPermissions → --ask-for-approval never (--full-auto removed in codex 0.162; see CodexCliHost)
 *
 * Note: Codex CLI v0.117+ changed session resumption from `--conversation` to `codex resume`
 *
 * @see https://github.com/openai/codex-cli
 */
export class CodexAdapter extends CodexCliHost implements IAICliAdapter {
  /** @deprecated detection domain — moves to @ist/detection-codex. */
  protected readonly statusPatternProvider: IStatusPatternProvider = new CodexPatterns()

  /** @deprecated detection domain — moves to @ist/detection-codex. */
  getStatusPatternProvider(): IStatusPatternProvider {
    return this.statusPatternProvider
  }

  /**
   * Codex CLI startup prompt handlers
   *
   * Codex has interactive prompts during startup:
   * 0. Daemon prompt - "Background server has incompatible feature settings" (codex-cli 0.162+):
   *    the shared app-server daemon self-updates (e.g. 0.166) and its feature defaults differ
   *    from the CLI's. Shown BEFORE the update prompt; cursor defaults to "3. Cancel", so Enter
   *    would abort. Always '1' (Run without daemon this time) — '2' (Restart with these
   *    settings) rewrites the shared daemon settings for every other client. CodexCliHost
   *    passes --no-daemon by default, so this only fires when a caller overrides that.
   * 1. Update prompt - when a new version is available (default "1. Update now" → never Enter)
   * 2. Trust prompt - when entering a new/untrusted directory (pre-0.166 and 0.166+ wording)
   * Response forms (measured on codex 0.162 + 0.166, 2026-11-04):
   * - daemon: digit confirms immediately → `{ text: '1' }` (no Enter; see handler).
   * - update: digit '2' confirms immediately; kept as legacy string '2' (digit + Enter) because
   *   the trailing Enter lands on the trust prompt (= trust, the desired answer) or an empty
   *   composer (no-op), and string-only consumers (@ist/cli-startup < 0.3) stay safe.
   * - trust: digit only MOVES the cursor (no confirm) → needs Enter → legacy string '1'.
   */
  getStartupPromptHandlers(): StartupPromptHandler[] {
    return [
      {
        pattern: /Background server has incompatible feature settings[\s\S]*1\.\s*Run without daemon/,
        // Run without daemon this time (never '2': changes shared daemon settings). TEXT ONLY, no
        // Enter: measured on 0.162, the digit alone confirms and the UPDATE prompt comes next with
        // "1. Update now" preselected — a trailing Enter would run `npm install -g @openai/codex`.
        response: { text: '1' },
        description: 'Run Codex without the incompatible background server',
        delayAfter: 1000
      },
      {
        pattern: /Update available[\s\S]*1\.\s*Update now/,
        response: '2',  // Skip update
        description: 'Skip Codex update prompt',
        delayAfter: 1000
      },
      {
        pattern: /Do you trust the contents[\s\S]*1\.\s*Yes/,
        response: '1',  // Yes, trust
        description: 'Trust directory prompt',
        delayAfter: 500
      },
      {
        // codex-cli 0.166 wording: "Trust this folder? …  › 1. Trust and continue / 2. Quit"
        pattern: /Trust this folder\?[\s\S]*1\.\s*Trust and continue/,
        response: '1',  // Trust and continue
        description: 'Trust folder prompt (codex 0.166+)',
        delayAfter: 500
      }
    ]
  }

  /**
   * Approval-key map for Codex permission prompts (codex-cli 0.151.0, LIVE-verified).
   * The 0.151.0 EXEC prompt still shows "1. Yes, proceed (y) / 2. …(p) / 3. No, …(esc)" — the
   * inline hotkeys are intact. 'y' was confirmed to approve on live authed codex 0.151.0; the
   * apply_patch 'a' key shares the same unchanged option component. Keymap unchanged from 0.144.6.
   *
   * Base: yes='y' (option 1 "Yes, proceed"), no='Escape' (option 3 / cancel).
   * yesRemember (option 2) depends on the prompt variant:
   *   - apply_patch UI ("...these files") → 'a'
   *   - exec UI / default ("...commands that start with ...") → 'p'
   *
   * All sequences send the key WITHOUT a trailing Enter (sendEnter=false): the
   * option keys ('y'/'a'/'p') act immediately, and Escape cancels immediately.
   * (Enter alone also confirms option 1, but the first-class convention is 'y'.)
   */
  getApprovalKeys(content?: string): ApprovalKeyMap {
    const isApplyPatch =
      !!content &&
      (this.statusPatternProvider as CodexPatterns)
        .extractPermissionRequest(content)?.kind === 'apply_patch'

    return {
      yes: { keys: 'y', sendEnter: false },
      yesRemember: isApplyPatch
        ? { keys: 'a', sendEnter: false }
        : { keys: 'p', sendEnter: false },
      no: { keys: 'Escape', sendEnter: false }
    }
  }
}
