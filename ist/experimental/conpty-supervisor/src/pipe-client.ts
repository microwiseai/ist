/**
 * PipeClient — connects to a PipeServer/daemon and issues protocol requests.
 * OS-agnostic (Node `net` named-pipe / unix-socket). Used by ConPtyBackend (daemon transport)
 * and by the devkit CLI.
 */

import net from 'node:net'
import {
  LineDecoder,
  encodeMessage,
  defaultPipePath,
  type Request,
  type Response,
  type SessionMeta,
  type HelloInfo,
} from './protocol.js'

export interface PipeClientOptions {
  path?: string
}

type Pending = { resolve: (r: unknown) => void; reject: (e: Error) => void }

/** Distributive Omit so each union member keeps its own fields. */
type DistributiveOmit<T, K extends keyof any> = T extends any ? Omit<T, K> : never
type RequestNoId = DistributiveOmit<Request, 'id'>

export class PipeClient {
  readonly path: string
  private socket?: net.Socket
  private readonly decoder = new LineDecoder<Response>()
  private readonly pending = new Map<number, Pending>()
  private readonly dataSubs = new Map<number, (chunk: string) => void>()
  private readonly exitSubs = new Map<number, (code: number) => void>()
  private seq = 0
  private readonly closeCbs = new Set<(err?: Error) => void>()
  /** Set once the connection was lost from the far side (not by our own close()). */
  private lostError?: Error
  private closedLocally = false

  constructor(opts: PipeClientOptions = {}) {
    this.path = opts.path ?? defaultPipePath()
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(this.path)
      socket.setEncoding('utf8')
      socket.once('connect', () => {
        socket.off('error', reject)
        this.socket = socket
        this.lostError = undefined
        this.closedLocally = false
        // After connect: an error is followed by 'close' (handled there). Keep a listener so a
        // post-connect socket error never becomes an unhandled 'error' event (process crash).
        let lastErr: Error | undefined
        socket.on('error', (e) => (lastErr = e))
        socket.once('close', () => this.onSocketClose(socket, lastErr))
        // W4: don't let an idle control socket keep the process alive. Short-lived CLIs
        // (imessenger send/cancel/list, isesh list) issue one request then should exit; a ref'd
        // socket would hang them. We ref only while a request/subscription is in flight (updateRef).
        socket.unref()
        resolve()
      })
      socket.once('error', reject)
      socket.on('data', (chunk: string) => this.onData(chunk))
    })
  }

  /**
   * Called once when the connection is lost from the far side (daemon/router exit, pipe broken).
   * In-flight requests (and pending subscribes) are rejected with code 'ConnectionClosed' before the
   * callbacks run; live subscriptions are dropped (no 'exit' — the session did not end, the
   * connection did). Not called after our own close(). Registering after the loss calls `cb` on the
   * next tick. Returns a disposer.
   */
  onClose(cb: (err?: Error) => void): () => void {
    if (this.lostError) {
      const e = this.lostError
      queueMicrotask(() => cb(e))
      return () => {}
    }
    this.closeCbs.add(cb)
    return () => this.closeCbs.delete(cb)
  }

  private onSocketClose(socket: net.Socket, cause?: Error): void {
    if (this.socket !== socket) return // an old socket (we reconnected or closed locally)
    this.socket = undefined
    if (this.closedLocally) return
    const err = Object.assign(new Error(`PipeClient connection closed${cause ? `: ${cause.message}` : ''}`), {
      code: 'ConnectionClosed',
      cause,
    })
    this.lostError = err
    const pending = [...this.pending.values()]
    this.pending.clear()
    this.dataSubs.clear()
    this.exitSubs.clear()
    for (const p of pending) p.reject(err)
    const cbs = [...this.closeCbs]
    this.closeCbs.clear()
    for (const cb of cbs) {
      try {
        cb(err)
      } catch {
        /* a listener must not break the others */
      }
    }
  }

  /** W4: keep the process alive only while something is pending (a request or a live stream). */
  private updateRef(): void {
    if (!this.socket) return
    if (this.pending.size > 0 || this.dataSubs.size > 0) this.socket.ref()
    else this.socket.unref()
  }

  private onData(chunk: string): void {
    let msgs: Response[]
    try {
      msgs = this.decoder.push(chunk)
    } catch {
      return
    }
    for (const msg of msgs) {
      if ('push' in msg) {
        if (msg.push === 'data') this.dataSubs.get(msg.id)?.(msg.chunk)
        else if (msg.push === 'exit') {
          // F3: the session ended — fire the exit callback, then release the
          // subscription's resources. Without this, dataSubs/exitSubs (and their
          // captured closures) leak for the life of the client, and updateRef()
          // would keep the socket ref'd (process alive) on a dead subscription.
          this.exitSubs.get(msg.id)?.(msg.exitCode)
          this.dataSubs.delete(msg.id)
          this.exitSubs.delete(msg.id)
          this.updateRef()
        }
        continue
      }
      const p = this.pending.get(msg.id)
      if (!p) continue
      this.pending.delete(msg.id)
      this.updateRef() // W4: request settled — unref if nothing else is in flight.
      if (msg.ok) p.resolve(msg.result)
      else p.reject(Object.assign(new Error(msg.error), { code: msg.code }))
    }
  }

  private request(req: RequestNoId): Promise<unknown> {
    if (!this.socket) throw new Error('PipeClient not connected')
    const id = ++this.seq
    const full = { ...req, id } as Request
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket!.write(encodeMessage(full))
      this.updateRef() // W4: a request is now in flight — keep the process alive until it settles.
    })
  }

  // typed convenience wrappers
  ping = () => this.request({ op: 'ping' }) as Promise<string>
  /**
   * Capability handshake (R-CAP). A daemon without `hello` (≤0.3.x) answers `unknown op` →
   * `{ protocol: 0, features: [] }`: the caller must treat every optional feature as absent.
   */
  hello = async (): Promise<HelloInfo> => {
    try {
      const r = (await this.request({ op: 'hello' })) as Partial<HelloInfo> | null
      return {
        protocol: typeof r?.protocol === 'number' ? r.protocol : 0,
        features: Array.isArray(r?.features) ? r!.features.filter((f): f is string => typeof f === 'string') : [],
      }
    } catch (e) {
      if (/unknown op/.test(String((e as Error)?.message))) return { protocol: 0, features: [] }
      throw e
    }
  }
  create = (name: string, o: { command?: string; args?: string[]; cwd?: string; env?: Record<string, string>; cols?: number; rows?: number; logFile?: string; title?: string } = {}) =>
    this.request({ op: 'create', name, command: o.command ?? '', args: o.args, cwd: o.cwd, env: o.env, cols: o.cols, rows: o.rows, logFile: o.logFile, title: o.title }) as Promise<{ pid: number; meta: unknown }>
  send = (name: string, data: string, o: { enter?: boolean; asKeyName?: boolean } = {}) =>
    this.request({ op: 'send', name, data, enter: o.enter, asKeyName: o.asKeyName }) as Promise<void>
  /** `bracketed` (tmux `paste-buffer -p`): omitted → field not sent (wire byte-identical). */
  sendText = (name: string, text: string, o: { bracketed?: boolean } = {}) =>
    this.request({ op: 'sendText', name, text, bracketed: o.bracketed }) as Promise<void>
  /** `joinWrapped` (tmux `-J`): omitted → field not sent (wire byte-identical). */
  capture = (name: string, o: { lines?: number; ansi?: boolean; joinWrapped?: boolean } = {}) =>
    this.request({ op: 'capture', name, lines: o.lines, ansi: o.ansi, joinWrapped: o.joinWrapped }) as Promise<{ content: string; ansi?: string; lineCount: number; capturedAt: string }>
  has = (name: string) => this.request({ op: 'has', name }) as Promise<boolean>
  /** Session metadata (SessionMeta: name, pid, cwd?, createdAt, cols, rows). */
  list = () => this.request({ op: 'list' }) as Promise<SessionMeta[]>
  kill = (name: string) => this.request({ op: 'kill', name }) as Promise<void>
  rename = (name: string, newName: string, logFile?: string, title?: string) => this.request({ op: 'rename', name, newName, logFile, title }) as Promise<void>
  resize = (name: string, cols: number, rows: number) => this.request({ op: 'resize', name, cols, rows }) as Promise<void>
  /** Start a server-side output log on a live session ('raw' default = pipe-pane equivalent). */
  logStart = (name: string, file: string, format?: 'raw' | 'rendered') =>
    this.request({ op: 'logStart', name, file, format }) as Promise<void>
  /** Stop an output log (`format` omitted → both kinds). */
  logStop = (name: string, format?: 'raw' | 'rendered') =>
    this.request({ op: 'logStop', name, format }) as Promise<void>

  /**
   * Subscribe to a session's output stream. Resolves with an UNSUBSCRIBE function (0.4+): it drops
   * the local callbacks immediately and asks the server to release the subscription
   * (`unsubscribe{subId}`), so a stopped watcher leaks nothing on either side. Callers that ignore
   * the resolved value behave exactly as before.
   */
  subscribe(name: string, onData: (chunk: string) => void, onExit?: (code: number) => void): Promise<() => Promise<void>> {
    if (!this.socket) throw new Error('PipeClient not connected')
    const id = ++this.seq
    this.dataSubs.set(id, onData)
    if (onExit) this.exitSubs.set(id, onExit)
    const unsubscribe = async (): Promise<void> => {
      if (!this.dataSubs.has(id) && !this.exitSubs.has(id)) return // already released
      this.dataSubs.delete(id)
      this.exitSubs.delete(id)
      this.updateRef()
      if (!this.socket) return // closed client: server releases on socket close
      try {
        await this.request({ op: 'unsubscribe', name, subId: id })
      } catch {
        /* best-effort: the server also releases on disconnect */
      }
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: () => resolve(unsubscribe), reject })
      this.socket!.write(encodeMessage({ op: 'subscribe', name, id } as Request))
      this.updateRef() // W4: a live subscription keeps the process alive (stream consumer wants it).
    })
  }

  /** Router: `{scope}` (feature `shutdown.scope`) → `{scope, killed?}`. Host: exits (scope ignored). */
  shutdown = (o?: { scope?: 'control' | 'all' }) =>
    this.request({ op: 'shutdown', ...(o?.scope ? { scope: o.scope } : {}) }) as Promise<{ scope: 'control' | 'all'; killed?: string[] } | undefined>

  close(): void {
    this.closedLocally = true
    this.closeCbs.clear()
    this.socket?.destroy()
    this.socket = undefined
    // F3 (hardening): drop any lingering subscription/request state so a closed
    // client leaks no callback closures and rejects nothing silently on reuse.
    this.dataSubs.clear()
    this.exitSubs.clear()
    this.pending.clear()
  }
}
