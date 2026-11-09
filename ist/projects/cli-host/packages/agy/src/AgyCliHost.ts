import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { BaseCliHost } from '@ist/cli-host-core'
import type { BuildCommandOptions, CliFeature, CliProfile, DisplayConfig } from '@ist/cli-host-core'

/**
 * Session-only agy settings passed as `--settings '<json>'` (not persisted to the
 * user's settings.json).
 *
 * - `altScreenMode: "never"` — keeps the conversation inline so tmux scrollback and
 *   the ilogsession logs keep the full transcript even when the user's own
 *   settings.json says `"always"` (Linux: `always` leaves only the last screen;
 *   Windows ConPTY: agy never uses the alt screen, so no effect).
 * - `clearScrollbackOnResize` is deliberately NOT set: agy's default `true` clears
 *   the scrollback and re-prints the whole conversation on resize (no loss, no
 *   duplicates); `false` duplicates the conversation on every resize
 *   (win-agy-poc §5, 2026-11-04).
 */
export const DEFAULT_AGY_SESSION_SETTINGS: Readonly<Record<string, unknown>> = Object.freeze({
  altScreenMode: 'never'
})

export interface AgyCliHostOptions {
  /** Platform to build argv for. Default: process.platform. Injectable for tests. */
  platform?: NodeJS.Platform
  /** Environment used for win32 executable resolution. Default: process.env. */
  env?: NodeJS.ProcessEnv
  /** File-existence probe used for win32 executable resolution. Default: fs.existsSync. */
  fileExists?: (p: string) => boolean
  /**
   * Session-only settings passed via `--settings '<json>'`.
   * Default: {@link DEFAULT_AGY_SESSION_SETTINGS}. `null` disables the flag.
   * Never added when the caller already passes `--settings` in extraArgs.
   */
  sessionSettings?: Record<string, unknown> | null
}

/**
 * win32 install location of the official installer (`install.ps1`):
 * `%LOCALAPPDATA%\agy\bin\agy.exe`. The installer adds it to the user PATH, but only
 * NEW terminals see that — an already-running daemon/terminal may not.
 */
export function agyWin32InstallPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const local = env.LOCALAPPDATA
  return local ? path.win32.join(local, 'agy', 'bin', 'agy.exe') : undefined
}

function hasArg(extraArgs: string[] | undefined, flag: string): boolean {
  return !!extraArgs?.some((a) => a === flag || a.startsWith(`${flag}=`))
}

/**
 * Google Antigravity (agy) CLI host — launch + display.
 *
 * Moved from `@ist/adapters-agy` 0.1.1 `AgyAdapter` (launch/display members only).
 * Detection/response live in their own domains, linked by `type`.
 *
 * Supports:
 * - Model selection (--model)
 * - Session resumption (--conversation <id> / -c / --continue)
 * - MCP (`agy mcp` subcommand + config)
 * - Permissions (--dangerously-skip-permissions)
 *
 * Launch defaults (0.1.1):
 * - `--settings '{"altScreenMode":"never"}'` (session-only, see {@link DEFAULT_AGY_SESSION_SETTINGS}).
 * - win32: when `agy` is not on PATH, argv[0] falls back to `%LOCALAPPDATA%\agy\bin\agy.exe`.
 *
 * Known limitation — `--conversation <new uuid>`: agy ignores an id it does not know
 * (`Conversation <id> not found, ignoring --conversation flag`) and starts a conversation
 * with its OWN id, so a freshly generated sessionId is NOT the agy conversation id and a
 * later resume with it starts a new conversation. Use {@link findAgyConversationsSince}
 * after launch to recover the real id (caller wiring: the session launcher).
 *
 * Does NOT support (via CLI flag):
 * - System prompts — agy has no inline --system-prompt flag. Use file-based
 *   rules (AGENTS.md / GEMINI.md / .agents/rules or ~/.gemini/config) plus an
 *   `agy -i "<seed>"` initial interactive prompt.
 */
export class AgyCliHost extends BaseCliHost {
  readonly type = 'agy'
  readonly displayName = 'Antigravity'
  readonly command = 'agy'

  protected readonly displayConfig: DisplayConfig = {
    icon: '△',
    statusBarColor: 'blue',
    statusBarLabel: 'Antigravity'
  }

  protected readonly supportedFeatures: CliFeature[] = [
    'model-selection', // Via --model
    'mcp',             // Via `agy mcp` subcommand
    'session-id',      // Via --conversation <id>
    'permissions'      // Via --dangerously-skip-permissions
    // Note: 'system-prompt' intentionally omitted — file-based rules + `agy -i`.
  ]

  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly fileExists: (p: string) => boolean
  private readonly sessionSettings: Record<string, unknown> | null

  constructor(options: AgyCliHostOptions = {}) {
    super()
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.fileExists = options.fileExists ?? ((p) => fs.existsSync(p))
    this.sessionSettings =
      options.sessionSettings === undefined ? { ...DEFAULT_AGY_SESSION_SETTINGS } : options.sessionSettings
  }

  getSessionIdArg(): string | undefined {
    return '--conversation'
  }

  /**
   * Generate a UUID session ID for tracking / resume via --conversation.
   * NOTE: agy ignores unknown ids — see the class doc ("Known limitation").
   */
  async generateSessionId(): Promise<string> {
    return crypto.randomUUID()
  }

  /**
   * Executable for argv[0]. Non-win32: `agy`. win32: `agy` when it resolves on PATH
   * (PATH × PATHEXT), otherwise the official install path if it exists, otherwise `agy`.
   */
  resolveExecutable(): string {
    if (this.platform !== 'win32') return this.command
    const env = this.env
    const pathVar = env.PATH ?? env.Path ?? ''
    const exts = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    for (const dir of pathVar.split(';').filter(Boolean)) {
      for (const ext of exts) {
        if (this.fileExists(path.win32.join(dir, this.command + ext.toLowerCase()))) return this.command
        if (this.fileExists(path.win32.join(dir, this.command + ext))) return this.command
      }
    }
    const installed = agyWin32InstallPath(env)
    if (installed && this.fileExists(installed)) return installed
    return this.command
  }

  /**
   * SSOT for the agy-specific `--flag value` pairs (RAW values, not shell-quoted),
   * consumed by both {@link buildCommand} and {@link buildArgs}.
   */
  protected valueFlags(options: BuildCommandOptions): Array<[flag: string, value: string]> {
    const pairs: Array<[string, string]> = []

    if (this.sessionSettings && !hasArg(options.extraArgs, '--settings')) {
      pairs.push(['--settings', JSON.stringify(this.sessionSettings)])
    }

    // Session resumption via --conversation <id>
    const sessionIdArg = this.getSessionIdArg()
    if (sessionIdArg && options.sessionId) {
      pairs.push([sessionIdArg, options.sessionId])
    }

    // Model selection via --model. NOTE: `model` is not on the CliProfile type
    // today; read it safely via a widened cast so we don't break strict TS.
    const model = (options.profile as (CliProfile & { model?: string }) | undefined)?.model
    if (model) {
      pairs.push(['--model', model])
    }

    // System prompt: agy has NO inline flag — profile.systemPrompt is ignored.
    return pairs
  }

  buildCommand(options: BuildCommandOptions): string {
    const exe = this.resolveExecutable()
    const args: string[] = [/\s/.test(exe) ? `"${exe}"` : exe, ...this.defaultArgs]
    for (const [flag, value] of this.valueFlags(options)) {
      // --settings carries JSON (quotes/braces) → single-quote for the shell.
      args.push(flag, flag === '--settings' ? `'${this.escapeForShell(value)}'` : value)
    }
    if (options.extraArgs) {
      args.push(...options.extraArgs)
    }
    return args.join(' ')
  }

  buildArgs(options: BuildCommandOptions): string[] {
    const argv: string[] = [this.resolveExecutable(), ...this.defaultArgs]
    for (const [flag, value] of this.valueFlags(options)) {
      argv.push(flag, value)
    }
    if (options.extraArgs) {
      argv.push(...options.extraArgs)
    }
    return argv
  }
}

/** agy data dir: `~/.gemini/antigravity-cli` (same layout on Linux/macOS/Windows). */
export function agyDataDir(home: string = os.homedir()): string {
  return path.join(home, '.gemini', 'antigravity-cli')
}

/**
 * Conversation ids agy created at/after `sinceMs` (newest first), read from
 * `<dataDir>/conversations/<id>.db`. Cheap (one readdir + stat per entry), never throws.
 *
 * Use after launching a NEW session to learn the real conversation id (agy ignores an
 * unknown `--conversation <uuid>`). With several agy sessions starting in the same
 * window the result can hold more than one id — the caller must disambiguate.
 */
export function findAgyConversationsSince(
  sinceMs: number,
  options: { dataDir?: string } = {}
): string[] {
  const dir = path.join(options.dataDir ?? agyDataDir(), 'conversations')
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return []
  }
  const found: Array<{ id: string; t: number }> = []
  for (const name of names) {
    if (!name.endsWith('.db')) continue
    try {
      const st = fs.statSync(path.join(dir, name))
      const t = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs
      if (t >= sinceMs) found.push({ id: name.slice(0, -3), t })
    } catch {
      // vanished — skip
    }
  }
  return found.sort((a, b) => b.t - a.t).map((f) => f.id)
}
