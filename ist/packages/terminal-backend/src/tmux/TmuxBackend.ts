/**
 * TmuxBackend — the Linux backend. Runs the `tmux` binary with an ARGV (no shell, 0.4.0).
 *
 * GOAL: byte-identical tmux ARGUMENTS to the legacy per-package `tmux.ts` wrappers
 * (session-guard, smon/sbot, messenger/basic, messenger/send-retry, ist-detector, ...).
 * Those wrappers diverge on surface conventions, so this backend is CONFIGURABLE:
 *
 *   convention          | prefix   | exactMatch | quoteTarget | hasSessionRedirect | legacy form
 *   --------------------|----------|------------|-------------|--------------------|------------------------------
 *   session-guard/sbot  | 'ist--'  | true       | true        | true               | -t "=ist--foo:0.0"  (DEFAULT)
 *   messenger/basic     | ''       | true       | false       | false              | -t =foo:
 *   ist-detector        | ''       | false      | false       | false              | -t foo:0
 *
 * 0.4.0 — NO SHELL. Up to 0.3.x every call was a shell string run via `child_process.exec`, so
 * `$()` / backticks inside even the double-quoted tokens were evaluated (injection). Now every call
 * is `CommandExecutor.runArgv('tmux', args)` (execFile). The `quote*` / `sendKeysQuote` options
 * keep their meaning by reproducing what the shell did to each token (see shellWords.ts):
 *   - a token legacy wrapped in "…"  → dqUnescape (POSIX double-quote unescaping, no expansion)
 *   - a token legacy left unquoted   → shellWords (caller-provided shell syntax: quote removal,
 *                                      word split; control operators throw)
 *   - `2>/dev/null` (hasSessionRedirect) → no argument (stderr is captured, never printed)
 * so tmux receives byte-identical arguments for every input legacy delivered without expansion
 * (locked by the real-tmux tests, which parse each legacy string with a real bash). Expansion
 * syntax is delivered literally. There is NO shell-string fallback: an executor without runArgv
 * throws.
 */

import { spawn } from 'child_process'
import { writeFileSync, unlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  ITerminalBackend,
  TerminalFeature,
  SessionTarget,
  CaptureOptions,
  CaptureResult,
  SessionInfo,
  CreateSessionOptions,
  SendKeysOptions,
  SendTextOptions,
  WatchHandle,
  WatchOptions,
  SessionDetails,
  OutputLogOptions,
  ListSessionsOptions,
  PaneInfo,
  PaneQueryOptions,
  TerminalFeatureUnsupportedError,
  TerminalCommandError,
  TerminalSessionNotFoundError,
  TerminalTimeoutError,
} from '../interface.js'
import { CommandExecutor, ExecResult, defaultExecutor } from '../exec.js'
import { stripAnsi } from '../ansi.js'
import { dqUnescape, shellWords } from './shellWords.js'
import {
  CAPTURE_KEYS,
  CREATE_SESSION_KEYS,
  LIST_SESSIONS_KEYS,
  OUTPUT_LOG_KEYS,
  PANE_QUERY_KEYS,
  SEND_KEYS_KEYS,
  SEND_TEXT_KEYS,
  WATCH_KEYS,
  assertFeatures,
  checkOptions,
} from '../options.js'

export interface TmuxBackendOptions {
  /** Session-name prefix. Default 'ist--'. Set '' to disable (messenger/ist-detector). */
  prefix?: string
  /** Use tmux exact-match `=` anchor. Default true. */
  exactMatch?: boolean
  /**
   * Legacy: wrap the `-t` target in double quotes. Default true (session-guard/sbot).
   * 0.4.0 argv: true → the target is one argument (double-quote unescaping); false → the target
   * is caller shell syntax (word-split, quote removal) — exactly what the shell did before.
   */
  quoteTarget?: boolean
  /**
   * Legacy: append ` 2>/dev/null` to has-session. Default true (session-guard/sbot).
   * 0.4.0 argv: no effect on tmux's arguments (a redirect never was one); kept for API compat.
   */
  hasSessionRedirect?: boolean
  /**
   * Apply the exact-match `=` anchor to LIFECYCLE targets (kill-session, set-environment,
   * rename-session). Default true (session-guard/sbot: `=name`). Set false for the loggable
   * convention which addresses lifecycle ops by the bare session name (no `=`).
   * Note: has-session always uses `exactMatch`; set-option always uses the bare name (tmux 3.4
   * rejects `=` on set-option) — neither is governed by this flag.
   */
  lifecycleAnchor?: boolean
  /**
   * Quote the new-session command argument independently of `quoteTarget`. Default = quoteTarget.
   * false → the command is caller-built shell syntax (loggable's single-quoted tmuxCommandArg),
   * parsed into words exactly as the shell did.
   */
  quoteCommand?: boolean
  /**
   * Quote the set-option value. Default true (`set-option -t <t> opt "val"`). loggable emits
   * unquoted values (`set-option -t name mouse on`), so it sets quoteOptionValue:false.
   */
  quoteOptionValue?: boolean
  /** capture-pane maxBuffer. Default 1MB (legacy default). */
  maxBuffer?: number
  /**
   * For a SESSION-ONLY located target (capture/send-keys/paste-buffer called with neither
   * `window` nor `pane`), emit a BARE session target with NO location suffix — `-t "name"`
   * instead of the default trailing-colon `-t "name:"`. Default false (trailing colon, the
   * messenger convention). Set true for the @ist/patterns TmuxCapturer + cli-prompt-inject
   * `ready.ts` convention, which address the session by its bare name.
   * NOTE: located targets that DO pass window/pane are unaffected — the `:w.p` / `:pane`
   * suffix is always meaningful and always emitted regardless of this flag.
   */
  bareLocationTarget?: boolean
  /**
   * Emit the ANSI capture as a single COMBINED `-pe` flag (`capture-pane ... -pe`) instead of
   * the default separate `-p -e`. Default false (`-p -e`, the session-guard/sbot convention).
   * Set true for the @ist/patterns TmuxCapturer convention (`captureWithAnsi` emits `-pe`).
   * Only affects ANSI captures; plain captures always emit `-p`.
   */
  combineAnsiFlag?: boolean
  /**
   * How the KEYS token in `send-keys` was quoted when it is NOT a bare key-name (`asKeyName`).
   *   'double' → `"keys"` (DEFAULT — session-guard/sbot/hook-utils/detector-hooks convention)
   *   'single' → `'keys'` (ist-pro/pro-cli watcher convention: `send-keys -t "x" '1' Enter`)
   *   'none'   → `keys`   (raw, unquoted — caller-provided shell syntax, word-split)
   * 0.4.0 argv: 'double' = one argument with double-quote unescaping; 'single' = one verbatim
   * argument; 'none' = shell word split. A bare `asKeyName` key is word-split like before.
   */
  sendKeysQuote?: 'double' | 'single' | 'none'
  /**
   * COLD-START ENV-LEAK GUARD (D2 — security-mgr policy, sesh-mgr impl).
   *
   * When the tmux server is absent, the FIRST `new-session` boots the server and tmux promotes
   * that launching client's environment into the SERVER GLOBAL environment — which then
   * propagates to every subsequent session on the server (empirically: even sessions later
   * launched from a clean shell inherit it). If the launcher shell had exported a sensitive var
   * (`IST_SESSION_TOKEN`, `JWT_SECRET`, any `*_TOKEN/_SECRET/_KEY`), it leaks server-wide.
   *
   * When this list is set & non-empty, `createSession` runs the `new-session` command with a
   * child env COPY that has every matching key removed (string = exact key match, RegExp =
   * tested against the key name). On a cold start this makes the server global born clean; on a
   * warm server it is a harmless no-op (tmux already scrubs the client env via
   * update-environment). The emitted tmux arguments are unchanged, and mechanism-A create-time
   * env (`new-session -e KEY=VAL`, from opts.env) is on argv — untouched.
   *
   * Default undefined → NO sanitization (behavior-identical to legacy). Opt-in per consumer;
   * loggable-core (isesh) enables it with the D2 sensitive-key policy.
   */
  coldStartEnvDeny?: (string | RegExp)[]
  /**
   * Default timeout (ms) for EVERY tmux call. Omitted → no timeout (legacy). On expiry the tmux
   * child is SIGKILLed and the call fails with TerminalTimeoutError — which then follows the
   * method's normal error policy (e.g. capture → '' unless throwOnError; hasSession → false).
   * Per-call `timeoutMs` (CaptureOptions / ListSessionsOptions) overrides it.
   */
  timeoutMs?: number
  /** Injectable executor (tests). Default: promisified child_process.execFile (runArgv). */
  exec?: CommandExecutor
}

/** tmux load-buffer names must be unique to avoid concurrent-paste races (messenger pattern). */
let bufferSeq = 0
function uniqueBufferName(): string {
  return `ist-${process.pid}-${Date.now()}-${++bufferSeq}`
}

type RunOpts = { maxBuffer?: number; env?: NodeJS.ProcessEnv; timeoutMs?: number }

/** tmux stderr meaning "there is no server" (none started / stale socket) — not an error for list. */
const NO_SERVER_RE = /no server running on|error connecting to .*\((No such file or directory|Connection refused)\)/
/** tmux stderr meaning the addressed session/window/pane does not exist. */
const NOT_FOUND_RE = /can't find (session|window|pane)/
/** listPanes format (TAB-separated): superset of the legacy tda `-F '#{pane_pid} #S'`. */
/**
 * Explicit tmux capability table. `Record<TerminalFeature, …>` makes adding a feature without
 * deciding its tmux answer a compile error; unlisted names are false (supportsFeature).
 */
const TMUX_FEATURES: Record<TerminalFeature, boolean> = {
  create: true,
  'attach-external': true,
  'attach-interactive': true,
  'send-keys': true,
  capture: true,
  scrollback: true,
  stream: true,
  list: true,
  kill: true,
  'paste-buffer': true,
  'set-option': true,
  'set-environment': true,
  rename: true,
  panes: true,
  'paste-bracketed': true,
  'send-literal': true,
  'session-info': true,
  'capture-join': true,
  'output-log': true, // raw only (pipe-pane)
  'watch-raw': false, // screen polling only
  'global-option': true,
  'list-panes': true,
}

/** Constructor key table (compile error if TmuxBackendOptions grows without it). */
export const TMUX_BACKEND_KEYS: Readonly<Record<keyof Required<TmuxBackendOptions>, true>> = {
  prefix: true,
  exactMatch: true,
  quoteTarget: true,
  hasSessionRedirect: true,
  lifecycleAnchor: true,
  quoteCommand: true,
  quoteOptionValue: true,
  maxBuffer: true,
  bareLocationTarget: true,
  combineAnsiFlag: true,
  sendKeysQuote: true,
  coldStartEnvDeny: true,
  timeoutMs: true,
  exec: true,
}

const PANE_FORMAT ='#{pane_id}\t#{pane_pid}\t#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_active}'

/** A path for a /bin/sh command string: verbatim if plain, else POSIX single-quoted. */
function shPath(p: string): string {
  return /^[A-Za-z0-9_./+-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`
}

export class TmuxBackend implements ITerminalBackend {
  readonly type = 'tmux' as const
  readonly displayName = 'tmux'

  private readonly prefix: string
  private readonly exactMatch: boolean
  private readonly quoteTarget: boolean
  private readonly lifecycleAnchor: boolean
  private readonly quoteCommand: boolean
  private readonly quoteOptionValue: boolean
  private readonly bareLocationTarget: boolean
  private readonly combineAnsiFlag: boolean
  private readonly sendKeysQuote: 'double' | 'single' | 'none'
  private readonly coldStartEnvDeny?: (string | RegExp)[]
  private readonly maxBuffer: number
  private readonly timeoutMs?: number
  private readonly exec: CommandExecutor

  constructor(options: TmuxBackendOptions = {}) {
    checkOptions('tmux', 'TmuxBackend', options, TMUX_BACKEND_KEYS)
    this.prefix = options.prefix ?? 'ist--'
    this.exactMatch = options.exactMatch ?? true
    this.quoteTarget = options.quoteTarget ?? true
    this.lifecycleAnchor = options.lifecycleAnchor ?? true
    this.quoteCommand = options.quoteCommand ?? this.quoteTarget
    this.quoteOptionValue = options.quoteOptionValue ?? true
    this.bareLocationTarget = options.bareLocationTarget ?? false
    this.combineAnsiFlag = options.combineAnsiFlag ?? false
    this.sendKeysQuote = options.sendKeysQuote ?? 'double'
    this.coldStartEnvDeny = options.coldStartEnvDeny
    this.maxBuffer = options.maxBuffer ?? 1024 * 1024
    this.timeoutMs = options.timeoutMs
    this.exec = options.exec ?? defaultExecutor
  }

  /**
   * D2 cold-start guard: build the child env for the server-booting `new-session`.
   * Returns undefined when no deny list is configured (→ executor inherits process.env,
   * behavior-identical to legacy). Otherwise returns a COPY of process.env with every
   * key that matches the deny list removed, so a cold-start server global is born clean.
   */
  private coldStartChildEnv(): NodeJS.ProcessEnv | undefined {
    const deny = this.coldStartEnvDeny
    if (!deny || deny.length === 0) return undefined
    const matches = (key: string): boolean =>
      deny.some((rule) => (typeof rule === 'string' ? rule === key : rule.test(key)))
    const clean: NodeJS.ProcessEnv = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (!matches(k)) clean[k] = v
    }
    return clean
  }

  // ---- execution (argv only — never a shell string) ----

  private async run(file: string, args: string[], opts?: RunOpts): Promise<ExecResult> {
    const runArgv = this.exec.runArgv
    if (!runArgv) {
      throw new Error('TmuxBackend: the CommandExecutor has no runArgv (argv execution is required; no shell fallback)')
    }
    const timeoutMs = opts?.timeoutMs ?? this.timeoutMs
    if (!timeoutMs) {
      // No timeout → exactly the previous call (options object unchanged for recording executors).
      const { timeoutMs: _omit, ...rest } = opts ?? {}
      return runArgv.call(this.exec, file, args, opts ? rest : undefined)
    }
    const argv = [file, ...args]
    // The executor kills the child at timeoutMs (defaultExecutor: execFile timeout + SIGKILL). The
    // guard timer (+250ms grace) guarantees the deadline even for an executor that ignores it.
    let guard: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      guard = setTimeout(() => reject(new TerminalTimeoutError(this.displayName, argv, timeoutMs)), timeoutMs + 250)
    })
    try {
      return await Promise.race([runArgv.call(this.exec, file, args, { ...opts, timeoutMs }), deadline])
    } catch (e) {
      if ((e as { timedOut?: boolean }).timedOut) throw new TerminalTimeoutError(this.displayName, argv, timeoutMs)
      throw e
    } finally {
      clearTimeout(guard)
    }
  }

  /** Map a failed tmux call to a typed error (opt-in error paths only). */
  private typedError(e: unknown, argv: string[], session?: string): TerminalCommandError {
    if (e instanceof TerminalCommandError) return e
    const err = e as { stderr?: string; message?: string; code?: number | string }
    const stderr = String(err.stderr ?? '')
    if (session !== undefined && NOT_FOUND_RE.test(stderr)) {
      return new TerminalSessionNotFoundError(this.displayName, session, argv, stderr)
    }
    return new TerminalCommandError(this.displayName, argv, stderr.trim() || String(err.message ?? e), stderr, err.code)
  }

  private tmux(args: string[], opts?: RunOpts): Promise<ExecResult> {
    return this.run('tmux', args, opts)
  }

  /**
   * One legacy token → the argv words the shell produced for it.
   * quoted (legacy `"tok"`) → [dqUnescape(tok)]; unquoted → shellWords(tok).
   */
  private tok(raw: string, quoted: boolean): string[] {
    return quoted ? [dqUnescape(raw)] : shellWords(raw)
  }

  // ---- target helpers (reproduce legacy target tokens) ----

  /** Apply the ist-- prefix like legacy `toTmuxSessionName`. */
  private resolveName(session: string): string {
    if (!this.prefix) return session
    return session.startsWith(this.prefix) ? session : `${this.prefix}${session}`
  }

  private anchor(): string {
    return this.exactMatch ? '=' : ''
  }

  /** Session-only target (has-session, kill-session, set-environment): no location suffix. */
  private sessionTarget(t: SessionTarget): string[] {
    return this.tok(`${this.anchor()}${this.resolveName(t.session)}`, this.quoteTarget)
  }

  /**
   * Session target WITHOUT the exact-match `=` anchor. Used ONLY by set-option: tmux 3.4
   * rejects `set-option -t "=name"` with "no such session" even when the session is alive
   * (unlike has-session / kill-session / set-environment, which accept the `=` anchor). So
   * set-option must address the session by its bare (still prefix-resolved) name.
   */
  private optionTarget(t: SessionTarget): string[] {
    return this.tok(this.resolveName(t.session), this.quoteTarget)
  }

  /**
   * Lifecycle target (kill-session, set-environment, rename-session): honors `lifecycleAnchor`.
   * true → exact-match `=` anchored (session-guard/sbot default); false → bare name (loggable).
   */
  private lifecycleTarget(t: SessionTarget): string[] {
    return this.lifecycleAnchor ? this.sessionTarget(t) : this.optionTarget(t)
  }

  /** Located target (capture, send-keys, paste-buffer): with window.pane / pane / active. */
  private paneTarget(t: SessionTarget): string[] {
    return this.tok(this.paneTargetRaw(t), this.quoteTarget)
  }

  /** The located target string (anchor + prefix-resolved name + location suffix). */
  private paneTargetRaw(t: SessionTarget): string {
    const base = `${this.anchor()}${this.resolveName(t.session)}`
    let loc: string
    if (t.window !== undefined && t.pane !== undefined) {
      loc = `:${t.window}.${t.pane}` // session-guard/sbot → :0.0
    } else if (t.pane !== undefined) {
      loc = `:${t.pane}` // ist-detector → :<pane>
    } else {
      // session-only: default trailing colon (messenger); bare name when bareLocationTarget
      // (TmuxCapturer / cli-prompt-inject ready.ts → -t "name").
      loc = this.bareLocationTarget ? '' : ':'
    }
    return `${base}${loc}`
  }

  // ---- capability ----

  async isAvailable(): Promise<boolean> {
    try {
      await this.run('which', ['tmux'])
      return true
    } catch {
      return false
    }
  }

  supportsFeature(f: TerminalFeature): boolean {
    // ALLOWLIST (R-CAP): a name outside TMUX_FEATURES — e.g. a newer consumer asking an older
    // backend — is unsupported, never "true by default". Own keys only (no prototype names).
    return Object.prototype.hasOwnProperty.call(TMUX_FEATURES, f) && TMUX_FEATURES[f] === true
  }

  /** R-CAP: throw TerminalFeatureUnsupportedError listing every missing (or unknown) feature. */
  requireFeatures(features: readonly TerminalFeature[]): void {
    assertFeatures(this.displayName, (f) => this.supportsFeature(f), features)
  }

  // ---- state ----

  async hasSession(t: SessionTarget): Promise<boolean> {
    // Legacy `2>/dev/null` was a shell redirect, not a tmux argument: execFile captures stderr.
    try {
      await this.tmux(['has-session', '-t', ...this.sessionTarget(t)])
      return true
    } catch {
      return false
    }
  }

  async listSessions(opts?: ListSessionsOptions): Promise<SessionInfo[]> {
    checkOptions('tmux', 'listSessions', opts, LIST_SESSIONS_KEYS) // before the swallow-all try
    const args = ['list-sessions', '-F', '#{session_name}']
    try {
      const { stdout } = await this.tmux(args, opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined)
      return stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((name) => ({ id: name, name, isActive: true }))
    } catch (e) {
      // Default (legacy): every failure → []. throwOnError: only "no server" → [], else typed.
      if (!opts?.throwOnError) return []
      if (NO_SERVER_RE.test(String((e as { stderr?: string }).stderr ?? ''))) return []
      throw this.typedError(e, ['tmux', ...args])
    }
  }

  /**
   * `list-panes -a -F <fmt>` (no target) or `list-panes -s -t <session> -F <fmt>` (all windows
   * of one session). <fmt> = pane_id, pane_pid, session_name, window_index, pane_index,
   * pane_active, TAB-separated (session names may contain spaces). Error policy: PaneQueryOptions.
   */
  async listPanes(t?: SessionTarget, opts?: PaneQueryOptions): Promise<PaneInfo[]> {
    checkOptions('tmux', 'listPanes', opts, PANE_QUERY_KEYS)
    let args: string[] = ['list-panes']
    try {
      args = t
        ? ['list-panes', '-s', '-t', ...this.sessionTarget(t), '-F', PANE_FORMAT]
        : ['list-panes', '-a', '-F', PANE_FORMAT]
      const { stdout } = await this.tmux(args, opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined)
      return stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [paneId, pid, sessionName, win, pane, active] = line.split('\t')
          return {
            paneId,
            panePid: Number(pid),
            sessionName,
            windowIndex: Number(win),
            paneIndex: Number(pane),
            active: active === '1',
          }
        })
    } catch (e) {
      if (!opts?.throwOnError) return []
      if (NO_SERVER_RE.test(String((e as { stderr?: string }).stderr ?? ''))) return []
      throw this.typedError(e, ['tmux', ...args], t?.session)
    }
  }

  /**
   * `display-message -p -t <paneId> '#S'` (hook-utils/tda shape). tmux prints an EMPTY line (exit
   * 0) for an unknown pane id → null. No server → null. Other failures: PaneQueryOptions policy.
   * The pane id is passed verbatim (tmux pane ids are `%N`, never prefix-resolved).
   */
  async getSessionOfPane(paneId: string, opts?: PaneQueryOptions): Promise<string | null> {
    checkOptions('tmux', 'getSessionOfPane', opts, PANE_QUERY_KEYS)
    const args = ['display-message', '-p', '-t', paneId, '#S']
    try {
      const { stdout } = await this.tmux(args, opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : undefined)
      return stdout.trim() || null
    } catch (e) {
      const stderr = String((e as { stderr?: string }).stderr ?? '')
      if (!opts?.throwOnError || NO_SERVER_RE.test(stderr) || NOT_FOUND_RE.test(stderr)) return null
      throw this.typedError(e, ['tmux', ...args])
    }
  }

  async getCurrentSession(): Promise<string | null> {
    // Marker-first (owner ruling #1 — unified SSOT): a backend-stamped IST_SESSION_NAME wins so
    // BOTH backends resolve current-session identically (no OS branch in consumers). When the
    // marker is absent (the normal case for a plain tmux client today), fall back to the legacy
    // `tmux display-message -p "#S"` (same tmux arguments, golden-locked). Only meaningful inside
    // a tmux client ($TMUX set).
    const marker = process.env.IST_SESSION_NAME
    if (marker) return marker
    if (!process.env.TMUX) return null
    try {
      const { stdout } = await this.tmux(['display-message', '-p', '#S'])
      const name = stdout.trim()
      return name || null
    } catch {
      return null
    }
  }

  // ---- capture / streaming ----

  async capture(t: SessionTarget, opts?: CaptureOptions): Promise<CaptureResult> {
    // R-CAP: an unknown key rejects even without throwOnError (contract violation, not a failure).
    checkOptions('tmux', 'capture', opts, CAPTURE_KEYS)
    // Default: `-p` then a separate `-e` for ANSI (session-guard/sbot). With combineAnsiFlag,
    // ANSI captures emit a single combined `-pe` (TmuxCapturer). Plain captures always emit `-p`.
    const pflag = opts?.ansi && this.combineAnsiFlag ? '-pe' : '-p'

    let raw = ''
    let args: string[] = ['capture-pane']
    try {
      // Target conversion stays INSIDE the try: under quoteTarget:false a name with shell
      // syntax (`;`, `(`, backtick…) makes shellWords throw — capture keeps its legacy contract
      // and returns '' (as hasSession/getPaneSize do), instead of surfacing ShellSyntaxError.
      args = ['capture-pane', '-t', ...this.paneTarget(t), pflag]
      if (opts?.ansi && !this.combineAnsiFlag) args.push('-e')
      if (opts?.joinWrapped) args.push('-J') // tmux -J: join wrapped lines (smon-approval Responder)
      if (opts?.lines !== undefined) args.push('-S', `-${opts.lines}`)
      const runOpts: RunOpts = { maxBuffer: this.maxBuffer }
      if (opts?.timeoutMs) runOpts.timeoutMs = opts.timeoutMs
      const { stdout } = await this.tmux(args, runOpts)
      raw = stdout
    } catch (e) {
      // throwOnError (send-retry legacy semantics): a dead/missing session must not look like an
      // empty screen. Default: legacy wrappers swallow capture errors and return ''.
      if (opts?.throwOnError) throw this.typedError(e, ['tmux', ...args], t.session)
      raw = ''
    }

    const content = opts?.ansi ? stripAnsi(raw) : raw
    return {
      content,
      ansi: opts?.ansi ? raw : undefined,
      lineCount: content === '' ? 0 : content.split('\n').length,
      capturedAt: new Date().toISOString(),
    }
  }

  async getPaneSize(t: SessionTarget): Promise<{ width: number; height: number } | null> {
    // sbot.getPaneDimensions: `tmux display -t <target> -p "#{pane_width} #{pane_height}"`
    try {
      const { stdout } = await this.tmux(['display', '-t', ...this.paneTarget(t), '-p', '#{pane_width} #{pane_height}'])
      const [width, height] = stdout.trim().split(' ').map(Number)
      return { width, height }
    } catch {
      return null
    }
  }

  async getPaneId(t?: SessionTarget): Promise<string> {
    // hook-utils when no target: `tmux display-message -p "#{pane_id}"` (current pane).
    // With a target, address it explicitly: `... -t <paneTarget> -p "#{pane_id}"`.
    const targetPart = t ? ['-t', ...this.paneTarget(t)] : []
    const { stdout } = await this.tmux(['display-message', ...targetPart, '-p', '#{pane_id}'])
    return stdout.trim()
  }

  /**
   * Session details via ONE `display-message -p -t <pane> '<fmt>'` (send-retry paneInfo shape,
   * extended): session_name, session_created, pane_pid, pane_current_command (TAB-separated).
   * null when the session does not exist (tmux errors).
   */
  async getSessionInfo(t: SessionTarget): Promise<SessionDetails | null> {
    let stdout: string
    try {
      ;({ stdout } = await this.tmux([
        'display-message',
        '-p',
        '-t',
        ...this.paneTarget(t),
        '#{session_name}\t#{session_created}\t#{pane_pid}\t#{pane_current_command}',
      ]))
    } catch {
      return null
    }
    const [name, created, pid, command] = stdout.replace(/\n$/, '').split('\t')
    if (!name) return null
    const createdSec = Number(created)
    const pidNum = Number(pid)
    return {
      name,
      createdAt: Number.isFinite(createdSec) && createdSec > 0 ? new Date(createdSec * 1000).toISOString() : null,
      pid: Number.isInteger(pidNum) && pidNum > 0 ? pidNum : null,
      currentCommand: command ? command : null,
    }
  }

  /**
   * Server-owned raw output log: `pipe-pane -t <pane> 'cat >> <file>'` (PipePaneProcessor shape).
   * tmux runs the pipe command through /bin/sh, so the path is POSIX single-quoted unless it is
   * plain ([A-Za-z0-9_./+-]) — plain paths give the exact legacy PipePane bytes. A new pipe-pane
   * replaces any existing pipe on the pane. 'rendered' is not a tmux capability → Unsupported.
   */
  async startOutputLog(t: SessionTarget, file: string, opts?: OutputLogOptions): Promise<void> {
    checkOptions('tmux', 'startOutputLog', opts, OUTPUT_LOG_KEYS)
    if ((opts?.format ?? 'raw') !== 'raw') {
      throw new TerminalFeatureUnsupportedError(this.displayName, 'output-log:rendered')
    }
    await this.tmux(['pipe-pane', '-t', ...this.paneTarget(t), `cat >> ${shPath(file)}`])
  }

  /** Close the pane's pipe: `pipe-pane -t <pane> ''` (PipePaneProcessor stop shape). */
  async stopOutputLog(t: SessionTarget, opts?: OutputLogOptions): Promise<void> {
    checkOptions('tmux', 'stopOutputLog', opts, OUTPUT_LOG_KEYS)
    await this.tmux(['pipe-pane', '-t', ...this.paneTarget(t), ''])
  }

  watch(
    t: SessionTarget,
    cb: (chunk: string) => void,
    opts?: WatchOptions,
  ): WatchHandle {
    checkOptions('tmux', 'watch', opts, WATCH_KEYS) // sync method → throws synchronously
    // mode 'raw' (byte stream) has no tmux equivalent without a pipe-pane FIFO → transparent gap.
    if (opts?.mode === 'raw') throw new TerminalFeatureUnsupportedError(this.displayName, 'watch-raw')
    // 'screen' (default): polling watch — reproduces sbot.watchPane (capture on interval, emit on change).
    const interval = opts?.intervalMs ?? 500
    let last = ''
    let running = true

    const tick = async () => {
      if (!running) return
      const { content } = await this.capture(t)
      if (content !== last) {
        last = content
        cb(content)
      }
      if (running) setTimeout(tick, interval)
    }
    void tick()

    return {
      stop() {
        running = false
      },
    }
  }

  // ---- input ----

  async sendKeys(t: SessionTarget, keys: string, opts?: SendKeysOptions): Promise<void> {
    checkOptions('tmux', 'sendKeys', opts, SEND_KEYS_KEYS)
    if (opts?.literal) return this.sendLiteral(t, keys, opts.enter === true, opts.asKeyName === true)
    // A bare key name was an unquoted shell token → word-split; text follows sendKeysQuote.
    const tokens = opts?.asKeyName ? shellWords(keys) : this.keysTokens(keys)
    const suffix = opts?.enter ? ['Enter'] : []
    await this.tmux(['send-keys', '-t', ...this.paneTarget(t), ...tokens, ...suffix])
  }

  /**
   * Literal send — `tmux send-keys -t <target> -l -- <text>`, so arbitrary text (quotes, `$()`,
   * backticks, a token like "Enter") reaches the pane verbatim. Argv identical to messenger
   * keyCommand.typeText. `enter` → a separate `send-keys -t <target> Enter`.
   */
  private async sendLiteral(t: SessionTarget, text: string, enter: boolean, asKeyName: boolean): Promise<void> {
    if (asKeyName) throw new Error('sendKeys: `literal` and `asKeyName` are mutually exclusive')
    const target = this.paneTarget(t)
    // tmux parses an argv element ENDING in ';' as a command separator (the ';' is eaten): send the
    // body with -l and the trailing ';' run as hex bytes (0.4.0-beta.8; same as v1 typeText).
    const m = /;+$/.exec(text)
    const body = m ? text.slice(0, m.index) : text
    if (body || !m) await this.tmux(['send-keys', '-t', ...target, '-l', '--', body])
    if (m) await this.tmux(['send-keys', '-t', ...target, '-H', ...Array<string>(m[0].length).fill('3b')])
    if (enter) await this.tmux(['send-keys', '-t', ...target, 'Enter'])
  }

  /** The keys token(s) per `sendKeysQuote` — the words the shell produced from legacy quoting. */
  private keysTokens(keys: string): string[] {
    switch (this.sendKeysQuote) {
      case 'single':
        return [keys] // '…' → verbatim
      case 'none':
        return shellWords(keys)
      default:
        return [dqUnescape(keys)] // "…" → double-quote unescaping
    }
  }

  async sendText(t: SessionTarget, text: string, opts?: SendTextOptions): Promise<void> {
    checkOptions('tmux', 'sendText', opts, SEND_TEXT_KEYS)
    // messenger buffer pattern: temp file → load-buffer → paste-buffer (special-char safe).
    // bracketed → `paste-buffer -p -b … -d -t …`, identical to messenger/basic (tmux itself only
    // emits the ESC[200~/201~ markers when the app enabled bracketed-paste mode).
    const tmpFile = join(
      tmpdir(),
      `tmux-send-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
    )
    const bufName = uniqueBufferName()
    try {
      writeFileSync(tmpFile, text, 'utf-8')
      await this.tmux(['load-buffer', '-b', bufName, tmpFile])
      const pFlag = opts?.bracketed ? ['-p'] : []
      await this.tmux(['paste-buffer', ...pFlag, '-b', bufName, '-d', '-t', ...this.paneTarget(t)])
    } finally {
      try {
        unlinkSync(tmpFile)
      } catch {
        // ignore cleanup errors (legacy behavior)
      }
    }
  }

  // ---- lifecycle ----

  async createSession(name: string, opts: CreateSessionOptions): Promise<SessionInfo> {
    checkOptions('tmux', 'createSession', opts, CREATE_SESSION_KEYS)
    const tmuxName = this.resolveName(name)
    const args = ['new-session', '-d', '-s', ...this.tok(tmuxName, this.quoteTarget)]
    if (opts.cwd) args.push('-c', ...this.tok(opts.cwd, this.quoteTarget))
    // Initial pane size (same as v1 TmuxCore `-x/-y`). Absent → argv unchanged (legacy bytes).
    // Values tmux cannot take (≤0, NaN, non-number) are ignored as before 0.5.3 — never a new throw.
    const dim = (v: unknown): string | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= 1 ? String(Math.floor(v)) : undefined
    const cols = dim(opts.cols)
    const rows = dim(opts.rows)
    if (cols) args.push('-x', cols)
    if (rows) args.push('-y', rows)
    if (opts.env) {
      // tmux 3.2+ inline env. Legacy emitted `-e K=V` unquoted (values with spaces/`$` broke or
      // expanded); argv passes `K=V` as ONE verbatim argument — identical for plain values.
      for (const [k, v] of Object.entries(opts.env)) args.push('-e', `${k}=${v}`)
    }
    const fullCommand = [opts.command, ...(opts.args ?? [])].join(' ')
    args.push(...this.tok(fullCommand, this.quoteCommand))
    // D2 cold-start env-leak guard: strip sensitive vars from the child env of the command that
    // may boot the tmux server. No-op (env=undefined) when coldStartEnvDeny is unset.
    const env = this.coldStartChildEnv()
    await this.tmux(args, env ? { env } : undefined)
    return { id: tmuxName, name: tmuxName, isActive: true, createdAt: new Date().toISOString() }
  }

  async killSession(t: SessionTarget): Promise<void> {
    await this.tmux(['kill-session', '-t', ...this.lifecycleTarget(t)])
  }

  async setEnvironment(t: SessionTarget, env: Record<string, string>): Promise<void> {
    const target = this.lifecycleTarget(t)
    for (const [k, v] of Object.entries(env)) {
      await this.tmux(['set-environment', '-t', ...target, k, dqUnescape(v)])
    }
  }

  /** Rename a session (loggable static rename). Bare targets when lifecycleAnchor is false. */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async renameSession(t: SessionTarget, newName: string, _newLogFile?: string): Promise<void> {
    // Linux logs via tmux pipe-pane in the consumer — no server-side log tee, so _newLogFile is
    // ignored here (accepted only to satisfy the ITerminalBackend signature).
    await this.tmux([
      'rename-session',
      '-t',
      ...this.lifecycleTarget(t),
      ...this.tok(this.resolveName(newName), this.quoteTarget),
    ])
  }

  /**
   * Rename a WINDOW: `rename-window -t <target> "<name>"` (distinct from renameSession).
   * The target honors the lifecycle target convention and the name keeps legacy double-quote
   * semantics — callers (terminal-display / explogsession) pre-escape it for "…", which
   * dqUnescape undoes exactly as the shell did. It is a window TITLE (not prefix-resolved).
   */
  async renameWindow(t: SessionTarget, name: string): Promise<void> {
    await this.tmux(['rename-window', '-t', ...this.lifecycleTarget(t), dqUnescape(name)])
  }

  // ---- tmux-only (fully supported here) ----

  async setOption(t: SessionTarget, option: string, value: string): Promise<void> {
    // optionTarget (no `=` anchor): tmux 3.4 rejects `set-option -t "=name"`. See optionTarget.
    await this.tmux(['set-option', '-t', ...this.optionTarget(t), option, ...this.tok(value, this.quoteOptionValue)])
  }

  /** `set-option -g <option> <value>` — value is one verbatim argv element (no quote/shellWords). */
  async setGlobalOption(option: string, value: string): Promise<void> {
    await this.tmux(['set-option', '-g', option, value])
  }

  /** `show-option -g -v <option>` → trimmed stdout; rejects on tmux failure. */
  async getGlobalOption(option: string): Promise<string> {
    const { stdout } = await this.tmux(['show-option', '-g', '-v', option])
    return stdout.trim()
  }

  async attachInteractive(t: SessionTarget): Promise<void> {
    // Interactive attach needs a real TTY, so it bypasses the exec runner and inherits stdio.
    const tmuxName = this.resolveName(t.session)
    await new Promise<void>((resolve, reject) => {
      const child = spawn('tmux', ['attach', '-t', tmuxName], { stdio: 'inherit' })
      child.on('exit', () => resolve())
      child.on('error', reject)
    })
  }
}
