/**
 * Router — the win32 survival control plane (R4 / PoC method C).
 *
 * Replaces the old "one daemon owns all ptys" model. The router owns NO ptys. On `create` it spawns
 * a DETACHED host process (one node-pty each, serving its own pipe) and records it in the persistent
 * SessionRegistry; every other op is ROUTED to the right host over that host's pipe. Because hosts
 * are independent detached processes:
 *   - a client disconnecting never touches a session (already true before), AND
 *   - the ROUTER dying/restarting never kills sessions — on boot it REATTACHES to survivors.
 *
 * OS-agnostic + DI'd (spawnHost + client factory injected) so the routing/reattach logic is unit-
 * and integration-tested on Linux (unix-socket hosts). Real cross-process ConPTY survival is a
 * Windows property, validated by detector.
 *
 * IMPORTANT: this is ADDITIVE. Supervisor/PipeServer/PipeClient are untouched — a "host" is just
 * the existing daemon (Supervisor+PipeServer) bound to a per-session pipe.
 */
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { LineDecoder, encodeMessage, defaultPipePath, PROTOCOL_FEATURES, PROTOCOL_VERSION, type HelloInfo, type Request, type Response } from './protocol.js'
import { SessionRegistry, type RegistryEntry } from './SessionRegistry.js'
import { PipeClient } from './pipe-client.js'
import { EXIT_CODES, listenExclusive } from './lifecycle.js'

/** The subset of PipeClient the router uses to talk to a host. */
export interface HostClient {
  connect(): Promise<void>
  create(name: string, o?: Record<string, unknown>): Promise<{ pid: number; meta: unknown }>
  send(name: string, data: string, o?: { enter?: boolean; asKeyName?: boolean }): Promise<void>
  sendText(name: string, text: string, o?: { bracketed?: boolean }): Promise<void>
  capture(name: string, o?: { lines?: number; ansi?: boolean; joinWrapped?: boolean }): Promise<unknown>
  has(name: string): Promise<boolean>
  rename(name: string, newName: string, logFile?: string, title?: string): Promise<void>
  resize(name: string, cols: number, rows: number): Promise<void>
  /** Resolves with an unsubscribe fn (PipeClient ≥0.4); `void` tolerated for older/fake clients. */
  subscribe(name: string, onData: (c: string) => void, onExit?: (code: number) => void): Promise<(() => Promise<void>) | void>
  logStart(name: string, file: string, format?: 'raw' | 'rendered'): Promise<void>
  logStop(name: string, format?: 'raw' | 'rendered'): Promise<void>
  kill(name: string): Promise<void>
  shutdown(): Promise<void>
  close(): void
  /** Optional (PipeClient): identity check — `pid` of the answering host. */
  hello?(): Promise<HelloInfo>
  /** Optional (PipeClient): the connection was lost from the far side (host exited/crashed). */
  onClose?(cb: (err?: Error) => void): () => void
}

export interface RouterOptions {
  /** Control pipe the router listens on (defaults to the shared supervisor pipe). */
  path?: string
  /** Persistent registry (defaults to the %LOCALAPPDATA% file store). */
  registry?: SessionRegistry
  /**
   * Per-session host pipe path, called once per create. Default (0.5): derived from the control pipe
   * plus a random suffix — `<control>-sess-<name>-<nonce>` — so a leftover host can never hold the
   * pipe a new create needs (E4), and test routers never share host pipes with production.
   */
  hostPipeFor?: (name: string) => string
  /** Host process liveness by pid (has/list prune dead hosts). Default: none (registry/connection only). */
  isHostAlive?: (pid: number) => boolean
  /** Force-end a host process (failed-create cleanup). Default: none. */
  killHost?: (pid: number) => void
  /** Spawn a detached host process for a session. MUST outlive the router (detached+unref on win32). */
  spawnHost: (name: string, pipe: string, opts: HostSpawnOpts) => Promise<{ hostPid: number }>
  /** Build a client for a host pipe (default: new PipeClient({path})). Injected in tests. */
  makeClient?: (pipe: string) => HostClient
  onLog?: (line: string) => void
  /**
   * Idle exit (W-A A3, D3): with 0 sessions (and no create in flight) for this long, the router
   * closes and calls onExit(EXIT_CODES.DONE). 0/undefined = never.
   */
  idleMs?: number
  /** Idle check period. Default min(60 s, idleMs / 2). */
  idleCheckMs?: number
  /** Clock (tests). Default Date.now. */
  now?: () => number
  /**
   * The router closed itself and wants its process to end with `code` (EXIT_CODES): shutdown op
   * (control → RESTART, all → DONE) or idle exit (DONE). Default: nothing (embedded use / tests).
   */
  onExit?: (code: number) => void
}

export type ShutdownScope = 'control' | 'all'
export interface ShutdownResult {
  scope: ShutdownScope
  /** scope 'all': the sessions that were killed. */
  killed?: string[]
}

export interface HostSpawnOpts {
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  cols?: number
  rows?: number
  logFile?: string
  title?: string
}

export function defaultHostPipeFor(
  name: string,
  platform: NodeJS.Platform = process.platform,
  opts: { control?: string; nonce?: string } = {},
): string {
  const safe = name.replace(/[^\w.-]/g, '_')
  if (opts.control === undefined && opts.nonce === undefined) {
    // pre-0.5 layout (kept for callers that pass only a name)
    return platform === 'win32'
      ? `\\\\.\\pipe\\ist-sess-${safe}`
      : path.join(os.tmpdir(), `ist-sess-${safe}.sock`)
  }
  const control = opts.control ?? defaultPipePath(platform)
  const suffix = `-sess-${safe.slice(0, 40)}${opts.nonce ? `-${opts.nonce}` : ''}`
  if (platform === 'win32') return `${control}${suffix}`
  const dir = path.dirname(control)
  const base = path.basename(control).replace(/\.sock$/, '')
  return path.join(dir, `${base}${suffix}.sock`)
}

export class Router {
  readonly path: string
  private readonly registry: SessionRegistry
  private readonly hostPipeFor: (name: string) => string
  private readonly spawnHost: RouterOptions['spawnHost']
  private readonly makeClient: (pipe: string) => HostClient
  private readonly log: (line: string) => void
  private readonly server: net.Server
  private readonly sockets = new Set<net.Socket>()
  /** One shared client per live host (keyed by session name). */
  private readonly hostClients = new Map<string, HostClient>()
  private closed = false
  private readonly idleMs: number
  private readonly idleCheckMs: number
  private readonly now: () => number
  private readonly onExit: (code: number) => void
  private idleTimer?: ReturnType<typeof setInterval>
  /** Since when the router has had no session (undefined = it has some). */
  private idleSince?: number
  /** Creates in flight (a host may be spawning before it is in the registry). */
  private pendingCreates = 0
  private readonly isHostAlive?: (pid: number) => boolean
  private readonly killHost: (pid: number) => void
  /** Downstream subscriptions per session: told 'exit' when the host is lost without one. */
  private readonly lostWatchers = new Map<string, Set<(code: number) => void>>()

  constructor(opts: RouterOptions) {
    this.path = opts.path ?? defaultPipePath()
    this.registry = opts.registry ?? new SessionRegistry()
    this.hostPipeFor =
      opts.hostPipeFor ?? ((n) => defaultHostPipeFor(n, process.platform, { control: this.path, nonce: randomBytes(4).toString('hex') }))
    this.isHostAlive = opts.isHostAlive
    this.killHost = opts.killHost ?? (() => {})
    this.spawnHost = opts.spawnHost
    this.makeClient = opts.makeClient ?? defaultMakeClient
    this.log = opts.onLog ?? (() => {})
    this.idleMs = opts.idleMs && opts.idleMs > 0 ? opts.idleMs : 0
    this.idleCheckMs = opts.idleCheckMs ?? Math.max(1, Math.min(60_000, Math.floor(this.idleMs / 2)))
    this.now = opts.now ?? Date.now
    this.onExit = opts.onExit ?? (() => {})
    this.server = net.createServer((s) => this.handle(s))
  }

  /**
   * Listen on the control pipe. Another live router on the same pipe → rejects with code
   * EADDRINUSE (router-daemon exits EXIT_CODES.ALREADY_RUNNING). POSIX: only a STALE socket file is
   * removed — a live router's socket is never stolen.
   */
  async listen(): Promise<void> {
    // REATTACH first so has/list are correct the instant we accept clients.
    const alive = await this.registry.reattach((e) => this.pingHost(e))
    this.log(`[router] reattached ${alive.length} session(s): ${alive.map((e) => e.name).join(', ') || '(none)'}`)
    await listenExclusive(this.server, this.path)
    this.log(`[router] listening on ${this.path}`)
    if (this.idleMs) {
      this.idleTimer = setInterval(() => void this.checkIdle(), this.idleCheckMs)
      if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref()
      this.log(`[router] idle exit after ${Math.round(this.idleMs / 1000)}s with 0 sessions`)
    }
  }

  /**
   * One idle tick (timer-driven; public for tests). With 0 sessions for ≥ idleMs → close + onExit(DONE).
   * Returns true when it exited.
   */
  async checkIdle(): Promise<boolean> {
    if (!this.idleMs || this.closed) return false
    const now = this.now()
    if (this.registry.all().length > 0 || this.pendingCreates > 0) {
      this.idleSince = undefined
      return false
    }
    this.idleSince ??= now
    if (now - this.idleSince < this.idleMs) return false
    this.log(`[router] idle: 0 sessions for ${Math.round((now - this.idleSince) / 1000)}s → exiting`)
    await this.close({ keepHosts: true })
    this.onExit(EXIT_CODES.DONE)
    return true
  }

  /** shutdown{scope:'all'}: kill every registered session and stop its host. Returns the names. */
  private async killAll(): Promise<string[]> {
    const killed: string[] = []
    for (const e of this.registry.all()) {
      try {
        const c = await this.getHostClient(e.name)
        await c.kill(e.name).catch(() => {})
        await c.shutdown().catch(() => {})
        c.close()
      } catch (err) {
        this.log(`[router] shutdown all: host of ${e.name} unreachable (${(err as Error).message}) → dropped from registry`)
      } finally {
        this.dropSession(e.name, 'shutdown all')
        killed.push(e.name)
      }
    }
    return killed
  }

  private async pingHost(e: RegistryEntry): Promise<boolean> {
    const c = this.makeClient(e.pipe)
    try {
      await c.connect()
      const ok = await c.has(e.name)
      // adopt the live host's client for reuse
      if (ok) this.adopt(e.name, c)
      else c.close()
      return ok
    } catch {
      try {
        c.close()
      } catch {
        /* ignore */
      }
      return false
    }
  }

  private async getHostClient(name: string): Promise<HostClient> {
    const existing = this.hostClients.get(name)
    if (existing) return existing
    const entry = this.registry.get(name)
    if (!entry) throw Object.assign(new Error(`session not found: ${name}`), { name: 'SessionNotFoundError' })
    const c = this.makeClient(entry.pipe)
    try {
      await c.connect()
    } catch (err) {
      // E1/router: the host is gone → the session is gone (tmux: "can't find session").
      this.dropSession(name, `host unreachable (${(err as Error).message})`)
      throw Object.assign(new Error(`session not found: ${name}`), { name: 'SessionNotFoundError' })
    }
    this.adopt(name, c)
    return c
  }

  /** Use `c` as the shared client of session `name`, and watch it for host loss. */
  private adopt(name: string, c: HostClient): void {
    this.hostClients.set(name, c)
    c.onClose?.(() => void this.onHostLost(c))
  }

  /**
   * A host connection closed from the far side. The host exits when its session ends (0.5 host
   * mode) or crashed: confirm with a fresh ping, then drop the session (or re-adopt if it lives).
   */
  private async onHostLost(c: HostClient): Promise<void> {
    if (this.closed) return
    const name = [...this.hostClients].find(([, v]) => v === c)?.[0]
    if (name === undefined) return
    this.hostClients.delete(name)
    const entry = this.registry.get(name)
    if (!entry) return
    if (await this.pingHost(entry)) {
      this.log(`[router] host connection of ${name} was lost but the host answers → re-adopted`)
      return
    }
    this.dropSession(name, 'host exited')
  }

  /** Remove a session whose host is gone; tell its downstream subscribers it ended. */
  private dropSession(name: string, why: string): void {
    const c = this.hostClients.get(name)
    this.hostClients.delete(name)
    if (c) {
      try {
        c.close()
      } catch {
        /* ignore */
      }
    }
    if (!this.registry.has(name)) return
    this.registry.remove(name)
    this.log(`[router] session ${name} removed: ${why}`)
    const ws = this.lostWatchers.get(name)
    this.lostWatchers.delete(name)
    for (const w of ws ?? []) {
      try {
        w(-1)
      } catch {
        /* ignore */
      }
    }
  }

  /** has/list: drop entries whose host process is dead (only with an isHostAlive probe). */
  private pruneDead(): void {
    if (!this.isHostAlive) return
    for (const e of this.registry.all()) {
      if (e.hostPid > 0 && !this.isHostAlive(e.hostPid)) this.dropSession(e.name, `host pid ${e.hostPid} is dead`)
    }
  }

  private handle(socket: net.Socket): void {
    this.sockets.add(socket)
    socket.setEncoding('utf8')
    const decoder = new LineDecoder<Request>((line, err) =>
      this.log(`[router] dropped malformed line: ${err instanceof Error ? err.message : err}`),
    )
    const send = (msg: Response) => {
      if (!socket.destroyed) socket.write(encodeMessage(msg))
    }
    // Downstream subscription id → host-side unsubscribe. Released on unsubscribe{subId} and when
    // this client disconnects — otherwise the shared host client kept forwarding (and holding
    // callbacks for) every subscription a departed client ever made.
    const subs = new Map<number, () => Promise<void>>()
    const releaseAll = () => {
      for (const off of subs.values()) void off().catch(() => {})
      subs.clear()
    }
    socket.on('data', (chunk: string) => {
      let reqs: Request[]
      try {
        reqs = decoder.push(chunk)
      } catch (e) {
        send({ id: -1, ok: false, error: `bad frame: ${(e as Error).message}` })
        return
      }
      for (const req of reqs) void this.dispatch(req, send, subs)
    })
    socket.on('close', () => {
      releaseAll()
      this.sockets.delete(socket)
    })
    socket.on('error', () => {
      releaseAll()
      this.sockets.delete(socket)
    })
  }

  private async dispatch(
    req: Request,
    send: (m: Response) => void,
    subs: Map<number, () => Promise<void>> = new Map(),
  ): Promise<void> {
    this.log(`[router] op=${req.op} id=${req.id}${'name' in req ? ` name=${req.name}` : ''}`)
    try {
      switch (req.op) {
        case 'ping':
          return send({ id: req.id, ok: true, result: 'pong' })
        case 'hello':
          // Hosts are spawned from this same package build, so the router answers for them.
          return send({ id: req.id, ok: true, result: { protocol: PROTOCOL_VERSION, features: [...PROTOCOL_FEATURES], pid: process.pid } satisfies HelloInfo })
        case 'has':
          // registry membership = liveness: dead hosts are pruned at boot, on connection loss and here.
          this.pruneDead()
          return send({ id: req.id, ok: true, result: this.registry.has(req.name) })
        case 'list':
          this.pruneDead()
          return send({ id: req.id, ok: true, result: this.registry.all().map((e) => ({ ...e.meta, hostPid: e.hostPid })) })
        case 'create': {
          this.pruneDead()
          if (this.registry.has(req.name)) {
            return send({ id: req.id, ok: false, error: `session already exists: ${req.name}`, code: 'SessionExistsError' })
          }
          this.pendingCreates++
          try {
            return await this.createSession(req, send)
          } finally {
            this.pendingCreates--
          }
        }
        case 'send':
          await (await this.getHostClient(req.name)).send(req.name, req.data, { enter: req.enter, asKeyName: req.asKeyName })
          return send({ id: req.id, ok: true })
        case 'sendText':
          await (await this.getHostClient(req.name)).sendText(req.name, req.text, { bracketed: req.bracketed })
          return send({ id: req.id, ok: true })
        case 'capture':
          return send({ id: req.id, ok: true, result: await (await this.getHostClient(req.name)).capture(req.name, { lines: req.lines, ansi: req.ansi, joinWrapped: req.joinWrapped }) })
        case 'logStart':
          await (await this.getHostClient(req.name)).logStart(req.name, req.file, req.format)
          return send({ id: req.id, ok: true })
        case 'logStop':
          await (await this.getHostClient(req.name)).logStop(req.name, req.format)
          return send({ id: req.id, ok: true })
        case 'resize':
          await (await this.getHostClient(req.name)).resize(req.name, req.cols, req.rows)
          return send({ id: req.id, ok: true })
        case 'rename': {
          await (await this.getHostClient(req.name)).rename(req.name, req.newName, req.logFile, req.title)
          const c = this.hostClients.get(req.name)
          this.hostClients.delete(req.name)
          if (c) this.hostClients.set(req.newName, c)
          this.registry.rename(req.name, req.newName)
          const ws = this.lostWatchers.get(req.name)
          this.lostWatchers.delete(req.name)
          if (ws) this.lostWatchers.set(req.newName, ws)
          return send({ id: req.id, ok: true })
        }
        case 'subscribe': {
          const client = await this.getHostClient(req.name)
          let ended = false
          const watchers = this.lostWatchers.get(req.name) ?? new Set<(code: number) => void>()
          this.lostWatchers.set(req.name, watchers)
          const onEnd = (exitCode: number) => {
            if (ended) return
            ended = true
            watchers.delete(onEnd)
            send({ id: req.id, push: 'exit', name: req.name, exitCode })
            subs.delete(req.id) // host already released it on exit
          }
          watchers.add(onEnd)
          let off: (() => Promise<void>) | void
          try {
            off = await client.subscribe(req.name, (chunk) => send({ id: req.id, push: 'data', name: req.name, chunk }), onEnd)
          } catch (e) {
            watchers.delete(onEnd)
            throw e
          }
          if (typeof off === 'function') {
            const release = off
            subs.set(req.id, async () => {
              watchers.delete(onEnd)
              await release()
            })
          }
          return send({ id: req.id, ok: true })
        }
        case 'unsubscribe': {
          // subId (0.4+) → release the host-side subscription; omitted → legacy no-op ack.
          const off = req.subId !== undefined ? subs.get(req.subId) : undefined
          if (off) {
            subs.delete(req.subId!)
            await off()
          }
          return send({ id: req.id, ok: true })
        }
        case 'kill': {
          const entry = this.registry.get(req.name)
          if (!entry) return send({ id: req.id, ok: false, error: `session not found: ${req.name}`, code: 'SessionNotFoundError' })
          try {
            const client = await this.getHostClient(req.name)
            await client.kill(req.name).catch(() => {}) // kill the pty
            await client.shutdown().catch(() => {}) // ask the host process to exit
            client.close()
          } finally {
            this.dropSession(req.name, 'killed')
          }
          return send({ id: req.id, ok: true })
        }
        case 'setenv':
          // Live env injection is create-time only on ConPTY (PLAN R6); ConPtyBackend gates this
          // before the daemon, so the router normally never sees it. Surface the same transparent error.
          return send({ id: req.id, ok: false, error: 'setEnvironment: create-time only on ConPTY (PLAN R6)', code: 'Error' })
        case 'shutdown': {
          const scope = req.scope ?? 'control'
          if (scope !== 'control' && scope !== 'all') {
            return send({ id: req.id, ok: false, error: `shutdown: unknown scope ${JSON.stringify(scope)} (control | all)`, code: 'InvalidOption' })
          }
          if (scope === 'control') {
            // CONTROL PLANE only — hosts (sessions) intentionally SURVIVE; the watchdog respawns us.
            send({ id: req.id, ok: true, result: { scope } satisfies ShutdownResult })
            void this.close({ keepHosts: true }).then(() => this.onExit(EXIT_CODES.RESTART))
            return
          }
          // 'all': every session and host goes, then the router ends DONE → the watchdog ends too.
          const killed = await this.killAll()
          send({ id: req.id, ok: true, result: { scope, killed } satisfies ShutdownResult })
          void this.close({ keepHosts: true }).then(() => this.onExit(EXIT_CODES.DONE))
          return
        }
        default: {
          const _exhaustive: never = req
          return send({ id: (req as Request).id, ok: false, error: 'unknown op' })
        }
      }
    } catch (e) {
      send({ id: req.id, ok: false, error: (e as Error).message, code: (e as Error).name })
    }
  }

  private async createSession(req: Extract<Request, { op: 'create' }>, send: (m: Response) => void): Promise<void> {
    const pipe = this.hostPipeFor(req.name)
    const o = { command: req.command, args: req.args, cwd: req.cwd, env: req.env, cols: req.cols, rows: req.rows, logFile: req.logFile, title: req.title }
    const { hostPid } = await this.spawnHost(req.name, pipe, o)
    const client = this.makeClient(pipe)
    let identified = false
    let res: { pid: number; meta: { name: string; pid: number; cwd?: string; createdAt: string; cols: number; rows: number } }
    try {
      await connectWithRetry(client)
      // E4: the pipe must be answered by the host we just spawned, not a leftover one.
      if (client.hello) {
        const h = await client.hello()
        if (typeof h.pid === 'number' && hostPid > 0 && h.pid !== hostPid) {
          throw new Error(`host pipe ${pipe} is answered by pid ${h.pid}, not the spawned host ${hostPid}`)
        }
      }
      identified = true
      res = (await client.create(req.name, o)) as typeof res
    } catch (err) {
      // E4: never leave the spawned host behind (it would hold its pipe and a dead registry PID).
      this.log(`[router] create ${req.name} failed: ${(err as Error).message} → cleaning up host ${hostPid}`)
      if (identified) await client.shutdown().catch(() => {})
      try {
        client.close()
      } catch {
        /* ignore */
      }
      if (hostPid > 0) {
        try {
          this.killHost(hostPid)
        } catch {
          /* already gone */
        }
      }
      throw err
    }
    this.adopt(req.name, client)
    this.registry.add({ name: req.name, pipe, hostPid, meta: res.meta, createdAt: new Date().toISOString() })
    this.idleSince = undefined
    send({ id: req.id, ok: true, result: { pid: res.pid, meta: res.meta } })
  }

  /** Close the router. keepHosts=true (default) leaves session hosts alive (the whole point of C). */
  async close(opts: { keepHosts?: boolean } = {}): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.idleTimer) clearInterval(this.idleTimer)
    this.idleTimer = undefined
    const keepHosts = opts.keepHosts ?? true
    for (const [name, c] of this.hostClients) {
      if (!keepHosts) {
        try {
          await c.kill(name)
          await c.shutdown()
        } catch {
          /* ignore */
        }
      }
      c.close()
    }
    this.hostClients.clear()
    for (const s of this.sockets) s.destroy()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
    if (process.platform !== 'win32') {
      try {
        fs.unlinkSync(this.path)
      } catch {
        /* ignore */
      }
    }
    this.log('[router] closed')
  }
}

async function connectWithRetry(client: HostClient, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    try {
      await client.connect()
      return
    } catch (e) {
      lastErr = e
      await new Promise((r) => setTimeout(r, 120))
    }
  }
  throw new Error(`host pipe not reachable: ${(lastErr as Error)?.message ?? lastErr}`)
}

function defaultMakeClient(pipe: string): HostClient {
  return new PipeClient({ path: pipe }) as unknown as HostClient
}
