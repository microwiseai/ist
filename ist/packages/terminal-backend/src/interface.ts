/**
 * @ist/terminal-backend — ITerminalBackend DIP interface
 *
 * A backend abstracts a terminal-session multiplexer:
 *   - Linux: TmuxBackend  (shells out to the `tmux` binary — byte-identical to legacy wrappers)
 *   - Windows: ConPtyBackend (a ConPTY supervisor daemon that OWNS every session's pty)
 *
 * Backend selection is a PURE OS SWITCH (see pickBackend). There is NO cross-backend
 * fallback and NO runtime capability negotiation chain. `supportsFeature` is a STATIC
 * declaration of "does THIS backend do this" — not a request to fall back to another
 * backend. Unsupported features surface as an explicit error (transparent gap), never a
 * silent no-op.
 *
 * Source of truth: PLAN-windows-native-conpty.md §1.2
 */

/**
 * Capability flags. `supportsFeature(f)` returns whether THIS backend implements `f`.
 * Allowlist: any name outside this union (e.g. a newer consumer's flag on an older backend)
 * returns `false` on every backend — never "supported by default" (≥0.4.0-beta.6).
 */
export type TerminalFeature =
  | 'create'             // backend spawns the session itself.        tmux: yes | conpty: yes (required)
  | 'attach-external'    // attach to a session born outside backend.  tmux: yes | conpty: NO
  | 'attach-interactive' // bridge current terminal into a session.    tmux: yes | conpty: M4
  | 'send-keys'          // inject input.                              tmux: yes | conpty: yes (owned pty)
  | 'capture'            // current-screen snapshot.                   tmux: yes | conpty: yes (screen buffer)
  | 'scrollback'         // history capture (-S N).                    tmux: yes | conpty: partial
  | 'stream'             // pipe-pane equivalent tee.                  tmux: yes | conpty: yes (onData tee)
  | 'list'               // enumerate sessions.                        tmux: yes | conpty: yes (registry)
  | 'kill'               // terminate a session.                       tmux: yes | conpty: yes (proc tree)
  | 'paste-buffer'       // special-char-safe paste.                   tmux: yes | conpty: M4
  | 'set-option'         // tmux session options (status-line, etc).   tmux: yes | conpty: NO
  | 'set-environment'    // inject session env.                        tmux: yes | conpty: create-time only
  | 'rename'             // rename a live session.                     tmux: yes | conpty: NO (supervisor lacks rename — follow-up)
  | 'panes'              // multi-pane.                                tmux: yes | conpty: NO (MVP)
  | 'paste-bracketed'    // sendText {bracketed} (paste-buffer -p).    tmux: yes | conpty: yes (DECSET 2004 tracked)
  | 'send-literal'       // sendKeys {literal} (send-keys -l --).      tmux: yes (argv) | conpty: yes (raw write)
  | 'session-info'       // getSessionInfo (created/pid/command).      tmux: yes | conpty: yes (currentCommand=null)
  | 'capture-join'       // capture {joinWrapped} (capture-pane -J).   tmux: yes | conpty: yes (plain content)
  | 'output-log'         // startOutputLog/stopOutputLog.              tmux: raw only (pipe-pane) | conpty: raw + rendered
  | 'watch-raw'          // watch {mode:'raw'} raw output bytes.       tmux: NO | conpty: yes (onData)
  | 'global-option'      // set/getGlobalOption (set-option -g).       tmux: yes | conpty: NO
  | 'list-panes'         // listPanes / getSessionOfPane.              tmux: yes | conpty: yes (1 pane/session)

/**
 * A logical session address. Backends translate this to their native target form
 * (tmux: `=ist--name:win.pane`; conpty: registry key). Concrete tmux-only concepts
 * (pane-id `%3`) are permitted via `pane: string` but should be avoided by callers.
 */
export interface SessionTarget {
  session: string
  window?: number
  pane?: number | string
}

export interface CaptureOptions {
  /** Scrollback lines to include (tmux `-S -N`). Omit for visible screen only. */
  lines?: number
  /** Preserve ANSI/VT escape codes (tmux `-e`). Default false → stripped. */
  ansi?: boolean
  /**
   * Join soft-wrapped lines (tmux `capture-pane -J`). Default false → unchanged. ConPtyBackend
   * joins the plain `content`; its `ansi` serialization keeps the emulator's row structure.
   */
  joinWrapped?: boolean
  /**
   * Reject instead of returning empty content when the capture fails (dead/missing session,
   * tmux error, timeout). Default false → unchanged: TmuxBackend returns `content: ''`.
   * true → TerminalSessionNotFoundError (session/pane gone), TerminalTimeoutError, or
   * TerminalCommandError (anything else). ConPtyBackend already rejects on a missing session by
   * default; with throwOnError the rejection is typed (TerminalSessionNotFoundError).
   */
  throwOnError?: boolean
  /** Per-call timeout (ms); overrides TmuxBackendOptions.timeoutMs. Omitted → backend default. */
  timeoutMs?: number
}

export interface ListSessionsOptions {
  /**
   * Default false → unchanged (every tmux error → `[]`). true → only "no server running"
   * (no tmux server / stale socket) is `[]`; any other failure rejects with a typed error
   * (TerminalCommandError — e.g. tmux binary missing, permission denied — or TerminalTimeoutError).
   */
  throwOnError?: boolean
  /** Per-call timeout (ms); overrides TmuxBackendOptions.timeoutMs. */
  timeoutMs?: number
}

/** One pane (tmux `list-panes` formats). ConPtyBackend: exactly one pane per session. */
export interface PaneInfo {
  /** tmux `#{pane_id}` (`%N`). ConPtyBackend: synthetic `conpty:<sessionName>`. */
  paneId: string
  /** tmux `#{pane_pid}` — the pane's root process. ConPtyBackend: supervisor pty pid. */
  panePid: number
  sessionName: string
  windowIndex: number
  paneIndex: number
  /** tmux `#{pane_active}`. ConPtyBackend: always true. */
  active: boolean
}

/** Error policy for pane queries (same rules as ListSessionsOptions). */
export interface PaneQueryOptions {
  /**
   * Default false → any failure is `[]` / `null`. true → "no server running" (tmux) / daemon not
   * reachable (conpty) is still `[]` / `null`; a missing target session in listPanes(t) is
   * TerminalSessionNotFoundError; anything else TerminalCommandError / TerminalTimeoutError.
   */
  throwOnError?: boolean
  timeoutMs?: number
}

/**
 * Per-session details (tmux `display-message` formats). A field the backend cannot know is an
 * explicit `null` — never guessed.
 */
export interface SessionDetails {
  /** Backend session name (prefix-resolved). */
  name: string
  /** Session creation time, ISO-8601 (tmux `#{session_created}`; conpty supervisor meta). */
  createdAt: string | null
  /** PID of the pane's root process (tmux `#{pane_pid}`; conpty pty root pid). */
  pid: number | null
  /**
   * Foreground command name (tmux `#{pane_current_command}`). ConPTY: always null — Windows has
   * no tty foreground process group to report.
   */
  currentCommand: string | null
}

/** Output-log format: 'raw' = pty bytes appended (tmux pipe-pane); 'rendered' = plain transcript. */
export type OutputLogFormat = 'raw' | 'rendered'

export interface OutputLogOptions {
  /** Default 'raw' (the only format tmux supports). */
  format?: OutputLogFormat
}

/**
 * watch() contract.
 *   mode 'screen' → callback receives the full rendered screen text whenever it changes (capture
 *                   polling every `intervalMs`, default 500). Both backends.
 *   mode 'raw'    → callback receives raw output chunks (VT bytes) as they are produced.
 *                   ConPtyBackend only; TmuxBackend throws Unsupported('watch-raw').
 *   omitted       → LEGACY per-backend default, kept byte-identical: TmuxBackend = 'screen',
 *                   ConPtyBackend = 'raw'. New code should pass `mode` explicitly.
 */
export interface WatchOptions {
  intervalMs?: number
  mode?: 'screen' | 'raw'
}

export interface CaptureResult {
  /** Screen text. ANSI stripped unless `ansi` requested. */
  content: string
  /** Raw ANSI-preserving content when `ansi` requested. */
  ansi?: string
  lineCount: number
  /** ISO timestamp of capture. */
  capturedAt: string
}

export interface SessionInfo {
  id: string
  name: string
  isActive: boolean
  pid?: number
  createdAt?: string
}

export interface CreateSessionOptions {
  /** Command to run in the new session (required — the backend spawns it). */
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  cols?: number
  rows?: number
  /**
   * Optional server-side log file (win32/ConPTY only). When set, the supervisor host tees the
   * session's rendered transcript to this path for its whole lifetime — so a detached session's
   * log persists after the creating client exits. TmuxBackend ignores it (Linux logs via
   * pipe-pane in the consumer). Additive/optional.
   */
  logFile?: string
  /**
   * Display title for the terminal tab (win32/ConPTY: the OSC-0 title, verbatim — the caller
   * formats it, e.g. a CLI badge + session name). Omitted → the session name. TmuxBackend ignores
   * it (tmux set-titles owns the tab title).
   */
  title?: string
}

export interface RenameSessionOptions {
  /** New display title (win32/ConPTY). Omitted → the new session name. TmuxBackend ignores it. */
  title?: string
}

export interface AttachInteractiveOptions {
  /** Tab title forced while attached (win32/ConPTY; caller-formatted, verbatim). Omitted → the session name. TmuxBackend ignores it. */
  title?: string
}

export interface SendKeysOptions {
  /** Append an Enter keypress after the input (emits a trailing bare `Enter` token). */
  enter?: boolean
  /**
   * Treat `keys` as a bare tmux key-name token (e.g. `Enter`, `Escape`, `C-c`) — emitted
   * UNQUOTED so tmux interprets it as a key press. Default false → `keys` is quoted as text.
   *
   * This mirrors the two legacy call shapes exactly:
   *   asKeyName:true  → `tmux send-keys -t <target> Enter`        (session-guard/sbot sendApproval)
   *   default         → `tmux send-keys -t <target> "hello" Enter` (sbot sendKeys enterAfter)
   */
  asKeyName?: boolean
  /**
   * Send `keys` as LITERAL text — never interpreted as a key name (tmux `send-keys -l -- <text>`).
   * TmuxBackend runs it as an ARGV (execFile, no shell), so quotes, `$()`, backticks and
   * backslashes reach the pane verbatim (no shell-injection path). With `enter`, a separate
   * `send-keys <target> Enter` follows (`-l` would type "Enter" literally). Mutually exclusive
   * with `asKeyName` (throws). ConPtyBackend: a non-keyName send is already a raw literal write.
   */
  literal?: boolean
}

export interface SendTextOptions {
  /**
   * Bracketed paste — tmux `paste-buffer -p`: the text is wrapped in ESC[200~ … ESC[201~ ONLY
   * when the app enabled bracketed-paste mode (DECSET 2004); otherwise a plain paste. Keeps a
   * multi-line message a single paste (no per-line submit). Default false → unchanged behavior.
   */
  bracketed?: boolean
}

export interface WatchHandle {
  stop(): void
}

/**
 * The DIP contract. Both TmuxBackend and ConPtyBackend implement this exact shape.
 */
export interface ITerminalBackend {
  readonly type: 'tmux' | 'conpty'
  readonly displayName: string

  /** Whether this backend can run in the current environment. */
  isAvailable(): Promise<boolean>

  /** STATIC capability declaration (not a fallback trigger). */
  supportsFeature(f: TerminalFeature): boolean
  /**
   * Declare required features up front (R-CAP): throws TerminalFeatureUnsupportedError whose
   * `missing` lists EVERY unsupported one (unknown names count as unsupported). Optional on the
   * interface so third-party/fake backends stay valid — prefer the standalone
   * `requireFeatures(backend, features)` export, which works on any backend. (≥0.4.0-beta.7)
   */
  requireFeatures?(features: readonly TerminalFeature[]): void

  // ---- state ----
  hasSession(t: SessionTarget): Promise<boolean>
  /** See ListSessionsOptions — default swallows every error to `[]` (legacy). */
  listSessions(opts?: ListSessionsOptions): Promise<SessionInfo[]>
  /**
   * Panes of one session (`t`) or of the whole server (no `t`, tmux `list-panes -a`). Optional
   * (added 0.4, tda/cli + smon-approval). tmux: one `list-panes` call with a TAB-separated
   * format (superset of the legacy `-F '#{pane_pid} #S'`). ConPTY: one pane per session.
   */
  listPanes?(t?: SessionTarget, opts?: PaneQueryOptions): Promise<PaneInfo[]>
  /**
   * The session owning `paneId` (tmux `display-message -p -t <paneId> '#S'`), or null when the
   * pane does not exist / no server. ConPTY: resolves its synthetic `conpty:<name>` ids.
   */
  getSessionOfPane?(paneId: string, opts?: PaneQueryOptions): Promise<string | null>
  /**
   * The session name the CURRENT process belongs to, or null if not in a backend session.
   * Backend-specific (SSOT — consumers must not branch on OS): TmuxBackend reads `$TMUX` /
   * `tmux display-message -p '#S'`; ConPtyBackend reads the `IST_SESSION_NAME` env marker that
   * the backend itself stamps into every session's environment at createSession.
   */
  getCurrentSession(): Promise<string | null>

  // ---- capture / streaming ----
  capture(t: SessionTarget, opts?: CaptureOptions): Promise<CaptureResult>
  /** See {@link WatchOptions} for the mode contract. `stop()` releases every resource it holds. */
  watch(t: SessionTarget, cb: (chunk: string) => void, opts?: WatchOptions): WatchHandle
  /**
   * Session details (tmux `display-message` formats), or null when the session does not exist.
   * Optional (added 0.4). Unknowable fields are explicit `null` (see SessionDetails).
   */
  getSessionInfo?(t: SessionTarget): Promise<SessionDetails | null>
  /**
   * Start a SERVER-OWNED output log on a live session — it outlives the calling process (tmux
   * `pipe-pane`; conpty supervisor host tee). Optional (added 0.4).
   *   TmuxBackend : format 'raw' only → `pipe-pane -t <t> 'cat >> <file>'` ('rendered' throws
   *                 Unsupported('output-log:rendered')). Replaces any existing pipe on the pane.
   *   ConPtyBackend: 'raw' (pty bytes) and 'rendered' (plain transcript + `.raw` companion).
   */
  startOutputLog?(t: SessionTarget, file: string, opts?: OutputLogOptions): Promise<void>
  /** Stop the output log started by startOutputLog (tmux: `pipe-pane -t <t> ''`). */
  stopOutputLog?(t: SessionTarget, opts?: OutputLogOptions): Promise<void>
  /**
   * Current pane dimensions, or null if unavailable. Optional (added M1 for the sbot
   * `display` surface). ConPtyBackend may implement this from its pty cols/rows in M2.
   */
  getPaneSize?(t: SessionTarget): Promise<{ width: number; height: number } | null>
  /**
   * The tmux pane id (`%N`) via `display-message -p "#{pane_id}"`. Optional (added for the
   * hook-utils / detector surface). When `t` is omitted, resolves the CURRENT pane
   * (`tmux display-message -p "#{pane_id}"` — byte-identical to hook-utils). ConPtyBackend has
   * no tmux pane-id concept → throws TerminalFeatureUnsupportedError.
   */
  getPaneId?(t?: SessionTarget): Promise<string>

  // ---- input ----
  sendKeys(t: SessionTarget, keys: string, opts?: SendKeysOptions): Promise<void>
  /** Special-char-safe text injection. Throws if unsupported. `opts.bracketed` → paste-buffer -p. */
  sendText(t: SessionTarget, text: string, opts?: SendTextOptions): Promise<void>

  // ---- lifecycle ----
  createSession(name: string, opts: CreateSessionOptions): Promise<SessionInfo>
  killSession(t: SessionTarget): Promise<void>
  setEnvironment(t: SessionTarget, env: Record<string, string>): Promise<void>
  /**
   * Rename a live session to `newName`. Optional (added M3b for loggable).
   * `newLogFile` (optional, win32/ConPTY only): after the consumer renamed the log directory, the
   * new absolute log path so the supervisor host retargets its server-side log tee. Ignored by
   * TmuxBackend (Linux logs via pipe-pane in the consumer).
   */
  renameSession?(t: SessionTarget, newName: string, newLogFile?: string, opts?: RenameSessionOptions): Promise<void>

  // ---- tmux-only (ConPtyBackend throws Unsupported) ----
  setOption?(t: SessionTarget, option: string, value: string): Promise<void>
  /**
   * Server-GLOBAL option: argv `set-option -g <option> <value>`. `value` is ONE argument passed
   * verbatim (no quoting / shellWords) — `$`, `#`, spaces stay literal (e.g. set-titles-string
   * `#S:#W - #{pane_current_command}`). Optional (added 0.4, terminal-display). ConPtyBackend
   * throws Unsupported('global-option').
   */
  setGlobalOption?(option: string, value: string): Promise<void>
  /** argv `show-option -g -v <option>` → stdout trimmed. Rejects when tmux fails (no server / unknown option). */
  getGlobalOption?(option: string): Promise<string>
  attachInteractive?(t: SessionTarget, opts?: AttachInteractiveOptions): Promise<void>
  /**
   * Rename a window (`rename-window -t <target> "<name>"`). Distinct from renameSession.
   * Optional (added for terminal-display / explogsession surface). The `name` is emitted
   * double-quoted verbatim (caller pre-escapes). ConPtyBackend has no window concept → throws.
   */
  renameWindow?(t: SessionTarget, name: string): Promise<void>
}

/**
 * Thrown when a backend is asked for a feature it statically does not support.
 * This is the "transparent gap" contract — no silent no-op.
 */
export class TerminalFeatureUnsupportedError extends Error {
  /** Every feature that is missing (requireFeatures lists all of them; single-feature throws: [feature]). */
  public readonly missing: readonly string[]
  constructor(
    public readonly backend: string,
    public readonly feature: TerminalFeature | string,
    missing?: readonly string[],
  ) {
    super(`[${backend}] feature not supported: ${feature}`)
    this.name = 'TerminalFeatureUnsupportedError'
    this.missing = missing ?? [feature]
  }
}

/**
 * An option object carried a key this backend version does not know (R-CAP): e.g. a newer
 * consumer's flag on an older backend. Thrown BEFORE anything runs, and regardless of
 * `throwOnError` — it is a call-contract violation, not a command failure. Keys whose value is
 * `undefined` request nothing and are ignored. (≥0.4.0-beta.7)
 */
export class TerminalInvalidOptionError extends Error {
  constructor(
    public readonly backend: string,
    /** Where the options were passed, e.g. 'TmuxBackend', 'capture', 'pickBackend.conpty'. */
    public readonly where: string,
    public readonly unknownKeys: readonly string[],
  ) {
    super(`[${backend}] ${where}: unknown option${unknownKeys.length > 1 ? 's' : ''} ${unknownKeys.map((k) => `'${k}'`).join(', ')}`)
    this.name = 'TerminalInvalidOptionError'
  }
}

/**
 * Thrown by a backend method that is planned but not yet implemented
 * (e.g. the ConPtyBackend stub prior to the M2 daemon).
 */
export class NotImplementedError extends Error {
  constructor(
    public readonly backend: string,
    public readonly method: string,
  ) {
    super(`[${backend}] not implemented yet: ${method}`)
    this.name = 'NotImplementedError'
  }
}

/**
 * A backend command failed (tmux non-zero exit, ENOENT, daemon error). Thrown only on opt-in
 * error paths (`throwOnError`) and by methods that always propagated errors.
 */
export class TerminalCommandError extends Error {
  constructor(
    public readonly backend: string,
    /** argv that failed (tmux) — empty for daemon ops. */
    public readonly command: string[],
    message: string,
    public readonly stderr: string = '',
    /** Process exit code, or a system code such as 'ENOENT'. */
    public readonly code?: number | string,
  ) {
    super(`[${backend}] ${command.length ? `${command.join(' ')}: ` : ''}${message}`)
    this.name = 'TerminalCommandError'
  }
}

/** The addressed session/pane does not exist (tmux "can't find session|window|pane"; conpty SessionNotFoundError). */
export class TerminalSessionNotFoundError extends TerminalCommandError {
  constructor(backend: string, public readonly session: string, command: string[] = [], stderr = '') {
    super(backend, command, `session not found: ${session}`, stderr)
    this.name = 'TerminalSessionNotFoundError'
  }
}

/** A backend call exceeded its timeout; the tmux child was killed (SIGKILL). */
export class TerminalTimeoutError extends TerminalCommandError {
  constructor(backend: string, command: string[], public readonly timeoutMs: number) {
    super(backend, command, `timed out after ${timeoutMs}ms`, '', 'ETIMEDOUT')
    this.name = 'TerminalTimeoutError'
  }
}
