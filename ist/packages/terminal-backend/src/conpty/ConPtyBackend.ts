/**
 * ConPtyBackend — the Windows backend (M2 implementation).
 *
 * Implements ITerminalBackend by driving a ConPTY supervisor (@ist/conpty-supervisor). Two
 * transports:
 *   - 'direct' : an in-process Supervisor (used for parity E2E and the devkit CLI).
 *   - 'daemon' : a PipeClient to a long-lived supervisor daemon (the real isesh path, where
 *                sessions must persist across client processes — PLAN §2.7).
 *
 * The supervisor module is loaded via a DYNAMIC import with a variable specifier, so:
 *   - Linux never loads it (pickBackend returns TmuxBackend; these methods never run), and
 *   - terminal-backend has NO build-time dependency on node-pty/xterm (kept in the supervisor
 *     package). This is the "node-pty is injected, not imported" seam (owner directive).
 *
 * Capability declaration (supportsFeature) mirrors PLAN §1: tmux-only surfaces are declared
 * false and their methods throw TerminalFeatureUnsupportedError — transparent gaps, no no-op.
 */

import { spawnDetachedOutsideJob } from './winLaunch.js'
import {
  ITerminalBackend,
  TerminalFeature,
  SessionTarget,
  CaptureOptions,
  CaptureResult,
  SessionInfo,
  CreateSessionOptions,
  RenameSessionOptions,
  AttachInteractiveOptions,
  SendKeysOptions,
  SendTextOptions,
  WatchHandle,
  WatchOptions,
  SessionDetails,
  OutputLogOptions,
  OutputLogFormat,
  ListSessionsOptions,
  PaneInfo,
  PaneQueryOptions,
  TerminalFeatureUnsupportedError,
  TerminalCommandError,
  TerminalSessionNotFoundError,
  TerminalTimeoutError,
} from '../interface.js'
import { resolveSupervisorPipe } from '../supervisorEnv.js' // pure, no native chain (D7)
import {
  ATTACH_INTERACTIVE_KEYS,
  CAPTURE_KEYS,
  CREATE_SESSION_KEYS,
  RENAME_SESSION_KEYS,
  LIST_SESSIONS_KEYS,
  OUTPUT_LOG_KEYS,
  PANE_QUERY_KEYS,
  SEND_KEYS_KEYS,
  SEND_TEXT_KEYS,
  WATCH_KEYS,
  assertFeatures,
  checkOptions,
} from '../options.js'

/** Static capability map (PLAN §1 table). */
const CONPTY_FEATURES: Record<TerminalFeature, boolean> = {
  create: true,
  'attach-external': false,
  'attach-interactive': true, // promoted: @ist/conpty-attach ConsoleAttachBridge (Phase 2b)
  'send-keys': true,
  capture: true,
  scrollback: true,
  stream: true,
  list: true,
  kill: true,
  'paste-buffer': false,
  'set-option': false,
  'set-environment': false, // live injection unsupported; create-time only (R6)
  rename: true, // supervisor registry-key rename (Phase 2)
  panes: false,
  'paste-bracketed': true, // supervisor ≥0.3.0 tracks DECSET 2004 (older daemon ignores the flag)
  'send-literal': true, // a non-keyName send is a raw write — already literal
  'session-info': true, // supervisor meta (createdAt/pid); currentCommand = null (no fg process group)
  'capture-join': true, // supervisor ≥0.3.0-beta.1 (plain content)
  'output-log': true, // supervisor ≥0.3.0-beta.1 logStart/logStop (raw + rendered)
  'watch-raw': true, // pty onData stream
  'global-option': false, // no tmux server-global options on ConPTY
  'list-panes': true, // one pane per session (synthetic `conpty:<name>` pane ids)
}

/** Synthetic pane-id prefix (ConPTY has no tmux `%N` pane ids). */
const CONPTY_PANE_PREFIX = 'conpty:'
/** connectDaemon failures = the ConPTY equivalent of tmux "no server running". */
const NO_DAEMON_RE = /ConPTY daemon (not reachable|did not become reachable)/
/** v1 ConPtyCore ConnectionLostError message (also survives a TerminalCommandError wrap). */
const LOST_RE = /connection to supervisor lost/

/**
 * True when `err` means "no supervisor daemon is reachable" — the ConPTY equivalent of tmux "no
 * server running": the legacy ConPtyBackend connect failures (raw, or wrapped in a
 * TerminalCommandError by `throwOnError`) and the v1 ConPtyCore `ServerUnavailableError`.
 * Callers can treat it as "not running yet" and simply retry later — the backend does not cache a
 * failed connection.
 */
export function isDaemonUnreachable(err: unknown): boolean {
  if (err == null) return false
  const e = err as { code?: unknown; message?: unknown }
  // A dropped connection to a LIVE daemon (v1 ConnectionLostError, a ServerUnavailable subclass)
  // is not "no daemon": the session may well exist behind a restarting router.
  if ((err as { name?: unknown }).name === 'ConnectionLostError' || LOST_RE.test(String(e.message ?? ''))) return false
  if (e.code === 'ServerUnavailable') return true
  return NO_DAEMON_RE.test(String(e.message ?? err))
}

// ---- minimal structural view of @ist/conpty-supervisor (avoids a build-time dep) ----

interface CaptureWire {
  content: string
  ansi?: string
  lineCount: number
  capturedAt: string
}
/** Supervisor SessionMeta (list() rows). */
interface MetaWire {
  name: string
  pid?: number
  createdAt?: string
  cols?: number
  rows?: number
}
type CaptureWireOpts = { lines?: number; ansi?: boolean; joinWrapped?: boolean }
interface SupervisorLike {
  create(name: string, opts: { command?: string; args?: string[]; cwd?: string; env?: Record<string, string>; cols?: number; rows?: number; logFile?: string; title?: string }): { pid: number }
  send(name: string, data: string, opts?: { enter?: boolean; asKeyName?: boolean }): void
  sendText(name: string, text: string, opts?: { bracketed?: boolean }): void
  capture(name: string, opts?: CaptureWireOpts): CaptureWire
  has(name: string): boolean
  list(): MetaWire[]
  kill(name: string): void
  rename(oldName: string, newName: string, logFile?: string, title?: string): void
  subscribe(name: string, sink: (chunk: string) => void): () => void
  startLog(name: string, file: string, format?: OutputLogFormat): void
  stopLog(name: string, format?: OutputLogFormat): void
  shutdown(): void
}
interface PipeClientLike {
  connect(): Promise<void>
  create(name: string, o?: { command?: string; args?: string[]; cwd?: string; env?: Record<string, string>; cols?: number; rows?: number; logFile?: string; title?: string }): Promise<{ pid: number }>
  send(name: string, data: string, o?: { enter?: boolean; asKeyName?: boolean }): Promise<void>
  sendText(name: string, text: string, o?: { bracketed?: boolean }): Promise<void>
  capture(name: string, o?: CaptureWireOpts): Promise<CaptureWire>
  has(name: string): Promise<boolean>
  list(): Promise<MetaWire[]>
  kill(name: string): Promise<void>
  rename(name: string, newName: string, logFile?: string, title?: string): Promise<void>
  /** ≥0.3.0-beta.1 resolves with an unsubscribe fn; older supervisors resolve void. */
  subscribe(name: string, onData: (chunk: string) => void, onExit?: (code: number) => void): Promise<(() => Promise<void>) | void>
  logStart(name: string, file: string, format?: OutputLogFormat): Promise<void>
  logStop(name: string, format?: OutputLogFormat): Promise<void>
  close(): void
}
interface SupervisorModule {
  Supervisor: new (opts?: { useConptyDll?: boolean }) => SupervisorLike
  PipeClient: new (opts?: { path?: string }) => PipeClientLike
}

/** Uniform async engine the backend maps onto (hides direct-vs-daemon transport). */
interface Engine {
  create(name: string, opts: CreateSessionOptions): Promise<{ pid: number }>
  send(name: string, data: string, opts?: { enter?: boolean; asKeyName?: boolean }): Promise<void>
  sendText(name: string, text: string, o?: { bracketed?: boolean }): Promise<void>
  capture(name: string, opts?: CaptureWireOpts): Promise<CaptureWire>
  has(name: string): Promise<boolean>
  list(): Promise<MetaWire[]>
  kill(name: string): Promise<void>
  rename(name: string, newName: string, logFile?: string, title?: string): Promise<void>
  /** Resolves with a disposer that fully releases the subscription (daemon: unsubscribe{subId}). */
  subscribe(name: string, sink: (chunk: string) => void): Promise<() => void>
  logStart(name: string, file: string, format?: OutputLogFormat): Promise<void>
  logStop(name: string, format?: OutputLogFormat): Promise<void>
  dispose(): void
}

export interface ConPtyBackendOptions {
  /** Transport. 'direct' = in-process Supervisor; 'daemon' = pipe client. Default 'daemon' (Q9). */
  mode?: 'direct' | 'daemon'
  /** Session-name prefix, mirrors TmuxBackend default for parity. Default 'ist--'. */
  prefix?: string
  /** Control-pipe path (daemon mode). Default: IST_SUPERVISOR_PIPE if set, else the supervisor's platform default. */
  pipePath?: string
  /** node-pty ConPTY DLL path toggle (direct mode). Default false (spike default). */
  useConptyDll?: boolean
  /** Module specifier for the supervisor package. Default '@ist/conpty-supervisor'. */
  supervisorModule?: string
  /** Module specifier for the attach bridge package. Default '@ist/conpty-attach'. */
  attachModule?: string
  /**
   * P1: if the control pipe has no daemon, auto-spawn a DETACHED supervisor daemon so sessions
   * persist across client-process exit and other processes (imessenger/smon) can attach. Default
   * true. Set false for tests that manage their own PipeServer.
   */
  autoStartDaemon?: boolean
}

/** Constructor key table (compile error if ConPtyBackendOptions grows without it). */
export const CONPTY_BACKEND_KEYS: Readonly<Record<keyof Required<ConPtyBackendOptions>, true>> = {
  mode: true,
  prefix: true,
  pipePath: true,
  useConptyDll: true,
  supervisorModule: true,
  attachModule: true,
  autoStartDaemon: true,
}

export class ConPtyBackend implements ITerminalBackend {
  readonly type = 'conpty' as const
  readonly displayName = 'ConPTY supervisor'

  private readonly mode: 'direct' | 'daemon'
  private readonly prefix: string
  private readonly pipePath?: string
  private readonly useConptyDll: boolean
  private readonly moduleSpec: string
  private readonly attachModule: string
  private engine?: Engine
  private enginePromise?: Promise<Engine>
  /** Create-time pane dimensions per resolved session name (Q8: getPaneSize source). */
  private readonly sizes = new Map<string, { width: number; height: number }>()
  private readonly autoStartDaemon: boolean

  constructor(opts: ConPtyBackendOptions = {}) {
    checkOptions('conpty', 'ConPtyBackend', opts, CONPTY_BACKEND_KEYS)
    // Q9 (owner): win32 default = 'daemon' — isesh sessions must persist across client
    // processes (PLAN §2.7). Tests/devkit opt into in-process 'direct' explicitly.
    this.mode = opts.mode ?? 'daemon'
    this.prefix = opts.prefix ?? 'ist--'
    // explicit > IST_SUPERVISOR_PIPE > supervisor default (the daemons read the same env).
    this.pipePath = resolveSupervisorPipe(opts.pipePath)
    this.useConptyDll = opts.useConptyDll ?? false
    this.moduleSpec = opts.supervisorModule ?? '@ist/conpty-supervisor'
    this.attachModule = opts.attachModule ?? '@ist/conpty-attach'
    this.autoStartDaemon = opts.autoStartDaemon ?? true
  }

  // ---- capability ----

  async isAvailable(): Promise<boolean> {
    if (process.platform !== 'win32') return false
    try {
      await this.getEngine()
      return true
    } catch {
      return false
    }
  }

  supportsFeature(f: TerminalFeature): boolean {
    // ALLOWLIST (R-CAP): own keys only — `CONPTY_FEATURES['constructor']` would otherwise be a
    // truthy prototype function; unlisted names are unsupported.
    return Object.prototype.hasOwnProperty.call(CONPTY_FEATURES, f) && CONPTY_FEATURES[f] === true
  }

  /** R-CAP: throw TerminalFeatureUnsupportedError listing every missing (or unknown) feature. */
  requireFeatures(features: readonly TerminalFeature[]): void {
    assertFeatures(this.displayName, (f) => this.supportsFeature(f), features)
  }

  // ---- name resolution (parity with TmuxBackend) ----

  private resolveName(session: string): string {
    if (!this.prefix) return session
    return session.startsWith(this.prefix) ? session : `${this.prefix}${session}`
  }

  // ---- engine bootstrap (lazy dynamic import) ----

  private async loadModule(): Promise<SupervisorModule> {
    const spec = this.moduleSpec
    return (await import(spec)) as unknown as SupervisorModule
  }

  private async getEngine(): Promise<Engine> {
    if (this.engine) return this.engine
    if (!this.enginePromise) {
      const p = this.buildEngine()
      this.enginePromise = p
      // A failed connect (no daemon yet, autoStartDaemon=false, spawn timeout) must not be cached:
      // the next call dials again so a supervisor started later is found.
      p.catch(() => {
        if (this.enginePromise === p) this.enginePromise = undefined
      })
    }
    const engine = await this.enginePromise
    this.engine = engine
    return engine
  }

  private async buildEngine(): Promise<Engine> {
    const mod = await this.loadModule()
    if (this.mode === 'daemon') {
      const client = await this.connectDaemon(mod)
      return {
        create: (n, o) => client.create(n, { command: o.command, args: o.args, cwd: o.cwd, env: o.env, cols: o.cols, rows: o.rows, logFile: o.logFile, title: o.title }),
        send: (n, d, o) => client.send(n, d, o),
        sendText: (n, t, o) => client.sendText(n, t, o),
        capture: (n, o) => client.capture(n, o),
        has: (n) => client.has(n),
        list: () => client.list(),
        kill: (n) => client.kill(n),
        rename: (n, nn, lf, t) => (t !== undefined ? client.rename(n, nn, lf, t) : client.rename(n, nn, lf)),
        subscribe: async (n, sink) => {
          // ≥0.3.0-beta.1: resolves with an unsubscribe fn → unsubscribe{subId} releases the
          // server (and router→host) subscription. Older supervisor: void → no-op (pre-fix leak).
          const off = await client.subscribe(n, sink)
          return () => {
            if (typeof off === 'function') void off().catch(() => {})
          }
        },
        logStart: (n, f, fmt) => client.logStart(n, f, fmt),
        logStop: (n, fmt) => client.logStop(n, fmt),
        dispose: () => client.close(),
      }
    }
    // direct mode
    const sup = new mod.Supervisor({ useConptyDll: this.useConptyDll })
    return {
      create: async (n, o) => sup.create(n, { command: o.command, args: o.args, cwd: o.cwd, env: o.env, cols: o.cols, rows: o.rows, logFile: o.logFile, title: o.title }),
      send: async (n, d, o) => sup.send(n, d, o),
      sendText: async (n, t, o) => sup.sendText(n, t, o),
      capture: async (n, o) => sup.capture(n, o),
      has: async (n) => sup.has(n),
      list: async () => sup.list(),
      kill: async (n) => sup.kill(n),
      rename: async (n, nn, lf, t) => sup.rename(n, nn, lf, t),
      subscribe: async (n, sink) => sup.subscribe(n, sink),
      logStart: async (n, f, fmt) => sup.startLog(n, f, fmt),
      logStop: async (n, fmt) => sup.stopLog(n, fmt),
      dispose: () => sup.shutdown(),
    }
  }

  /**
   * P1: connect to the daemon on the control pipe; if none is listening, auto-spawn a DETACHED
   * daemon (so it outlives this process) and retry until it binds. A fresh PipeClient per attempt
   * (connect is one-shot). Single-instance is enforced by the daemon: a second one fails to bind
   * the pipe and exits, so a spawn race is harmless.
   */
  private async connectDaemon(mod: SupervisorModule): Promise<PipeClientLike> {
    const tryConnect = async (): Promise<PipeClientLike> => {
      const c = new mod.PipeClient({ path: this.pipePath })
      await c.connect()
      return c
    }
    try {
      return await tryConnect()
    } catch {
      /* no daemon listening yet */
    }
    if (!this.autoStartDaemon) {
      throw new Error('ConPTY daemon not reachable and autoStartDaemon=false')
    }
    await this.spawnDaemon()
    const deadline = Date.now() + 10_000
    let lastErr: unknown
    while (Date.now() < deadline) {
      try {
        return await tryConnect()
      } catch (e) {
        lastErr = e
        await new Promise((r) => setTimeout(r, 150))
      }
    }
    throw new Error(
      `ConPTY daemon did not become reachable after spawn: ${(lastErr as Error)?.message ?? lastErr}`,
    )
  }

  /**
   * Spawn the supervisor control plane DETACHED (unref'd) so it persists after this process exits.
   *
   * R4 survivability: on **win32** we spawn the **watchdog-daemon**, which boots the **router** and
   * respawns it on crash. The router owns NO ptys — it spawns a detached per-session HOST process
   * each and persists the registry, so sessions survive both client-exit AND router death, and are
   * reattached on router restart (PoC method C+B). On non-win32 the original plain-daemon spawn is
   * kept BYTE-IDENTICAL (the Linux daemon path is unchanged / untouched by R4).
   */
  private async spawnDaemon(): Promise<void> {
    const { spawn } = await import('child_process')
    const { createRequire } = await import('module')
    const req = createRequire(import.meta.url)
    // win32 → watchdog→router survival chain; otherwise → the unchanged plain daemon.
    const entry = process.platform === 'win32' ? 'watchdog-daemon' : 'daemon'
    let daemonJs: string
    try {
      daemonJs = req.resolve(`${this.moduleSpec}/${entry}`)
    } catch {
      daemonJs = req.resolve(this.moduleSpec).replace(/index\.js$/, `${entry}.js`)
    }
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (this.pipePath) env.IST_SUPERVISOR_PIPE = this.pipePath
    if (this.useConptyDll) env.IST_SUPERVISOR_CONPTY_DLL = '1'
    // P2: on win32 start outside the caller's Job (SSH kill-on-close); elsewhere unchanged.
    await spawnDetachedOutsideJob(daemonJs, env, {
      nodeSpawn: (exe, args, e) => spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true, env: e }).unref(),
    })
  }

  private unsupported(feature: TerminalFeature): never {
    throw new TerminalFeatureUnsupportedError(this.displayName, feature)
  }

  // ---- state ----

  async hasSession(t: SessionTarget): Promise<boolean> {
    const e = await this.getEngine()
    return e.has(this.resolveName(t.session))
  }

  /**
   * Default: unchanged (daemon/engine errors propagate raw — there is no "no server" state to
   * swallow: the daemon is auto-started). throwOnError: errors are typed (TerminalCommandError /
   * TerminalTimeoutError). timeoutMs bounds the daemon round-trip.
   */
  async listSessions(opts?: ListSessionsOptions): Promise<SessionInfo[]> {
    checkOptions('conpty', 'listSessions', opts, LIST_SESSIONS_KEYS)
    try {
      const e = await this.getEngine()
      const sessions = await this.withTimeout(e.list(), opts?.timeoutMs, 'list')
      return sessions.map((s) => ({ id: s.name, name: s.name, isActive: true, pid: s.pid }))
    } catch (err) {
      if (opts?.throwOnError) throw this.typedError(err)
      throw err
    }
  }

  /** Race `p` against `ms` (undefined → no timeout). The daemon request is abandoned, not killed. */
  private async withTimeout<T>(p: Promise<T>, ms: number | undefined, op: string): Promise<T> {
    if (!ms) return p
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new TerminalTimeoutError(this.displayName, [op], ms)), ms)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Map a supervisor/daemon error to a typed error. */
  private typedError(err: unknown, session?: string): TerminalCommandError {
    if (err instanceof TerminalCommandError) return err
    const e = err as { name?: string; code?: string; message?: string }
    if (session !== undefined && (e.code === 'SessionNotFoundError' || e.name === 'SessionNotFoundError' || /session not found/.test(String(e.message)))) {
      return new TerminalSessionNotFoundError(this.displayName, session)
    }
    return new TerminalCommandError(this.displayName, [], String(e.message ?? err), '', e.code)
  }

  async getCurrentSession(): Promise<string | null> {
    // Backend-owned marker: createSession stamps IST_SESSION_NAME into every session's env, so a
    // process running inside a supervisor-born session inherits it. (No tmux/$TMUX on win32.)
    return process.env.IST_SESSION_NAME ?? null
  }

  // ---- capture / streaming ----

  async capture(t: SessionTarget, opts?: CaptureOptions): Promise<CaptureResult> {
    checkOptions('conpty', 'capture', opts, CAPTURE_KEYS)
    const e = await this.getEngine()
    // joinWrapped only sent when set (wire byte-identical otherwise).
    const wire: CaptureWireOpts = { lines: opts?.lines, ansi: opts?.ansi }
    if (opts?.joinWrapped) wire.joinWrapped = true
    const name = this.resolveName(t.session)
    let cap: CaptureWire
    try {
      cap = await this.withTimeout(e.capture(name, wire), opts?.timeoutMs, 'capture')
    } catch (err) {
      // Default: unchanged (ConPTY already rejects on a missing session, raw error).
      // throwOnError: typed — TerminalSessionNotFoundError / TerminalTimeoutError / TerminalCommandError.
      if (opts?.throwOnError) throw this.typedError(err, name)
      throw err
    }
    return {
      content: cap.content,
      ansi: opts?.ansi ? cap.ansi : undefined,
      lineCount: cap.lineCount,
      capturedAt: cap.capturedAt,
    }
  }

  /**
   * watch() — see WatchOptions. mode 'raw' (and the legacy default when `mode` is omitted) =
   * the pty onData stream; mode 'screen' = rendered-screen polling like TmuxBackend.
   * stop() fully releases the subscription — including one still being set up (race-safe) and,
   * in daemon mode, the server/router side (unsubscribe{subId}, supervisor ≥0.3.0-beta.1).
   */
  watch(t: SessionTarget, cb: (chunk: string) => void, opts?: WatchOptions): WatchHandle {
    checkOptions('conpty', 'watch', opts, WATCH_KEYS)
    if (opts?.mode === 'screen') return this.watchScreen(t, cb, opts.intervalMs ?? 500)
    const name = this.resolveName(t.session)
    let off: (() => void) | undefined
    let stopped = false
    void this.getEngine()
      .then(async (e) => {
        if (stopped) return
        const dispose = await e.subscribe(name, cb)
        if (stopped) dispose() // stop() raced the subscribe → release immediately
        else off = dispose
      })
      .catch(() => {
        /* session gone / daemon unreachable: nothing to release */
      })
    return {
      stop() {
        stopped = true
        off?.()
        off = undefined
      },
    }
  }

  /** Rendered-screen polling (emit the full screen when it changes) — TmuxBackend 'screen' parity. */
  private watchScreen(t: SessionTarget, cb: (chunk: string) => void, interval: number): WatchHandle {
    let last = ''
    let running = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      if (!running) return
      try {
        const { content } = await this.capture(t)
        if (running && content !== last) {
          last = content
          cb(content)
        }
      } catch {
        /* session gone: keep polling until stopped (tmux parity: capture errors → '') */
      }
      if (running) timer = setTimeout(tick, interval)
    }
    void tick()
    return {
      stop() {
        running = false
        if (timer) clearTimeout(timer)
      },
    }
  }

  /**
   * Session details from supervisor meta. currentCommand is always null on ConPTY (no tty
   * foreground process group). null when the session does not exist.
   */
  /**
   * One pane per supervisor session: paneId = synthetic `conpty:<name>`, panePid = pty root pid,
   * window/pane index 0, active true. Error policy = PaneQueryOptions (daemon unreachable = "no
   * server" → []; missing `t` with throwOnError → TerminalSessionNotFoundError).
   */
  async listPanes(t?: SessionTarget, opts?: PaneQueryOptions): Promise<PaneInfo[]> {
    checkOptions('conpty', 'listPanes', opts, PANE_QUERY_KEYS)
    const want = t ? this.resolveName(t.session) : undefined
    let metas: MetaWire[]
    try {
      const e = await this.getEngine()
      metas = await this.withTimeout(e.list(), opts?.timeoutMs, 'list')
    } catch (err) {
      if (!opts?.throwOnError || NO_DAEMON_RE.test(String((err as Error)?.message))) return []
      throw this.typedError(err)
    }
    const rows = want ? metas.filter((m) => m.name === want) : metas
    if (want && rows.length === 0 && opts?.throwOnError) {
      throw new TerminalSessionNotFoundError(this.displayName, want)
    }
    return rows.map((m) => ({
      paneId: `${CONPTY_PANE_PREFIX}${m.name}`,
      panePid: m.pid ?? 0,
      sessionName: m.name,
      windowIndex: 0,
      paneIndex: 0,
      active: true,
    }))
  }

  /**
   * Resolve a synthetic `conpty:<name>` pane id (from listPanes) to its session, or null when the
   * session is gone / the id is not one of ours (e.g. a tmux `%N` id) / daemon unreachable.
   */
  async getSessionOfPane(paneId: string, opts?: PaneQueryOptions): Promise<string | null> {
    checkOptions('conpty', 'getSessionOfPane', opts, PANE_QUERY_KEYS)
    if (!paneId.startsWith(CONPTY_PANE_PREFIX)) return null
    const name = paneId.slice(CONPTY_PANE_PREFIX.length)
    try {
      const e = await this.getEngine()
      return (await this.withTimeout(e.has(name), opts?.timeoutMs, 'has')) ? name : null
    } catch (err) {
      if (!opts?.throwOnError || NO_DAEMON_RE.test(String((err as Error)?.message))) return null
      throw this.typedError(err)
    }
  }

  async getSessionInfo(t: SessionTarget): Promise<SessionDetails | null> {
    const e = await this.getEngine()
    const name = this.resolveName(t.session)
    const meta = (await e.list()).find((m) => m.name === name)
    if (!meta) return null
    return {
      name,
      createdAt: meta.createdAt ?? null,
      pid: typeof meta.pid === 'number' && meta.pid > 0 ? meta.pid : null,
      currentCommand: null,
    }
  }

  /** Server-side output log (supervisor host tee): 'raw' (default) or 'rendered'. */
  async startOutputLog(t: SessionTarget, file: string, opts?: OutputLogOptions): Promise<void> {
    checkOptions('conpty', 'startOutputLog', opts, OUTPUT_LOG_KEYS)
    const e = await this.getEngine()
    await e.logStart(this.resolveName(t.session), file, opts?.format ?? 'raw')
  }

  /** Stop the output log. `format` omitted → stops both raw and rendered logs. */
  async stopOutputLog(t: SessionTarget, opts?: OutputLogOptions): Promise<void> {
    checkOptions('conpty', 'stopOutputLog', opts, OUTPUT_LOG_KEYS)
    const e = await this.getEngine()
    await e.logStop(this.resolveName(t.session), opts?.format)
  }

  // ---- input ----

  async sendKeys(t: SessionTarget, keys: string, opts?: SendKeysOptions): Promise<void> {
    checkOptions('conpty', 'sendKeys', opts, SEND_KEYS_KEYS)
    if (opts?.literal && opts.asKeyName) {
      throw new Error('sendKeys: `literal` and `asKeyName` are mutually exclusive')
    }
    const e = await this.getEngine()
    // literal → a raw write (asKeyName forced off): never key-name translated, no shell involved.
    const asKeyName = opts?.literal ? false : opts?.asKeyName
    await e.send(this.resolveName(t.session), keys, { enter: opts?.enter, asKeyName })
  }

  async sendText(t: SessionTarget, text: string, opts?: SendTextOptions): Promise<void> {
    checkOptions('conpty', 'sendText', opts, SEND_TEXT_KEYS)
    const e = await this.getEngine()
    // win32/ConPTY fidelity: a ConPTY cooked-input console treats only CR (\r) as a line
    // submission and SWALLOWS a bare LF (\n), so a raw multiline write collapses into one line.
    // Normalize every newline (\r\n or \n) to \r so each line boundary submits to the app —
    // reproducing tmux paste-buffer's observable multiline delivery (each line reaches the CLI).
    // Single-line / special-char messages contain no newline → this is a no-op for them.
    const normalized = text.replace(/\r\n|\n/g, '\r')
    // bracketed (tmux paste-buffer -p parity): the supervisor wraps the WHOLE normalized text in
    // ESC[200~ … ESC[201~ in ONE write iff the app enabled DECSET 2004 — so the per-line CRs above
    // stay inside one paste instead of submitting line-by-line. Omitted → wire byte-identical.
    await e.sendText(this.resolveName(t.session), normalized, opts?.bracketed ? { bracketed: true } : undefined)
  }

  // ---- lifecycle ----

  async createSession(name: string, opts: CreateSessionOptions): Promise<SessionInfo> {
    checkOptions('conpty', 'createSession', opts, CREATE_SESSION_KEYS)
    const e = await this.getEngine()
    const resolved = this.resolveName(name)
    // Env = the CLIENT's full environment (so the CLI keeps PATH etc. — the supervisor treats a
    // provided env as COMPLETE, not merged, and in daemon mode the daemon's env may differ) +
    // any create-time injections + the backend-owned IST_SESSION_NAME marker (the ConPTY
    // equivalent of tmux `#S`/`$TMUX`; getCurrentSession reads it). Consumer never sets it itself.
    const env = {
      ...(process.env as Record<string, string>),
      ...(opts.env ?? {}),
      IST_SESSION_NAME: resolved,
    }
    // cwd defaults to the CLIENT's cwd (tmux semantics). Unset, a daemon-mode supervisor spawns in
    // the router's cwd = the workspace of whichever session first started the router.
    const { pid } = await e.create(resolved, { ...opts, env, cwd: opts.cwd || process.cwd() })
    // Record create-time size (supervisor default 80x24) as the getPaneSize source (Q8).
    this.sizes.set(resolved, { width: opts.cols ?? 80, height: opts.rows ?? 24 })
    return { id: resolved, name: resolved, isActive: true, pid, createdAt: new Date().toISOString() }
  }

  /**
   * Q8: pane dimensions for a supervisor-born session. Best-effort — returns the size this
   * backend created the session with (supervisor lacks a live size() op). Returns null for
   * sessions not created through this backend instance (e.g. daemon sessions from another
   * client) and after kill. A future supervisor `size(name)` would make this live/accurate.
   */
  async getPaneSize(t: SessionTarget): Promise<{ width: number; height: number } | null> {
    return this.sizes.get(this.resolveName(t.session)) ?? null
  }

  async killSession(t: SessionTarget): Promise<void> {
    const e = await this.getEngine()
    const resolved = this.resolveName(t.session)
    await e.kill(resolved)
    this.sizes.delete(resolved)
  }

  async renameSession(t: SessionTarget, newName: string, newLogFile?: string, opts?: RenameSessionOptions): Promise<void> {
    checkOptions('conpty', 'renameSession', opts, RENAME_SESSION_KEYS)
    // Supervisor registry-key rename (Phase 2). Both names are prefix-resolved for parity.
    // newLogFile (residual②) is an absolute log path — NOT prefix-resolved — so the supervisor
    // host retargets its server-side log tee after the consumer renamed the log dir.
    const e = await this.getEngine()
    await e.rename(this.resolveName(t.session), this.resolveName(newName), newLogFile, opts?.title)
    const oldR = this.resolveName(t.session)
    const size = this.sizes.get(oldR)
    if (size) {
      this.sizes.delete(oldR)
      this.sizes.set(this.resolveName(newName), size)
    }
  }

  async setEnvironment(_t: SessionTarget, _env: Record<string, string>): Promise<void> {
    // Live env injection is not possible on a ConPTY session (create-time only, R6).
    this.unsupported('set-environment')
  }

  // ---- tmux-only (statically unsupported on ConPTY) ----

  async setOption(_t: SessionTarget, _option: string, _value: string): Promise<void> {
    this.unsupported('set-option')
  }

  async setGlobalOption(_option: string, _value: string): Promise<void> {
    this.unsupported('global-option')
  }

  async getGlobalOption(_option: string): Promise<string> {
    this.unsupported('global-option')
  }

  async attachInteractive(t: SessionTarget, opts?: AttachInteractiveOptions): Promise<void> {
    checkOptions('conpty', 'attachInteractive', opts, ATTACH_INTERACTIVE_KEYS)
    // Promotion of w4's ConsoleAttachBridge (@ist/conpty-attach). Its `attach()` connects a
    // DEDICATED PipeClient to the daemon (isolated from this backend's control client) and runs
    // the interactive bridge (raw console ⇄ pty) until the user detaches (Ctrl-]) or the session
    // exits. Consumer (loggable) already calls backend.attachInteractive() — zero consumer change.
    const mod = (await import(this.attachModule)) as unknown as {
      attach(opts: { name: string; pipePath?: string; title?: string }): Promise<unknown>
    }
    // title (caller-formatted, e.g. CLI badge + name) is relayed verbatim by the bridge (≥0.3).
    await mod.attach({ name: this.resolveName(t.session), pipePath: this.pipePath, ...(opts?.title !== undefined ? { title: opts.title } : {}) })
  }

  async getPaneId(_t?: SessionTarget): Promise<string> {
    // ConPTY has no tmux pane-id (`%N`) concept — transparent gap, no no-op.
    throw new TerminalFeatureUnsupportedError(this.displayName, 'pane-id')
  }

  async renameWindow(_t: SessionTarget, _name: string): Promise<void> {
    // ConPTY sessions have no window/pane multiplexing (panes = NO in MVP).
    throw new TerminalFeatureUnsupportedError(this.displayName, 'rename-window')
  }

  /** Release the in-process supervisor / daemon client (tests & CLI teardown). */
  async dispose(): Promise<void> {
    if (this.engine) this.engine.dispose()
    this.engine = undefined
    this.enginePromise = undefined
  }
}
