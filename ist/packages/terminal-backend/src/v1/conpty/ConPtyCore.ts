/**
 * v1 ConPTY core (interface-v1 §1, §1.7 "ConPTY daemon도 같다"). Drives @ist/conpty-supervisor
 * (daemon pipe or in-process Supervisor) behind the same TerminalBackend contract as TmuxCore.
 *
 * Capability = what the CONNECTED daemon declares in its `hello` handshake (supervisor ≥0.4.0,
 * protocol 1). A daemon without `hello` is protocol 0: every optional wire field (bracketed paste,
 * key names, joinWrapped, logs, create-time transcript, subscription release) counts as ABSENT and
 * the matching request fails with CapabilityUnsupported BEFORE it is sent — an old daemon never gets
 * the chance to silently drop a field (R-CAP, E2).
 *
 * The supervisor package is loaded with a variable-specifier dynamic import (no build-time dep on
 * node-pty/xterm; Linux never loads it unless a ConPtyCore is constructed and used).
 */
import { spawnDetachedOutsideJob } from '../../conpty/winLaunch.js'
import {
  CapabilityUnsupportedError,
  CommandFailedError,
  InvalidOptionError,
  ServerUnavailableError,
  SessionNotFoundError,
  TerminalError,
  TimeoutError,
  isSwallowable,
} from '../errors.js'
import {
  INTERFACE_VERSION,
  type AttachInteractiveOptions,
  type CallOptions,
  type RenameOptions,
  type Capabilities,
  type CapabilityPath,
  type CaptureOptions,
  type CaptureResult,
  type HasOptions,
  type InfoOptions,
  type LaunchSpec,
  type ListOptions,
  type PasteOptions,
  type ProcessIdentity,
  type SessionDetails,
  type StopTranscriptOptions,
  type TerminalBackend,
  type Timeouts,
  type TranscriptSpec,
  type WatchHandle,
  type WatchOptions,
} from '../types.js'
import {
  assertCapabilities,
  checkBool,
  checkEnum,
  checkKeyName,
  checkKeys,
  checkLaunchSpec,
  checkPositiveInt,
  checkTimeout,
  createNamer,
  resolveTimeouts,
  type KeyTable,
  type Namer,
} from '../validate.js'
import { PACKAGE_VERSION } from '../version.js'
import { envPath, fileExists, resolveWin32Argv } from './resolveCommand.js'
import { resolveSupervisorPipe } from '../../supervisorEnv.js'

const B = 'conpty'

// ---- wire view of @ist/conpty-supervisor (structural; no build-time dependency) ----

export interface HelloWire {
  protocol: number
  features: string[]
}
export interface CaptureWire {
  content: string
  ansi?: string
  lineCount: number
  capturedAt: string
}
export interface MetaWire {
  name: string
  pid?: number
  cwd?: string
  createdAt?: string
  cols?: number
  rows?: number
}
export interface CreateWire {
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  cols?: number
  rows?: number
  logFile?: string
  /** Caller-formatted OSC-0 tab title (supervisor ≥0.6 `create.title`; older ones ignore it). */
  title?: string
}

/** The async operations ConPtyCore needs — a PipeClient fits as-is; direct mode is adapted. */
export interface ConPtyWire {
  hello(): Promise<HelloWire>
  create(name: string, o: CreateWire): Promise<{ pid: number; meta?: unknown }>
  send(name: string, data: string, o?: { enter?: boolean; asKeyName?: boolean }): Promise<void>
  sendText(name: string, text: string, o?: { bracketed?: boolean }): Promise<void>
  capture(name: string, o?: { lines?: number; ansi?: boolean; joinWrapped?: boolean }): Promise<CaptureWire>
  has(name: string): Promise<boolean>
  list(): Promise<MetaWire[]>
  kill(name: string): Promise<void>
  rename(name: string, newName: string, logFile?: string, title?: string): Promise<void>
  /** Resolves with an unsubscribe fn (protocol ≥1 with subscribe.release). */
  subscribe(name: string, onData: (chunk: string) => void, onExit?: (code: number) => void): Promise<(() => Promise<void>) | void>
  logStart(name: string, file: string, format: 'raw' | 'rendered'): Promise<void>
  logStop(name: string, format?: 'raw' | 'rendered'): Promise<void>
  close(): void
  /** Optional (PipeClient): router shutdown. `scope` only when the daemon advertises `shutdown.scope`. */
  shutdown?(o?: { scope?: SupervisorShutdownScope }): Promise<unknown>
  /**
   * Optional: called once when the transport is gone (peer closed / socket error). A wire without
   * it is watched through its `socket` 'close' event when it has one (PipeClient ≤0.4.0-beta.0).
   */
  onClose?(cb: (err?: Error) => void): void
}

/** ConPTY extension `shutdownSupervisor` (W-A A3, D4). */
export type SupervisorShutdownScope = 'control' | 'all'
export interface ShutdownSupervisorOptions {
  /**
   * 'control' (default): the router restarts, sessions survive (upgrade). 'all': every session is
   * killed and the router + watchdog exit (needs daemon feature `shutdown.scope`).
   */
  scope?: SupervisorShutdownScope
  timeoutMs?: number
}
export interface ShutdownSupervisorResult {
  scope: SupervisorShutdownScope
  /** false = no supervisor was running (nothing was started, nothing was done). */
  running: boolean
  /** scope 'all': logical names of the sessions that were killed (in this namespace). */
  killed?: string[]
  /** scope 'all': number of killed sessions in OTHER namespaces (the supervisor is shared). */
  killedOther?: number
}

/**
 * The connection to the supervisor dropped while (or before) this call was in flight (W-A A1). It is
 * a ServerUnavailable to consumers, but internally it is NOT "no daemon": has/list/info must not
 * answer false/[]/not-found for it — the session may well exist behind a restarting router.
 */
class ConnectionLostError extends ServerUnavailableError {
  /** false when WE ended the wire (dispose): a retry would just dial again. */
  retryable = true
}

interface LossState {
  lost: boolean
  promise: Promise<never>
  reject(e: Error): void
  listeners: Set<(e: Error) => void>
}

/** Socket-level failures of an established wire (as opposed to daemon-side errors). 'ConnectionClosed' = supervisor ≥0.4 PipeClient rejecting in-flight requests on a lost connection (before its onClose fires). */
const TRANSPORT_CODES = new Set(['ConnectionClosed', 'EPIPE', 'ECONNRESET', 'ECONNABORTED', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END', 'ERR_SOCKET_CLOSED'])
function isTransportError(e: unknown): boolean {
  const err = e as { code?: string; message?: string }
  if (err?.code && TRANSPORT_CODES.has(err.code)) return true
  return /PipeClient not connected|write after end|socket (?:has been )?(?:ended|closed|destroyed)/i.test(String(err?.message ?? ''))
}

/** After a drop, how long to keep re-dialing before auto-starting a daemon (the watchdog respawns the router in ~1s). */
const RECONNECT_GRACE_MS = 3_000
const RECENT_LOSS_MS = 10_000

interface SupervisorModule {
  PipeClient: new (opts?: { path?: string }) => Omit<ConPtyWire, 'hello'> & { connect(): Promise<void>; hello?: () => Promise<HelloWire> }
  Supervisor: new (opts?: { useConptyDll?: boolean }) => {
    create(name: string, o: CreateWire): { pid: number }
    send(name: string, data: string, o?: { enter?: boolean; asKeyName?: boolean }): void
    sendText(name: string, text: string, o?: { bracketed?: boolean }): void
    capture(name: string, o?: { lines?: number; ansi?: boolean; joinWrapped?: boolean }): CaptureWire
    has(name: string): boolean
    list(): MetaWire[]
    kill(name: string): void
    rename(name: string, newName: string, logFile?: string, title?: string): void
    subscribe(name: string, sink: (chunk: string) => void): () => void
    startLog(name: string, file: string, format?: 'raw' | 'rendered'): void
    stopLog(name: string, format?: 'raw' | 'rendered'): void
    shutdown(): void
  }
  PROTOCOL_VERSION?: number
  PROTOCOL_FEATURES?: readonly string[]
}

export interface ConPtyCoreOptions {
  /** Session-name namespace. Default 'ist--'. */
  namespace?: string
  /** Default timeouts per call class (positive ms). Default 5000/5000/15000. */
  timeouts?: Partial<Timeouts>
  /** 'daemon' (default — sessions outlive this process) or 'direct' (in-process Supervisor). */
  mode?: 'daemon' | 'direct'
  /** Control pipe path (daemon mode). Default: IST_SUPERVISOR_PIPE if set, else the supervisor's platform default. */
  pipePath?: string
  /** Spawn a detached daemon when none is listening (daemon mode). Default true. */
  autoStartDaemon?: boolean
  /** Supervisor module specifier. Default '@ist/conpty-supervisor'. */
  supervisorModule?: string
  /** Attach-bridge module specifier. Default '@ist/conpty-attach'. */
  attachModule?: string
  /** node-pty ConPTY DLL toggle (direct mode / spawned daemon). Default false. */
  useConptyDll?: boolean
  /** Test-only transport seam: replaces the supervisor module entirely (no daemon is started). */
  transport?: () => Promise<ConPtyWire>
}

export const CONPTY_CORE_KEYS: KeyTable<ConPtyCoreOptions> = {
  namespace: true,
  timeouts: true,
  mode: true,
  pipePath: true,
  autoStartDaemon: true,
  supervisorModule: true,
  attachModule: true,
  useConptyDll: true,
  transport: true,
}
const CALL_KEYS: KeyTable<CallOptions> = { timeoutMs: true }
const CAPTURE_KEYS: KeyTable<CaptureOptions> = { timeoutMs: true, history: true, ansi: true, joinWrapped: true, onError: true }
const LIST_KEYS: KeyTable<ListOptions> = { timeoutMs: true, onError: true }
const HAS_KEYS: KeyTable<HasOptions> = { timeoutMs: true, onError: true }
const INFO_KEYS: KeyTable<InfoOptions> = { timeoutMs: true, onError: true }
const RENAME_KEYS: KeyTable<RenameOptions> = { timeoutMs: true, title: true }
const ATTACH_KEYS: KeyTable<AttachInteractiveOptions> = { title: true }
const PASTE_KEYS: KeyTable<PasteOptions> = { timeoutMs: true, submit: true }
const WATCH_KEYS: KeyTable<WatchOptions> = { mode: true, intervalMs: true, onError: true }
const STOP_TRANSCRIPT_KEYS: KeyTable<StopTranscriptOptions> = { timeoutMs: true, format: true }
const TRANSCRIPT_KEYS: KeyTable<TranscriptSpec> = { file: true, format: true }

/** hello feature → the capability it unlocks (anything not listed here is static). */
const FEATURE = {
  bracketed: 'sendText.bracketed',
  keyName: 'send.keyName',
  joinWrapped: 'capture.joinWrapped',
  ansiLines: 'capture.ansiLines',
  logRaw: 'log.raw',
  logRendered: 'log.rendered',
  createLog: 'create.logFile',
  release: 'subscribe.release',
  shutdownScope: 'shutdown.scope',
} as const
const SHUTDOWN_KEYS: KeyTable<ShutdownSupervisorOptions> = { timeoutMs: true, scope: true }

const PROTOCOL0: HelloWire = Object.freeze({ protocol: 0, features: [] }) as HelloWire

export class ConPtyCore implements TerminalBackend {
  readonly type = 'conpty' as const
  readonly interfaceVersion = INTERFACE_VERSION

  private readonly namer: Namer
  private readonly timeouts: Timeouts
  private readonly opts: Required<Omit<ConPtyCoreOptions, 'namespace' | 'timeouts' | 'pipePath' | 'transport'>> & Pick<ConPtyCoreOptions, 'pipePath' | 'transport'>
  private wire?: ConPtyWire
  private connecting?: Promise<ConPtyWire>
  private helloInfo: HelloWire = PROTOCOL0
  private features: ReadonlySet<string> = new Set()
  private readonly losses = new WeakMap<ConPtyWire, LossState>()
  private lostAt = 0

  constructor(opts: ConPtyCoreOptions = {}) {
    checkKeys(B, 'ConPtyCore', opts, CONPTY_CORE_KEYS)
    checkEnum(B, 'ConPtyCore', 'mode', opts.mode, ['daemon', 'direct'])
    checkBool(B, 'ConPtyCore', 'autoStartDaemon', opts.autoStartDaemon)
    checkBool(B, 'ConPtyCore', 'useConptyDll', opts.useConptyDll)
    for (const k of ['pipePath', 'supervisorModule', 'attachModule'] as const) {
      if (opts[k] !== undefined && (typeof opts[k] !== 'string' || !opts[k])) throw new InvalidOptionError(B, 'ConPtyCore', [k], 'must be a non-empty string —')
    }
    if (opts.transport !== undefined && typeof opts.transport !== 'function') throw new InvalidOptionError(B, 'ConPtyCore', ['transport'], 'must be a function —')
    this.namer = createNamer(B, opts.namespace ?? 'ist--')
    this.timeouts = resolveTimeouts(B, opts.timeouts)
    this.opts = {
      mode: opts.mode ?? 'daemon',
      autoStartDaemon: opts.autoStartDaemon ?? true,
      supervisorModule: opts.supervisorModule ?? '@ist/conpty-supervisor',
      attachModule: opts.attachModule ?? '@ist/conpty-attach',
      useConptyDll: opts.useConptyDll ?? false,
      // explicit > IST_SUPERVISOR_PIPE > supervisor default (the daemons read the same env).
      pipePath: resolveSupervisorPipe(opts.pipePath),
      transport: opts.transport,
    }
  }

  /** Package version + the connected daemon's protocol (reported in CapabilityUnsupported). */
  get version(): string {
    return `${PACKAGE_VERSION} (supervisor protocol ${this.wire ? this.helloInfo.protocol : 'not connected'})`
  }

  /** The handshake result (protocol 0 / no features until connect()). */
  get hello(): Readonly<HelloWire> {
    return this.helloInfo
  }

  // ---- capabilities (from hello; fail-closed before connect) ----

  capabilities(): Capabilities {
    const f = (x: string) => this.features.has(x)
    return {
      interactiveAttach: true,
      input: { bracketedPaste: f(FEATURE.bracketed), keyNames: f(FEATURE.keyName) },
      capture: { ansi: true, joinWrapped: f(FEATURE.joinWrapped), history: true },
      // raw = pty stream; without subscription release a stopped watch leaks server-side → not offered.
      watch: { screen: true, raw: f(FEATURE.release) },
      // atCreate.raw: create-time logFile is the rendered transcript; a raw tap after create would
      // lose the first output (tmux chains it in one invocation) → not offered.
      transcript: { raw: f(FEATURE.logRaw), rendered: f(FEATURE.logRendered), atCreate: { raw: false, rendered: f(FEATURE.createLog) } },
      session: { rename: true },
      // Decision 4: Windows process-ancestry walk is win-integration W-A; until then null (fail-closed).
      identity: { processTree: false },
    }
  }

  requireCapabilities(caps: readonly CapabilityPath[]): void {
    assertCapabilities(B, this.version, this.capabilities(), caps)
  }

  /** A wire feature with no CapabilityPath of its own (e.g. ansi + history needs capture.ansiLines). */
  private requireFeature(feature: string): void {
    if (!this.features.has(feature)) throw new CapabilityUnsupportedError(B, [`daemon:${feature}`], this.version)
  }

  // ---- connection + hello ----

  /** Connect (auto-starting the daemon when allowed) and run the hello handshake. Idempotent. */
  async connect(opts?: CallOptions): Promise<Readonly<HelloWire>> {
    checkKeys(B, 'connect', opts, CALL_KEYS)
    await this.engine(this.timeout('lifecycle', 'connect', opts))
    return this.helloInfo
  }

  /** `autoStart` false: never spawn a daemon for this connection (shutdownSupervisor). */
  private async engine(timeoutMs: number, autoStart = true): Promise<ConPtyWire> {
    if (this.wire) return this.wire
    if (!this.connecting) {
      this.connecting = (async () => {
        const w = await this.openWire(autoStart)
        let h: HelloWire
        try {
          h = await w.hello()
        } catch (e) {
          w.close()
          throw e
        }
        this.helloInfo = {
          protocol: typeof h?.protocol === 'number' ? h.protocol : 0,
          features: Array.isArray(h?.features) ? h.features.filter((x) => typeof x === 'string') : [],
        }
        this.features = new Set(this.helloInfo.protocol >= 1 ? this.helloInfo.features : [])
        this.wire = w
        this.armLoss(w)
        return w
      })()
      this.connecting.catch(() => {
        this.connecting = undefined // allow a later retry
      })
    }
    return await this.race(this.connecting, timeoutMs, 'connect')
  }

  private async openWire(autoStart = true): Promise<ConPtyWire> {
    if (this.opts.transport) return await this.opts.transport()
    const spec = this.opts.supervisorModule
    let mod: SupervisorModule
    try {
      mod = (await import(spec)) as unknown as SupervisorModule
    } catch (e) {
      throw new ServerUnavailableError(B, `supervisor module ${spec} not loadable: ${(e as Error)?.message ?? e}`)
    }
    if (this.opts.mode === 'direct') return directWire(mod, this.opts.useConptyDll)
    return await this.connectDaemon(mod, autoStart)
  }

  private async connectDaemon(mod: SupervisorModule, autoStart = true): Promise<ConPtyWire> {
    const once = async (): Promise<ConPtyWire> => {
      const c = new mod.PipeClient({ path: this.opts.pipePath })
      await c.connect()
      // A pre-0.4 supervisor CLIENT has no hello(): protocol 0 (fail-closed).
      if (typeof c.hello !== 'function') Object.assign(c, { hello: async () => PROTOCOL0 })
      return c as unknown as ConPtyWire
    }
    try {
      return await once()
    } catch {
      /* no daemon listening yet */
    }
    // Right after a drop the watchdog is usually respawning the router: re-dial for a short grace
    // period instead of spawning a second watchdog (W-A §2.1).
    if (Date.now() - this.lostAt < RECENT_LOSS_MS) {
      const graceEnd = Date.now() + RECONNECT_GRACE_MS
      while (Date.now() < graceEnd) {
        await new Promise((r) => setTimeout(r, 150))
        try {
          return await once()
        } catch {
          /* still down */
        }
      }
    }
    if (!this.opts.autoStartDaemon || !autoStart) throw new ServerUnavailableError(B, `daemon not reachable (${autoStart ? 'autoStartDaemon=false' : 'not auto-started for this call'})`)
    await this.spawnDaemon()
    const deadline = Date.now() + 10_000
    let last: unknown
    while (Date.now() < deadline) {
      try {
        return await once()
      } catch (e) {
        last = e
        await new Promise((r) => setTimeout(r, 150))
      }
    }
    throw new ServerUnavailableError(B, `daemon did not become reachable after spawn: ${(last as Error)?.message ?? last}`)
  }

  /** Same control-plane spawn as the 0.4 ConPtyBackend (win32: watchdog→router; else plain daemon). */
  private async spawnDaemon(): Promise<void> {
    const { spawn } = await import('child_process')
    const { createRequire } = await import('module')
    const req = createRequire(import.meta.url)
    const entry = process.platform === 'win32' ? 'watchdog-daemon' : 'daemon'
    let js: string
    try {
      js = req.resolve(`${this.opts.supervisorModule}/${entry}`)
    } catch {
      js = req.resolve(this.opts.supervisorModule).replace(/index\.js$/, `${entry}.js`)
    }
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (this.opts.pipePath) env.IST_SUPERVISOR_PIPE = this.opts.pipePath
    if (this.opts.useConptyDll) env.IST_SUPERVISOR_CONPTY_DLL = '1'
    // P2: on win32 start outside the caller's Job (SSH kill-on-close); elsewhere a plain detached spawn.
    await spawnDetachedOutsideJob(js, env, {
      nodeSpawn: (exe, args, e) => spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true, env: e }).unref(),
    })
  }

  // ---- execution helpers ----

  private timeout(kind: keyof Timeouts, where: string, opts?: CallOptions): number {
    checkTimeout(B, where, 'timeoutMs', opts?.timeoutMs)
    return opts?.timeoutMs ?? this.timeouts[kind]
  }

  private async race<T>(p: Promise<T>, ms: number, op: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new TimeoutError(B, op, ms)), ms)))])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Connect, run one daemon op under the timeout, map failures to typed errors.
   * A dropped connection ends the call at once (ConnectionLostError) and forgets the wire, so the
   * next call reconnects + re-runs hello. `idempotent` read-only ops retry ONCE on a fresh wire
   * within the same timeout; input/lifecycle ops are never resent (a paste could land twice).
   */
  private async op<T>(op: string, ms: number, fn: (w: ConPtyWire) => Promise<T>, session?: string, idempotent = false): Promise<T> {
    const start = Date.now()
    const left = () => Math.max(1, ms - (Date.now() - start))
    try {
      for (let attempt = 0; ; attempt++) {
        const w = await this.engine(left())
        try {
          return await this.race(this.guard(w, fn(w)), left(), op)
        } catch (e) {
          const lost = this.asLoss(w, e)
          if (lost && lost.retryable && idempotent && attempt === 0 && Date.now() - start < ms) continue
          throw lost ?? e
        }
      }
    } catch (e) {
      throw this.classify(e, op, session)
    }
  }

  // ---- connection loss (W-A A1) ----

  /** Watch an established wire for its transport going away. */
  private armLoss(w: ConPtyWire): void {
    let reject!: (e: Error) => void
    const promise = new Promise<never>((_, rj) => (reject = rj))
    promise.catch(() => {}) // observed only through guard()
    this.losses.set(w, { lost: false, promise, reject, listeners: new Set() })
    const gone = (err?: unknown) => this.lose(w, err)
    if (typeof w.onClose === 'function') {
      w.onClose(gone)
      return
    }
    // PipeClient ≤0.4.0-beta.0 exposes no close signal; its socket does (structural, best-effort).
    const s = (w as unknown as { socket?: { on?: Function; once?: Function } }).socket
    if (s && typeof s.once === 'function' && typeof s.on === 'function') {
      s.on('error', () => {}) // a post-connect socket error must not crash the consumer process
      s.once('close', () => gone())
    }
  }

  /** Mark `w` lost: fail its in-flight calls/watches and, if it is the current wire, forget it. */
  private lose(w: ConPtyWire, err?: unknown, remote = true): void {
    const st = this.losses.get(w)
    if (!st || st.lost) return
    st.lost = true
    const e = new ConnectionLostError(B, `connection to supervisor lost${err ? `: ${(err as Error)?.message ?? err}` : ''}`)
    e.retryable = remote
    st.reject(e)
    for (const l of st.listeners) {
      try {
        l(e)
      } catch {
        /* a listener must not break the others */
      }
    }
    st.listeners.clear()
    if (this.wire === w) {
      this.wire = undefined
      this.connecting = undefined
      this.helloInfo = PROTOCOL0
      this.features = new Set()
      if (remote) this.lostAt = Date.now()
    }
    try {
      w.close()
    } catch {
      /* already closed */
    }
  }

  /** `p`, but rejected with ConnectionLostError as soon as `w` is lost. */
  private guard<T>(w: ConPtyWire, p: Promise<T>): Promise<T> {
    const st = this.losses.get(w)
    return st ? Promise.race([p, st.promise]) : p
  }

  /** The loss error for `e` on `w` (marking `w` lost on a transport failure), or null. */
  private asLoss(w: ConPtyWire, e: unknown): ConnectionLostError | null {
    if (e instanceof ConnectionLostError) return e
    if (!isTransportError(e)) return null
    this.lose(w, e)
    return new ConnectionLostError(B, `connection to supervisor lost: ${(e as Error)?.message ?? e}`)
  }

  /** Run `cb` when `w` is lost; returns a disposer. A wire without loss tracking never calls it. */
  private onLoss(w: ConPtyWire, cb: (e: Error) => void): () => void {
    const st = this.losses.get(w)
    if (!st) return () => {}
    if (st.lost) {
      cb(new ConnectionLostError(B, 'connection to supervisor lost'))
      return () => {}
    }
    st.listeners.add(cb)
    return () => st.listeners.delete(cb)
  }

  private classify(e: unknown, op: string, session?: string): TerminalError {
    if (e instanceof TerminalError) return e
    const err = e as { name?: string; code?: string; message?: string }
    const msg = String(err?.message ?? e)
    // conpty-attach ≥0.2 `SessionExited`: the session ended before the attach came up — it is gone.
    if (session !== undefined && (err?.code === 'SessionNotFoundError' || err?.name === 'SessionNotFoundError' || err?.code === 'SessionExited' || /session not found/i.test(msg))) {
      return new SessionNotFoundError(B, session)
    }
    if (err?.code === 'UnknownKeyNameError') return new InvalidOptionError(B, 'pressKeys', [msg], 'daemon rejected key name —')
    return new CommandFailedError(B, [], `${op}: ${msg}`, '', err?.code)
  }

  private details(m: MetaWire): SessionDetails | null {
    const logical = this.namer.fromBackend(m.name)
    if (logical === null) return null
    const pos = (n: unknown) => (typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null)
    const cols = pos(m.cols)
    const rows = pos(m.rows)
    return {
      name: logical,
      createdAt: typeof m.createdAt === 'string' ? m.createdAt : null,
      pid: pos(m.pid),
      cwd: typeof m.cwd === 'string' && m.cwd ? m.cwd : null,
      currentCommand: null, // no tty foreground process group on ConPTY
      size: cols && rows ? { cols, rows } : null,
      paneCount: 1,
    }
  }

  // ---- lifecycle ----

  async createSession(name: string, spec: LaunchSpec, opts?: CallOptions): Promise<SessionDetails> {
    const where = 'createSession'
    checkKeys(B, where, opts, CALL_KEYS)
    checkLaunchSpec(B, where, spec)
    const ms = this.timeout('lifecycle', where, opts)
    const full = this.namer.toBackend(name)
    await this.engine(ms).catch((e) => {
      throw this.classify(e, where)
    })
    // R-CAP: decided from the CONNECTED daemon, before the session exists.
    if (spec.transcript) this.requireCapabilities([`transcript.atCreate.${spec.transcript.format}`])
    // The supervisor treats env as COMPLETE: client env, then LaunchSpec.env, then the backend marker.
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v
    Object.assign(env, spec.env ?? {}, { IST_SESSION_NAME: full })
    // Resolve with the same env (PATH) the program is spawned with (w-a-design §1.1).
    const launch = process.platform === 'win32'
      ? await resolveWin32Argv(spec.argv, { path: envPath(env), comspec: env.ComSpec ?? process.env.ComSpec, exists: fileExists })
      : { command: spec.argv[0], args: spec.argv.slice(1) }
    // cwd defaults to the CLIENT's cwd — the tmux meaning (a new session inherits the caller's
    // directory). Leaving it unset let the supervisor spawn in ITS cwd: the per-session host
    // inherits the router's cwd, i.e. the workspace of whichever session started the router.
    const cwd = spec.cwd || process.cwd()
    const wire: CreateWire = { command: launch.command, args: launch.args, env, cwd }
    if (spec.size) Object.assign(wire, { cols: spec.size.cols, rows: spec.size.rows })
    if (spec.transcript) wire.logFile = spec.transcript.file
    if (spec.title !== undefined) wire.title = spec.title
    const r = await this.op(where, ms, (w) => w.create(full, wire))
    const meta = r?.meta && typeof r.meta === 'object' ? (r.meta as MetaWire) : undefined
    return (
      this.details({ cols: spec.size?.cols ?? 80, rows: spec.size?.rows ?? 24, cwd, ...(meta ?? {}), name: full, pid: meta?.pid ?? r?.pid }) ?? {
        name,
        createdAt: null,
        pid: null,
        cwd: null,
        currentCommand: null,
        size: null,
        paneCount: 1,
      }
    )
  }

  async killSession(name: string, opts?: CallOptions): Promise<void> {
    checkKeys(B, 'killSession', opts, CALL_KEYS)
    const ms = this.timeout('lifecycle', 'killSession', opts)
    const full = this.namer.toBackend(name)
    await this.op('kill', ms, (w) => w.kill(full), name)
  }

  async hasSession(name: string, opts?: HasOptions): Promise<boolean> {
    checkKeys(B, 'hasSession', opts, HAS_KEYS)
    checkEnum(B, 'hasSession', 'onError', opts?.onError, ['false'])
    const ms = this.timeout('query', 'hasSession', opts)
    const full = this.namer.toBackend(name)
    try {
      const r = await this.op('has', ms, (w) => w.has(full), name, true)
      if (typeof r !== 'boolean') throw new CommandFailedError(B, [], `has: unexpected reply ${JSON.stringify(r)}`)
      return r
    } catch (e) {
      // no daemon → the session cannot exist. A LOST connection is not "no daemon" (G7): throw.
      if (e instanceof ServerUnavailableError && !(e instanceof ConnectionLostError)) return false
      if (opts?.onError === 'false' && isSwallowable(e)) return false
      throw e
    }
  }

  async listSessions(opts?: ListOptions): Promise<SessionDetails[]> {
    checkKeys(B, 'listSessions', opts, LIST_KEYS)
    checkEnum(B, 'listSessions', 'onError', opts?.onError, ['empty'])
    const ms = this.timeout('query', 'listSessions', opts)
    try {
      const rows = await this.op('list', ms, (w) => w.list(), undefined, true)
      if (!Array.isArray(rows)) throw new CommandFailedError(B, [], 'list: unexpected reply')
      return rows.map((m) => this.details(m)).filter((d): d is SessionDetails => d !== null)
    } catch (e) {
      // no daemon = 0 sessions; a lost connection is not (it would hide live sessions).
      if (e instanceof ServerUnavailableError && !(e instanceof ConnectionLostError)) return []
      if (opts?.onError === 'empty' && isSwallowable(e)) return []
      throw e
    }
  }

  async renameSession(name: string, newName: string, opts?: RenameOptions): Promise<void> {
    checkKeys(B, 'renameSession', opts, RENAME_KEYS)
    if (opts?.title !== undefined && typeof opts.title !== 'string') throw new InvalidOptionError(B, 'renameSession', ['title'], 'must be a string —')
    const ms = this.timeout('lifecycle', 'renameSession', opts)
    const from = this.namer.toBackend(name)
    const to = this.namer.toBackend(newName)
    const title = opts?.title
    await this.op('rename', ms, (w) => (title !== undefined ? w.rename(from, to, undefined, title) : w.rename(from, to)), name)
  }

  async getSessionInfo(name: string, opts?: InfoOptions): Promise<SessionDetails | null> {
    checkKeys(B, 'getSessionInfo', opts, INFO_KEYS)
    checkEnum(B, 'getSessionInfo', 'onError', opts?.onError, ['null'])
    const ms = this.timeout('query', 'getSessionInfo', opts)
    const full = this.namer.toBackend(name)
    try {
      let rows: MetaWire[]
      try {
        rows = await this.op('list', ms, (w) => w.list(), undefined, true)
      } catch (e) {
        if (e instanceof ServerUnavailableError && !(e instanceof ConnectionLostError)) throw new SessionNotFoundError(B, name)
        throw e
      }
      const m = Array.isArray(rows) ? rows.find((r) => r?.name === full) : undefined
      const d = m ? this.details(m) : null
      if (!d) throw new SessionNotFoundError(B, name)
      return d
    } catch (e) {
      if (opts?.onError === 'null' && isSwallowable(e)) return null
      throw e
    }
  }

  // ---- identity ----

  async currentSession(): Promise<string | null> {
    // Display only: the backend stamps IST_SESSION_NAME into every session it creates.
    const marker = process.env.IST_SESSION_NAME
    return marker ? (this.namer.fromBackend(marker) ?? marker) : null
  }

  async identifyProcess(pid: number = process.pid, opts?: CallOptions): Promise<ProcessIdentity | null> {
    checkKeys(B, 'identifyProcess', opts, CALL_KEYS)
    checkPositiveInt(B, 'identifyProcess', 'pid', pid)
    this.timeout('query', 'identifyProcess', opts)
    // Decision 4: no Windows ancestry walk yet (W-A) → cannot identify → null (fail-closed for
    // authorization; capability identity.processTree = false). Env markers are never trusted here.
    return null
  }

  // ---- input ----

  async pasteText(name: string, text: string, opts?: PasteOptions): Promise<void> {
    checkKeys(B, 'pasteText', opts, PASTE_KEYS)
    checkBool(B, 'pasteText', 'submit', opts?.submit)
    if (typeof text !== 'string') throw new InvalidOptionError(B, 'pasteText', ['text'], 'must be a string —')
    const ms = this.timeout('input', 'pasteText', opts)
    const full = this.namer.toBackend(name)
    await this.engine(ms).catch((e) => {
      throw this.classify(e, 'pasteText')
    })
    // Never "paste as plain typing" on a daemon that would drop the bracketed field.
    this.requireCapabilities(['input.bracketedPaste'])
    // ConPTY cooked input submits on CR and swallows a bare LF: \r\n|\n → \r (tmux paste-buffer parity);
    // the daemon wraps the whole text in ONE ESC[200~…ESC[201~ write iff the app enabled DECSET 2004.
    const normalized = text.replace(/\r\n|\n/g, '\r')
    // Re-checked against the wire the write actually goes to: a reconnect between the check above
    // and the write may have landed on a daemon without the feature (W-A A1).
    await this.op('sendText', ms, (w) => (this.requireCapabilities(['input.bracketedPaste']), w.sendText(full, normalized, { bracketed: true })), name)
    if (opts?.submit) await this.op('send', ms, (w) => w.send(full, '\r'), name)
  }

  async typeText(name: string, text: string, opts?: CallOptions): Promise<void> {
    checkKeys(B, 'typeText', opts, CALL_KEYS)
    if (typeof text !== 'string') throw new InvalidOptionError(B, 'typeText', ['text'], 'must be a string —')
    const ms = this.timeout('input', 'typeText', opts)
    const full = this.namer.toBackend(name)
    if (text === '') return
    // A raw write: never key-name translated (any trailing ';' is just a byte here).
    await this.op('send', ms, (w) => w.send(full, text), name)
  }

  async pressKeys(name: string, keys: readonly string[], opts?: CallOptions): Promise<void> {
    checkKeys(B, 'pressKeys', opts, CALL_KEYS)
    if (!Array.isArray(keys)) throw new InvalidOptionError(B, 'pressKeys', ['keys'], 'must be an array —')
    for (const k of keys) checkKeyName(B, k) // all validated before anything is sent
    const ms = this.timeout('input', 'pressKeys', opts)
    const full = this.namer.toBackend(name)
    if (keys.length === 0) return
    await this.engine(ms).catch((e) => {
      throw this.classify(e, 'pressKeys')
    })
    // A protocol-0 daemon may TYPE an unknown name as text ("Down") — refuse before sending.
    this.requireCapabilities(['input.keyNames'])
    for (const k of keys) await this.op('send', ms, (w) => (this.requireCapabilities(['input.keyNames']), w.send(full, k, { asKeyName: true })), name)
  }

  // ---- observe ----

  async capture(name: string, opts?: CaptureOptions): Promise<CaptureResult> {
    checkKeys(B, 'capture', opts, CAPTURE_KEYS)
    checkEnum(B, 'capture', 'onError', opts?.onError, ['empty'])
    checkPositiveInt(B, 'capture', 'history', opts?.history, true)
    checkBool(B, 'capture', 'ansi', opts?.ansi)
    checkBool(B, 'capture', 'joinWrapped', opts?.joinWrapped)
    const ms = this.timeout('query', 'capture', opts)
    const full = this.namer.toBackend(name)
    let cap: CaptureWire | undefined
    try {
      await this.engine(ms).catch((e) => {
        throw this.classify(e, 'capture', name)
      })
      // Contract checks (never swallowed): fields an older daemon would silently ignore.
      if (opts?.joinWrapped) this.requireCapabilities(['capture.joinWrapped'])
      if (opts?.ansi && opts.history !== undefined) this.requireFeature(FEATURE.ansiLines)
      const wire: { lines?: number; ansi?: boolean; joinWrapped?: boolean } = {}
      if (opts?.history !== undefined) wire.lines = opts.history
      if (opts?.ansi) wire.ansi = true
      if (opts?.joinWrapped) wire.joinWrapped = true
      cap = await this.op('capture', ms, (w) => w.capture(full, wire), name, true)
      if (!cap || typeof cap.content !== 'string') throw new CommandFailedError(B, [], 'capture: unexpected reply')
    } catch (e) {
      if (opts?.onError === 'empty' && isSwallowable(e)) cap = undefined
      else throw e
    }
    const text = cap?.content ?? ''
    return {
      text,
      ...(opts?.ansi ? { ansi: cap?.ansi ?? '' } : {}),
      lineCount: text === '' ? 0 : text.replace(/\n$/, '').split('\n').length,
      capturedAt: new Date().toISOString(),
    }
  }

  watch(name: string, cb: (chunk: string) => void, opts: WatchOptions): WatchHandle {
    checkKeys(B, 'watch', opts, WATCH_KEYS)
    if (opts === undefined || opts.mode === undefined) throw new InvalidOptionError(B, 'watch', ['mode'], 'is required —')
    checkEnum(B, 'watch', 'mode', opts.mode, ['screen', 'raw'])
    checkPositiveInt(B, 'watch', 'intervalMs', opts.intervalMs)
    if (opts.onError !== undefined && typeof opts.onError !== 'function') throw new InvalidOptionError(B, 'watch', ['onError'], 'must be a function —')
    // raw needs the handshake → checked synchronously only when connected; otherwise right after
    // connecting (before subscribing), reported through onError.
    if (opts.mode === 'raw' && this.wire) this.requireCapabilities(['watch.raw'])
    const full = this.namer.toBackend(name)
    return opts.mode === 'raw' ? this.watchRaw(name, full, cb, opts) : this.watchScreen(name, cb, opts)
  }

  private watchScreen(name: string, cb: (chunk: string) => void, opts: WatchOptions): WatchHandle {
    const interval = opts.intervalMs ?? 500
    let running = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let last: string | undefined
    const tick = async () => {
      if (!running) return
      try {
        const { text } = await this.capture(name)
        if (running && text !== last) {
          last = text
          cb(text)
        }
      } catch (e) {
        running = false // never keep polling a dead session silently
        opts.onError?.(e as Error)
        return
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

  private watchRaw(name: string, full: string, cb: (chunk: string) => void, opts: WatchOptions): WatchHandle {
    let stopped = false
    let off: (() => Promise<void>) | undefined
    let offLoss: (() => void) | undefined
    let subWire: ConPtyWire | undefined
    const fail = (e: unknown) => {
      if (stopped) return
      stopped = true
      offLoss?.()
      opts.onError?.(e as Error)
    }
    void (async () => {
      const ms = this.timeouts.query
      await this.engine(ms).catch((e) => {
        throw this.classify(e, 'watch', name)
      })
      this.requireCapabilities(['watch.raw'])
      if (stopped) return
      const r = await this.op('subscribe', ms, (w) => {
        subWire = w
        return w.subscribe(full, (c) => !stopped && cb(c), () => fail(new SessionNotFoundError(B, name)))
      }, name)
      if (typeof r !== 'function') throw new CapabilityUnsupportedError(B, ['watch.raw'], this.version)
      if (stopped) void r().catch(() => {})
      else {
        off = r
        // A dropped connection ends the stream: report it (WatchOptions — never go silent). No
        // auto-resubscribe: the consumer re-watches (W-A §2.3).
        if (subWire) offLoss = this.onLoss(subWire, (e) => {
          off = undefined // the server released it with the socket
          fail(e)
        })
      }
    })().catch(fail)
    return {
      stop() {
        stopped = true
        offLoss?.()
        const o = off
        off = undefined
        if (o) void o().catch(() => {})
      },
    }
  }

  async startTranscript(name: string, spec: TranscriptSpec, opts?: CallOptions): Promise<void> {
    checkKeys(B, 'startTranscript', opts, CALL_KEYS)
    checkKeys(B, 'startTranscript', spec, TRANSCRIPT_KEYS)
    checkEnum(B, 'startTranscript', 'format', spec?.format, ['raw', 'rendered'])
    if (!spec || typeof spec.file !== 'string' || !spec.file) throw new InvalidOptionError(B, 'startTranscript', ['file'], 'must be a non-empty path —')
    if (spec.format === undefined) throw new InvalidOptionError(B, 'startTranscript', ['format'], 'is required —')
    const ms = this.timeout('lifecycle', 'startTranscript', opts)
    const full = this.namer.toBackend(name)
    await this.engine(ms).catch((e) => {
      throw this.classify(e, 'startTranscript')
    })
    this.requireCapabilities([spec.format === 'raw' ? 'transcript.raw' : 'transcript.rendered'])
    await this.op('logStart', ms, (w) => w.logStart(full, spec.file, spec.format), name)
  }

  async stopTranscript(name: string, opts?: StopTranscriptOptions): Promise<void> {
    checkKeys(B, 'stopTranscript', opts, STOP_TRANSCRIPT_KEYS)
    checkEnum(B, 'stopTranscript', 'format', opts?.format, ['raw', 'rendered'])
    const ms = this.timeout('lifecycle', 'stopTranscript', opts)
    const full = this.namer.toBackend(name)
    await this.engine(ms).catch((e) => {
      throw this.classify(e, 'stopTranscript')
    })
    this.requireCapabilities(opts?.format === 'raw' ? ['transcript.raw'] : opts?.format === 'rendered' ? ['transcript.rendered'] : ['transcript.raw', 'transcript.rendered'])
    await this.op('logStop', ms, (w) => (opts?.format ? w.logStop(full, opts.format) : w.logStop(full)), name)
  }

  async attachInteractive(name: string, opts?: AttachInteractiveOptions): Promise<void> {
    checkKeys(B, 'attachInteractive', opts, ATTACH_KEYS)
    if (opts?.title !== undefined && typeof opts.title !== 'string') throw new InvalidOptionError(B, 'attachInteractive', ['title'], 'must be a string —')
    const full = this.namer.toBackend(name)
    if (!(await this.hasSession(name))) throw new SessionNotFoundError(B, name)
    let mod: { attach(o: { name: string; pipePath?: string; title?: string }): Promise<unknown> }
    try {
      mod = (await import(this.opts.attachModule)) as typeof mod
    } catch (e) {
      throw new CapabilityUnsupportedError(B, ['interactiveAttach'], `${this.version}; ${this.opts.attachModule} not loadable: ${(e as Error)?.message ?? e}`)
    }
    try {
      await mod.attach({ name: full, pipePath: this.opts.pipePath, ...(opts?.title !== undefined ? { title: opts.title } : {}) })
    } catch (e) {
      throw this.classify(e, 'attach', name)
    }
  }

  /**
   * ConPTY extension, not part of the v1 core (W-A A3, D4; the CLI with its confirmation lives in
   * sesh-cli). Never starts a supervisor: none running → `{running:false}`.
   *   - 'control' (default): the router restarts (sessions survive). Works with any daemon.
   *   - 'all': kills EVERY session of the shared supervisor (all namespaces), then router + watchdog
   *     exit. Needs daemon feature `shutdown.scope`, else CapabilityUnsupported (an older router
   *     would silently treat it as 'control').
   * Afterwards this instance is disconnected; the next call connects again (auto-starting as usual).
   */
  async shutdownSupervisor(opts?: ShutdownSupervisorOptions): Promise<ShutdownSupervisorResult> {
    checkKeys(B, 'shutdownSupervisor', opts, SHUTDOWN_KEYS)
    checkEnum(B, 'shutdownSupervisor', 'scope', opts?.scope, ['control', 'all'])
    const scope = opts?.scope ?? 'control'
    const ms = this.timeout('lifecycle', 'shutdownSupervisor', opts)
    if (this.opts.mode === 'direct') throw new CapabilityUnsupportedError(B, ['supervisor:shutdown (direct mode runs no daemon)'], this.version)
    let w: ConPtyWire
    try {
      w = await this.engine(ms, false)
    } catch (e) {
      if (e instanceof ServerUnavailableError && !(e instanceof ConnectionLostError)) return { scope, running: false }
      throw this.classify(e, 'shutdownSupervisor')
    }
    if (typeof w.shutdown !== 'function') throw new CapabilityUnsupportedError(B, ['daemon:shutdown'], this.version)
    if (scope === 'all') this.requireFeature(FEATURE.shutdownScope)
    let reply: unknown
    try {
      reply = await this.race(this.guard(w, w.shutdown(this.features.has(FEATURE.shutdownScope) ? { scope } : undefined)), ms, 'shutdownSupervisor')
    } catch (e) {
      throw this.classify(this.asLoss(w, e) ?? e, 'shutdownSupervisor')
    } finally {
      this.lose(w, new Error('supervisor shut down'), false) // the router is going away either way
    }
    const out: ShutdownSupervisorResult = { scope, running: true }
    const killed = (reply as { killed?: unknown } | undefined)?.killed
    if (scope === 'all' && Array.isArray(killed)) {
      const mine = killed.filter((n): n is string => typeof n === 'string').map((n) => this.namer.fromBackend(n))
      out.killed = mine.filter((n): n is string => n !== null)
      out.killedOther = mine.length - out.killed.length
    }
    return out
  }

  async dispose(): Promise<void> {
    const w = this.wire
    if (w) this.lose(w, new Error('disposed'), false) // in-flight calls/watches end now
    this.wire = undefined
    this.connecting = undefined
    this.helloInfo = PROTOCOL0
    this.features = new Set()
    w?.close()
  }
}

/** In-process Supervisor as a ConPtyWire; its hello = the bundled package's protocol constants. */
function directWire(mod: SupervisorModule, useConptyDll: boolean): ConPtyWire {
  const sup = new mod.Supervisor({ useConptyDll })
  const hello: HelloWire = typeof mod.PROTOCOL_VERSION === 'number' && Array.isArray(mod.PROTOCOL_FEATURES)
    ? { protocol: mod.PROTOCOL_VERSION, features: [...mod.PROTOCOL_FEATURES] }
    : PROTOCOL0
  return {
    hello: async () => hello,
    create: async (n, o) => sup.create(n, o),
    send: async (n, d, o) => sup.send(n, d, o),
    sendText: async (n, t, o) => sup.sendText(n, t, o),
    capture: async (n, o) => sup.capture(n, o),
    has: async (n) => sup.has(n),
    list: async () => sup.list(),
    kill: async (n) => sup.kill(n),
    rename: async (n, nn, lf, t) => sup.rename(n, nn, lf, t),
    subscribe: async (n, sink) => {
      const off = sup.subscribe(n, sink)
      return async () => off()
    },
    logStart: async (n, f, fmt) => sup.startLog(n, f, fmt),
    logStop: async (n, fmt) => sup.stopLog(n, fmt),
    close: () => sup.shutdown(),
  }
}
