import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { BaseCliHost } from '@ist/cli-host-core'
import type { BuildCommandOptions, CliFeature, DisplayConfig } from '@ist/cli-host-core'

/**
 * OpenAI Codex CLI host (launch + display).
 *
 * Moved verbatim from `CodexAdapter` (@ist/adapters-codex 0.6.1). Detection (status
 * patterns) and response (approval keys, startup prompts) stay in @ist/adapters-codex
 * until @ist/detection-codex / @ist/response-codex.
 *
 * Supports:
 * - System prompts via `-c model_instructions_file="..."` (file-based)
 * - Model selection (--model)
 * - Session resume (via 'codex resume' subcommand)
 * - bypassPermissions → --ask-for-approval never (sandboxed; --full-auto was removed in codex 0.162)
 * - Scroll mode (tui.alternate_screen=never) + --no-daemon by default; caller extraArgs win
 *
 * Note: Codex CLI v0.117+ changed session resumption from `--conversation` to `codex resume`
 *
 * @see https://github.com/openai/codex-cli
 */
export class CodexCliHost extends BaseCliHost {
  readonly type = 'codex'
  readonly displayName = 'OpenAI Codex'
  readonly command = 'codex'

  protected readonly displayConfig: DisplayConfig = {
    icon: '◇',
    statusBarColor: 'cyan',
    statusBarLabel: 'Codex'
  }

  protected readonly supportedFeatures: CliFeature[] = [
    'system-prompt',   // Via -c model_instructions_file="..."
    'model-selection'  // Via --model
    // Note: session-id NOT supported via args - Codex uses 'codex resume' subcommand
  ]

  getSessionIdArg(): string | undefined {
    // Codex uses 'codex resume <sessionId>' not '--session-id'
    return undefined
  }

  /**
   * Generate a UUID session ID for Codex
   */
  async generateSessionId(): Promise<string> {
    return crypto.randomUUID()
  }

  /**
   * Cache directory for codex prompt files. Overridable via IST_CODEX_PROMPT_DIR (default
   * unchanged — used by tests to redirect real writes to a temp dir).
   */
  private static promptCacheDir(): string {
    return process.env.IST_CODEX_PROMPT_DIR || path.join(os.homedir(), '.ist', 'cache', 'codex-prompts')
  }

  /**
   * Turn a (possibly untrusted) sessionName into a SAFE single-segment filename.
   *
   * Hardening (path traversal): sessionName flows into the prompt file path. Without this,
   * `sessionName='../../foo'` would escape the cache dir. We strip directory components
   * (path.basename), whitelist filename-safe chars, and reject dot-only names — so a normal
   * slug name (alnum/._-) is unchanged while separators/traversal are neutralized.
   */
  private static safePromptFileName(sessionName?: string): string {
    const raw = sessionName && sessionName.length > 0 ? sessionName : crypto.randomUUID()
    let base = path.basename(raw).replace(/[^A-Za-z0-9._-]/g, '_')
    if (base === '' || /^\.+$/.test(base)) base = crypto.randomUUID() // '', '.', '..' → safe
    return base + '.md'
  }

  /**
   * Resolve + write the model_instructions_file for the system prompt, guarding against path
   * traversal (defense in depth: the resolved path must stay inside the cache dir). Shared by
   * buildCommand() and buildArgs() so both are hardened identically. Returns the file path.
   */
  private writePromptFile(options: BuildCommandOptions): string {
    let prompt = this.replacePlaceholders(options.profile!.systemPrompt!, options)
    if (prompt.includes('{{workspace}}')) {
      prompt = prompt.replace(/\{\{workspace\}\}/g, process.cwd())
    }

    const cacheDir = CodexCliHost.promptCacheDir()
    const fileName = CodexCliHost.safePromptFileName(options.sessionName)
    const promptFilePath = path.join(cacheDir, fileName)

    // Defense in depth: never write outside the cache dir even if sanitize is bypassed.
    const resolvedDir = path.resolve(cacheDir)
    const resolvedFile = path.resolve(promptFilePath)
    if (resolvedFile !== path.join(resolvedDir, fileName) || !resolvedFile.startsWith(resolvedDir + path.sep)) {
      throw new Error(`Refusing to write codex prompt file outside cache dir: ${resolvedFile}`)
    }

    try {
      fs.mkdirSync(cacheDir, { recursive: true })
      fs.writeFileSync(promptFilePath, prompt, 'utf-8')
    } catch (err) {
      throw new Error(`Failed to write codex prompt file to ${promptFilePath}`, { cause: err })
    }
    return promptFilePath
  }

  /**
   * Build the codex argv. Shared by buildCommand() (shell form) and buildArgs() (direct spawn).
   *
   * Defaults (codex-cli 0.162, measured 2026-11-04):
   * - `--no-daemon` — never attach to the shared app-server daemon. The daemon self-updates
   *   (e.g. to 0.166) and a CLI/daemon feature mismatch opens the blocking
   *   "Background server has incompatible feature settings" dialog at startup.
   * - `-c tui.alternate_screen=never` — inline (scrolling) TUI so tmux/ConPTY logs keep the
   *   full transcript (alt screen keeps only the last screen). Chosen over `--no-alt-screen`
   *   because an unknown `-c` key is ignored by older CLIs, while an unknown flag is a fatal
   *   parse error. Unquoted on purpose: `never` is not valid TOML → codex takes the raw string,
   *   so the shell form needs no quoting (no .cmd metacharacters either).
   * - Permission mode (Q5):
   *   - bypassPermissions → `--ask-for-approval never --sandbox workspace-write` (no approval
   *     prompts, still sandboxed). `--full-auto` was REMOVED in 0.162 ("unexpected argument" →
   *     codex exits immediately), so it must never be emitted.
   *   - otherwise (incl. undefined/default) → APPROVAL-REQUIRED mode so smon can auto-approve:
   *     `--ask-for-approval on-request --sandbox workspace-write`.
   *     NOTE (0.151+): --ask-for-approval only accepts on-request|never.
   *   Both: `--add-dir ~/.ist` (workspace-write makes ~/.ist read-only; isesh writes state
   *   there) + `-c sandbox_workspace_write.network_access=true` (unix-socket connect() for tmux).
   *
   * Caller precedence: codex rejects repeated flags ("cannot be used multiple times") and
   * conflicting ones (e.g. `--dangerously-bypass-approvals-and-sandbox` vs `-a`), so any default
   * the caller's `extraArgs` overrides or conflicts with is DROPPED; extraArgs go last, verbatim.
   */
  private buildArgv(options: BuildCommandOptions, shellQuote: boolean): string[] {
    const caller = CodexCliHost.scanCallerArgs(options.extraArgs ?? [])
    const argv: string[] = [this.command, ...this.defaultArgs]

    // System prompt via file-based model_instructions_file (path-traversal hardened). Shell form
    // quotes the path (the shell strips the quotes); direct spawn passes the same value unquoted.
    if (options.profile?.systemPrompt && !caller.configKeys.has('model_instructions_file')) {
      const promptFilePath = this.writePromptFile(options)
      argv.push('-c', shellQuote ? `model_instructions_file="${promptFilePath}"` : `model_instructions_file=${promptFilePath}`)
    }

    if (!caller.flags.has('--no-daemon') && !caller.flags.has('--remote')) {
      argv.push('--no-daemon')
    }
    if (!caller.flags.has('--no-alt-screen') && !caller.configKeys.has('tui.alternate_screen')) {
      argv.push('-c', 'tui.alternate_screen=never')
    }

    const approval = options.profile?.permissionMode === 'bypassPermissions' ? 'never' : 'on-request'
    const callerOwnsApproval = caller.flags.has('--ask-for-approval') || caller.flags.has('--approve-for-me') ||
      caller.flags.has('--dangerously-bypass-approvals-and-sandbox')
    const callerOwnsSandbox = caller.flags.has('--sandbox') || caller.flags.has('--approve-for-me') ||
      caller.flags.has('--dangerously-bypass-approvals-and-sandbox')
    if (!callerOwnsApproval) argv.push('--ask-for-approval', approval)
    if (!callerOwnsSandbox) argv.push('--sandbox', 'workspace-write')
    argv.push('--add-dir', path.join(os.homedir(), '.ist'))
    if (!caller.configKeys.has('sandbox_workspace_write.network_access')) {
      argv.push('-c', 'sandbox_workspace_write.network_access=true')
    }

    if (options.extraArgs) argv.push(...options.extraArgs)
    return argv
  }

  /**
   * Scan caller extraArgs for flags/config keys that override codex defaults. Recognizes
   * `--flag`, `--flag=v`, short aliases (`-a`, `-s`, `-c`, attached `-cKEY=V`), and the key of
   * every `-c/--config KEY=VALUE`. Long flags are normalized to their canonical name.
   */
  private static scanCallerArgs(extra: readonly string[]): { flags: Set<string>; configKeys: Set<string> } {
    const SHORT: Record<string, string> = { '-a': '--ask-for-approval', '-s': '--sandbox', '-c': '--config' }
    const flags = new Set<string>()
    const configKeys = new Set<string>()
    for (let i = 0; i < extra.length; i++) {
      const tok = extra[i]
      if (tok === '--') break
      let flag: string | undefined
      let attached: string | undefined
      if (tok.startsWith('--')) {
        const eq = tok.indexOf('=')
        flag = eq >= 0 ? tok.slice(0, eq) : tok
        attached = eq >= 0 ? tok.slice(eq + 1) : undefined
      } else if (tok.length >= 2 && SHORT[tok.slice(0, 2)]) {
        flag = SHORT[tok.slice(0, 2)]
        attached = tok.length > 2 ? tok.slice(2) : undefined
      }
      if (!flag) continue
      flags.add(flag)
      if (flag === '--config') {
        const kv = attached ?? extra[++i] ?? ''
        const key = kv.split('=')[0].trim()
        if (key) configKeys.add(key)
      }
    }
    return { flags, configKeys }
  }

  buildCommand(options: BuildCommandOptions): string {
    return this.buildArgv(options, true).join(' ')
  }

  /**
   * Clean argv for direct spawn (Windows ConPTY). Same as buildCommand() but the
   * model_instructions_file value is UNQUOTED — in the shell form the `"..."` is stripped by
   * the shell, so the CLI actually receives `model_instructions_file=<path>`. Direct spawn
   * passes that same semantic value verbatim (as a single argv element).
   */
  buildArgs(options: BuildCommandOptions): string[] {
    return this.buildArgv(options, false)
  }
}
