import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { BaseCliHost } from '@ist/cli-host-core'
import type { BuildCommandOptions, CliFeature, DisplayConfig } from '@ist/cli-host-core'

export interface ClaudeCliHostOptions {
  /** Platform to build argv for. Default: process.platform. Injectable for tests. */
  platform?: NodeJS.Platform
  /** Parent dir for win32 launch temp dirs. Default: os.tmpdir(). */
  tmpRoot?: string
  /** Age after which a leftover launch dir is swept by the next win32 buildArgs. Default 24h. */
  staleAfterMs?: number
}

/** Prefix of every win32 launch temp dir (the stale sweep only touches these). */
export const LAUNCH_DIR_PREFIX = 'ist-claude-sp-'
const DEFAULT_STALE_AFTER_MS = 24 * 60 * 60 * 1000

/** Key used to track temp files of a launch that has no sessionId. */
const NO_SESSION = '\0no-session'

/**
 * Deliberately NO process-exit cleanup: on win32 the launcher (e.g. `isesh start -d`)
 * may hand argv to a ConPTY supervisor and exit at once — an exit hook would delete
 * the files before claude reads them (claude then exits 1). Leftovers are removed by
 * an explicit {@link ClaudeCliHost.releaseTempFiles} or by the stale sweep.
 */
function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // best effort: a locked file on Windows must not break session teardown
  }
}

/**
 * Remove `<root>/ist-claude-sp-*` dirs older than `maxAgeMs` (mtime), except `keep`.
 * Safe for resumed sessions: claude pins the session's system prompt on first start,
 * so a resume never re-reads the file. Never throws.
 */
function sweepStaleLaunchDirs(root: string, maxAgeMs: number, keep: Set<string>): void {
  let names: string[]
  try {
    names = fs.readdirSync(root)
  } catch {
    return
  }
  const cutoff = Date.now() - maxAgeMs
  for (const name of names) {
    if (!name.startsWith(LAUNCH_DIR_PREFIX)) continue
    const dir = path.join(root, name)
    if (keep.has(dir)) continue
    try {
      const st = fs.lstatSync(dir)
      if (st.isDirectory() && st.mtimeMs < cutoff) removeDir(dir)
    } catch {
      // vanished or unreadable — skip
    }
  }
}

type SettingsObject = Record<string, unknown> & { permissions?: Record<string, unknown> }

/**
 * Read a caller `--settings` value (inline JSON or a file path, as claude accepts)
 * into an object. Throws a clear Error on unreadable / invalid / non-object input —
 * we must never silently drop the caller's settings or our deny rules.
 */
function readCallerSettings(value: string): SettingsObject {
  const inline = /^\s*[[{]/.test(value)
  let text: string
  try {
    text = inline ? value : fs.readFileSync(path.resolve(value), 'utf8')
  } catch (err) {
    throw new Error(`ClaudeCliHost: cannot read --settings file ${value} (${(err as Error).message})`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (err) {
    throw new Error(`ClaudeCliHost: --settings ${inline ? '(inline JSON)' : value} is not valid JSON (${(err as Error).message})`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`ClaudeCliHost: --settings ${inline ? '(inline JSON)' : value} must be a JSON object`)
  }
  const perms = (parsed as SettingsObject).permissions
  if (perms !== undefined && (typeof perms !== 'object' || perms === null || Array.isArray(perms))) {
    throw new Error('ClaudeCliHost: --settings "permissions" must be an object')
  }
  for (const k of ['allow', 'deny'] as const) {
    const v = perms?.[k]
    if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) {
      throw new Error(`ClaudeCliHost: --settings "permissions.${k}" must be an array of strings`)
    }
  }
  return parsed as SettingsObject
}

/**
 * Env always merged into the session's settings (`settings.env`). A caller value for
 * the same key wins. Delivered via `--settings` because the launcher's process env is
 * not ours to set (tmux/ConPTY), and claude applies settings.env to its own process.
 *   CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN — keep output in the main screen buffer so
 *     scrollback/pipe-pane logging sees it.
 *   CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY  — no interactive survey prompt mid-session.
 */
export const DEFAULT_SETTINGS_ENV: Readonly<Record<string, string>> = Object.freeze({
  CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: '1',
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1'
})

/**
 * Build the ONE settings object for a launch: caller settings (or {}) + default env
 * (caller keys win) + profile permissions unioned into permissions.allow/deny.
 * Every other caller key is kept as-is.
 */
function mergeSettings(callerValue: string | undefined, allow: string[], deny: string[]): SettingsObject {
  const settings: SettingsObject = callerValue !== undefined ? readCallerSettings(callerValue) : {}
  const env = settings.env
  if (env !== undefined && (typeof env !== 'object' || env === null || Array.isArray(env))) {
    throw new Error('ClaudeCliHost: --settings "env" must be an object')
  }
  settings.env = { ...DEFAULT_SETTINGS_ENV, ...(env as Record<string, unknown> | undefined) }
  if (allow.length || deny.length || settings.permissions !== undefined) {
    const permissions: Record<string, unknown> = { ...(settings.permissions ?? {}) }
    if (allow.length || permissions.allow !== undefined) permissions.allow = union(permissions.allow, allow)
    if (deny.length || permissions.deny !== undefined) permissions.deny = union(permissions.deny, deny)
    settings.permissions = permissions
  }
  return settings
}

/**
 * Split a caller `--settings <value>` out of extraArgs. More than one → Error
 * (claude keeps only the last, so one would be silently dropped).
 */
function liftCallerSettings(extra: string[]): { callerSettings: string | undefined; rest: string[] } {
  const rest: string[] = []
  const found: string[] = []
  for (let i = 0; i < extra.length; i++) {
    if (extra[i] === '--settings' && i + 1 < extra.length) found.push(extra[++i])
    else rest.push(extra[i])
  }
  if (found.length > 1) {
    throw new Error('ClaudeCliHost: more than one --settings in extraArgs (claude keeps only the last) — pass one')
  }
  return { callerSettings: found[0], rest }
}

/** Union preserving order (first occurrence wins), duplicates removed. */
function union(a: unknown, b: string[]): string[] {
  return [...new Set([...((a as string[] | undefined) ?? []), ...b])]
}

/** UTF-8, no BOM (Buffer.from never adds one), 0600, never overwrites. */
function writeLaunchFile(file: string, content: string): void {
  fs.writeFileSync(file, Buffer.from(content, 'utf8'), { mode: 0o600, flag: 'wx' })
}


/**
 * Claude Code CLI host (launch + display).
 *
 * Moved verbatim from `ClaudeAdapter` (@ist/adapters-claude 0.2.5). Detection
 * (status patterns) stays in @ist/adapters-claude until @ist/detection-claude.
 *
 * Supports:
 * - Session ID for conversation continuity (--session-id)
 * - System prompts (--system-prompt; win32 buildArgs: --system-prompt-file temp file)
 * - Model selection (--model)
 * - Hooks
 * - Permission modes
 */
export class ClaudeCliHost extends BaseCliHost {
  readonly type = 'claude'
  readonly displayName = 'Claude Code'
  readonly command = 'claude'

  protected readonly displayConfig: DisplayConfig = {
    icon: '✽',
    statusBarColor: 'blue',
    statusBarLabel: 'Claude Code'
  }

  protected readonly supportedFeatures: CliFeature[] = [
    'session-id',
    'system-prompt',
    'model-selection',
    'hooks',
    'permissions'
  ]

  private readonly platform: NodeJS.Platform
  private readonly tmpRoot: string | undefined
  private readonly staleAfterMs: number
  /** sessionId (or NO_SESSION) → temp dir + files written for that launch (win32 only). */
  private readonly launches = new Map<string, { dir: string; files: Array<[file: string, content: string]> }>()

  constructor(options: ClaudeCliHostOptions = {}) {
    super()
    this.platform = options.platform ?? process.platform
    this.tmpRoot = options.tmpRoot
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS
  }

  getSessionIdArg(): string | undefined {
    return '--session-id'
  }

  /**
   * Generate a UUID session ID for Claude Code
   */
  async generateSessionId(): Promise<string> {
    return crypto.randomUUID()
  }

  /**
   * SSOT for every Claude-specific `--flag value` pair (excludes --session-id
   * and extraArgs, which are generic and positional). Returns RAW values:
   * placeholders substituted, but NOT shell-escaped or quoted.
   *
   * This is the single place that decides WHICH flags exist and how their values
   * are derived. Both {@link buildCommand} (shell string) and {@link buildArgs}
   * (clean argv) consume it, so a new flag added here can never be present in one
   * launch path and silently missing from the other — the class of bug that let
   * --system-prompt vanish on the buildArgs path.
   */
  protected valueFlags(options: BuildCommandOptions): Array<[flag: string, value: string]> {
    const pairs: Array<[string, string]> = []

    if (options.profile?.systemPrompt) {
      const prompt = this.replacePlaceholders(options.profile.systemPrompt, options)
      pairs.push(['--system-prompt', prompt])
    }

    if (options.profile?.permissionMode) {
      pairs.push(['--permission-mode', options.profile.permissionMode])
    }

    if (options.profile?.permissions?.allow?.length) {
      for (const pattern of options.profile.permissions.allow) {
        pairs.push(['--allowed-tools', pattern])
      }
    }

    if (options.profile?.permissions?.deny?.length) {
      for (const pattern of options.profile.permissions.deny) {
        pairs.push(['--disallowed-tools', pattern])
      }
    }

    return pairs
  }

  /**
   * Per-flag shell rendering used ONLY by {@link buildCommand}, kept so its
   * output stays byte-for-byte identical to the historical implementation:
   *   --system-prompt   → '<escapeForShell(value)>'   (single-quoted + escaped)
   *   --allowed-tools   → '<escapeForShell(value)>'   (single-quoted + escaped)
   *   --disallowed-tools→ '<escapeForShell(value)>'   (single-quoted + escaped)
   *   --permission-mode → <value>                      (raw, unquoted)
   * buildArgs does NOT use this — its values go out raw and the tmux launch path
   * (shell-escape) quotes each argv element exactly once.
   */
  private renderForShell(flag: string, value: string): string {
    switch (flag) {
      case '--system-prompt':
      case '--allowed-tools':
      case '--disallowed-tools':
        // escapeForShell only rewrites `'` → identical output for quote-free
        // patterns (all current profiles); a quoted pattern no longer breaks the word.
        return `'${this.escapeForShell(value)}'`
      default:
        return value
    }
  }

  buildCommand(options: BuildCommandOptions): string {
    const args: string[] = [this.command, ...this.defaultArgs]

    // Add session ID if provided
    if (options.sessionId) {
      args.push('--session-id', options.sessionId)
    }

    // Claude-specific flags (single source: valueFlags), shell-rendered
    for (const [flag, value] of this.valueFlags(options)) {
      args.push(flag, this.renderForShell(flag, value))
    }

    // One --settings (default env merged with any caller --settings), then the rest of extraArgs.
    const { settingsJson, rest } = this.posixSettings(options)
    args.push('--settings', `'${this.escapeForShell(settingsJson)}'`)
    args.push(...rest)

    return args.join(' ')
  }

  /**
   * Build the CLI invocation as a CLEAN argv array (T-b2 launch path).
   *
   * Same flags as {@link buildCommand} (both consume {@link valueFlags}), but
   * every element is RAW — NOT shell-quoted and NOT run through escapeForShell.
   * The tmux launch path (loggable-core session-launch → shell-escape)
   * POSIX-single-quotes each argv element itself, so quoting here would
   * double-quote the values.
   *
   * Without this override the BaseCliHost default drops --system-prompt (and the
   * other Claude-specific flags), so profile system prompts silently vanish on
   * every install that uses the buildArgs launch path.
   */
  buildArgs(options: BuildCommandOptions): string[] {
    const argv: string[] = [this.command, ...this.defaultArgs]

    // Add session ID if provided
    if (options.sessionId) {
      argv.push('--session-id', options.sessionId)
    }

    if (this.platform === 'win32') {
      return [...argv, ...this.buildWin32Args(options)]
    }

    // Claude-specific flags (single source: valueFlags), raw values
    for (const [flag, value] of this.valueFlags(options)) {
      argv.push(flag, value)
    }

    // One --settings (default env merged with any caller --settings), then the rest of extraArgs.
    const { settingsJson, rest } = this.posixSettings(options)
    argv.push('--settings', settingsJson, ...rest)

    return argv
  }

  /**
   * Non-win32 settings: caller `--settings` (inline JSON or file) lifted out of
   * extraArgs and merged with {@link DEFAULT_SETTINGS_ENV} into ONE inline JSON
   * value (claude does not merge two --settings). Permissions stay as
   * --allowed-tools/--disallowed-tools flags here (unchanged), so they are not added.
   */
  private posixSettings(options: BuildCommandOptions): { settingsJson: string; rest: string[] } {
    const { callerSettings, rest } = liftCallerSettings(options.extraArgs ?? [])
    return { settingsJson: JSON.stringify(mergeSettings(callerSettings, [], [])), rest }
  }

  /**
   * win32 tail of {@link buildArgs} (everything after `--session-id`).
   *
   * On Windows the launcher may route argv through `cmd.exe /c` (.cmd shims), where
   * spaces/quotes/newlines/%/^/&/|/<>/! cannot be passed reliably. So every value
   * that can carry them goes into a file in ONE private temp dir per launch:
   *   --system-prompt <text>        → --system-prompt-file <dir>/system-prompt.md
   *   --append-system-prompt <text> → --append-system-prompt-file <dir>/append-system-prompt.md
   *                                   (from extraArgs; 1:1 replace/append semantics kept)
   *   --allowed-tools / --disallowed-tools <pattern>...
   *                                 → --settings <dir>/settings.json  {env, permissions:{allow,deny}}
   *     settings.json is ALWAYS written: it carries {@link DEFAULT_SETTINGS_ENV} (caller env
   *     keys win), so every win32 launch has a temp dir.
   *     If extraArgs already pass `--settings <file|json>`, that value is MERGED into the
   *     same settings.json (claude does not merge two --settings: the last one wins, so
   *     appending ours would drop the caller's or vice versa). Every caller key is kept
   *     (hooks, env, model, …, permissions.ask/defaultMode/…); permissions.allow/deny
   *     are unioned with the profile's (deduplicated). Unreadable/invalid → Error.
   *     More than one caller --settings → Error (ambiguous).
   * Files are UTF-8 without BOM. Lifecycle: {@link ensureLaunchFiles} right before
   * spawn, {@link releaseTempFiles} after the claude PROCESS has exited (never right
   * after spawn — claude reads the files during startup). No exit-hook cleanup; stale
   * dirs (> staleAfterMs) are swept on the next win32 buildArgs.
   */
  private buildWin32Args(options: BuildCommandOptions): string[] {
    const out: string[] = []
    const files: Array<[name: string, content: string]> = []
    const allow: string[] = []
    const deny: string[] = []
    const extra = options.extraArgs ?? []
    let systemPrompt: string | undefined

    for (const [flag, value] of this.valueFlags(options)) {
      if (flag === '--system-prompt') systemPrompt = value
      else if (flag === '--allowed-tools') allow.push(value)
      else if (flag === '--disallowed-tools') deny.push(value)
      else out.push(flag, value)
    }

    // extraArgs: lift inline prompt flags + caller --settings into files, keep the rest verbatim.
    const { callerSettings, rest } = liftCallerSettings(extra)
    const extraOut: string[] = []
    let appendPrompt: string | undefined
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]
      if ((a === '--system-prompt' || a === '--append-system-prompt') && i + 1 < rest.length) {
        const v = rest[++i]
        if (a === '--system-prompt') systemPrompt = v
        else appendPrompt = v
      } else {
        extraOut.push(a)
      }
    }

    const fileArgs: Array<[flag: string, name: string]> = []
    if (systemPrompt !== undefined) {
      files.push(['system-prompt.md', systemPrompt])
      fileArgs.push(['--system-prompt-file', 'system-prompt.md'])
    }
    if (appendPrompt !== undefined) {
      files.push(['append-system-prompt.md', appendPrompt])
      fileArgs.push(['--append-system-prompt-file', 'append-system-prompt.md'])
    }
    // Always a settings.json: the default env must reach claude and `"` is a cmd metachar.
    files.push(['settings.json', JSON.stringify(mergeSettings(callerSettings, allow, deny), null, 2)])
    fileArgs.push(['--settings', 'settings.json'])

    const dir = this.writeLaunchFiles(files, options.sessionId)
    for (const [flag, name] of fileArgs) out.push(flag, path.join(dir, name))
    return [...out, ...extraOut]
  }

  /**
   * Write launch files into a fresh `mkdtemp` dir (0700), each file 0600, UTF-8
   * without BOM, and return the dir. Tracked under the sessionId for
   * {@link ensureLaunchFiles} / {@link releaseTempFiles}. Sweeps stale launch dirs
   * first. On any write error the dir is removed and the error rethrown.
   */
  private writeLaunchFiles(files: Array<[name: string, content: string]>, sessionId: string | undefined): string {
    const key = sessionId ?? NO_SESSION
    // Rebuilding argv for the same session replaces its previous files.
    this.releaseTempFiles(sessionId)

    const root = this.tmpRoot ?? os.tmpdir()
    sweepStaleLaunchDirs(root, this.staleAfterMs, new Set(this.getTempDirs()))
    const dir = fs.mkdtempSync(path.join(root, LAUNCH_DIR_PREFIX))
    try {
      fs.chmodSync(dir, 0o700)
      for (const [name, content] of files) writeLaunchFile(path.join(dir, name), content)
      this.launches.set(key, { dir, files: files.map(([name, content]) => [path.join(dir, name), content]) })
      return dir
    } catch (err) {
      removeDir(dir)
      throw err
    }
  }

  /**
   * Call right before spawning claude (win32). claude exits 1 on a missing
   * --system-prompt-file, so any launch file that vanished (temp cleaner, AV) is
   * rewritten from memory; if that fails, throws an Error naming the path.
   * No-op when nothing was written for the session.
   */
  ensureLaunchFiles(sessionId?: string): void {
    const launch = this.launches.get(sessionId ?? NO_SESSION)
    if (!launch) return
    for (const [file, content] of launch.files) {
      if (fs.existsSync(file)) continue
      try {
        fs.mkdirSync(launch.dir, { recursive: true, mode: 0o700 })
        writeLaunchFile(file, content)
      } catch (err) {
        throw new Error(
          `ClaudeCliHost: launch file missing and could not be rewritten: ${file} (${(err as Error).message})`
        )
      }
    }
  }

  /**
   * Remove the temp files {@link buildArgs} wrote (win32). Call after the claude
   * process has EXITED (session end) or when the launch failed before spawn — not
   * right after spawn. No argument = the launch without a sessionId; `'*'` = all.
   * Never throws.
   */
  releaseTempFiles(sessionId?: string): void {
    const keys = sessionId === '*' ? [...this.launches.keys()] : [sessionId ?? NO_SESSION]
    for (const key of keys) {
      const launch = this.launches.get(key)
      if (launch) removeDir(launch.dir)
      this.launches.delete(key)
    }
  }

  /** Temp dirs currently held (diagnostics/tests). */
  getTempDirs(): string[] {
    return [...this.launches.values()].map((l) => l.dir)
  }
}
