/**
 * PipeServer — wraps a Supervisor behind a net socket (named pipe on Windows, unix socket on
 * POSIX). Speaks the JSON-line control protocol. Transport is OS-agnostic (Node `net`).
 */

import net from 'node:net'
import fs from 'node:fs'
import { Supervisor } from './Supervisor.js'
import {
  LineDecoder,
  encodeMessage,
  defaultPipePath,
  PROTOCOL_FEATURES,
  PROTOCOL_VERSION,
  type HelloInfo,
  type Request,
  type Response,
} from './protocol.js'

export interface PipeServerOptions {
  path?: string
  supervisor?: Supervisor
  /** Called for each handled request (daemon logging/tee). */
  onLog?: (line: string) => void
  /** After a request was answered: `ok` false = it failed (the daemon's host mode reacts to a failed create). */
  onRequestDone?: (req: Request, ok: boolean) => void
  /** The `shutdown` op closed the server (0.5: the daemon process exits here). */
  onShutdown?: () => void
}

export class PipeServer {
  readonly path: string
  private readonly supervisor: Supervisor
  private readonly server: net.Server
  private readonly log: (line: string) => void
  private readonly sockets = new Set<net.Socket>()
  private closed = false
  private readonly onRequestDone: NonNullable<PipeServerOptions['onRequestDone']>
  private readonly onShutdown: NonNullable<PipeServerOptions['onShutdown']>

  constructor(opts: PipeServerOptions = {}) {
    this.onRequestDone = opts.onRequestDone ?? (() => {})
    this.onShutdown = opts.onShutdown ?? (() => {})
    this.path = opts.path ?? defaultPipePath()
    this.supervisor = opts.supervisor ?? new Supervisor()
    this.log = opts.onLog ?? (() => {})
    this.server = net.createServer((socket) => this.handleConnection(socket))
  }

  async listen(): Promise<void> {
    // On POSIX a stale socket file blocks bind; unlink it first. (No-op on Windows pipes.)
    if (process.platform !== 'win32') {
      try {
        fs.unlinkSync(this.path)
      } catch {
        /* not present */
      }
    }
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.path, () => {
        this.server.off('error', reject)
        this.log(`[pipe] listening on ${this.path}`)
        resolve()
      })
    })
  }

  private handleConnection(socket: net.Socket): void {
    this.sockets.add(socket)
    socket.setEncoding('utf8')
    const decoder = new LineDecoder<Request>((line, err) =>
      this.log(`[pipe] dropped malformed request line: ${err instanceof Error ? err.message : err}`),
    )
    // Per-connection subscriptions keyed by the subscribe request id: data sink + exit callback
    // disposers. Released on `unsubscribe{subId}` and on connection close (no leak either way).
    const subs = new Map<number, () => void>()
    const releaseAll = () => {
      for (const off of subs.values()) off()
      subs.clear()
    }

    const send = (msg: Response) => {
      if (!socket.destroyed) socket.write(encodeMessage(msg))
    }

    socket.on('data', (chunk: string) => {
      let requests: Request[]
      try {
        requests = decoder.push(chunk)
      } catch (e) {
        send({ id: -1, ok: false, error: `bad frame: ${(e as Error).message}` })
        return
      }
      for (const req of requests) {
        const ok = this.dispatch(req, send, subs)
        try {
          this.onRequestDone(req, ok)
        } catch {
          /* hook errors never break the connection */
        }
      }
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

  /** Live subscription count across connections (tests / diagnostics). */
  get subscriberCount(): number {
    let n = 0
    for (const name of this.supervisor.list().map((m) => m.name)) n += this.supervisor.subscriberCount(name)
    return n
  }

  private dispatch(
    req: Request,
    send: (msg: Response) => void,
    subs: Map<number, () => void>,
  ): boolean {
    this.log(`[pipe] op=${req.op} id=${req.id}${'name' in req ? ` name=${req.name}` : ''}`)
    try {
      this.handleOp(req, send, subs)
      return true
    } catch (e) {
      send({
        id: req.id,
        ok: false,
        error: (e as Error).message,
        code: (e as Error).name,
      })
      return false
    }
  }

  private handleOp(req: Request, send: (msg: Response) => void, subs: Map<number, () => void>): void {
    {
      switch (req.op) {
        case 'ping':
          return send({ id: req.id, ok: true, result: 'pong' })
        case 'hello':
          return send({ id: req.id, ok: true, result: { protocol: PROTOCOL_VERSION, features: [...PROTOCOL_FEATURES], pid: process.pid } satisfies HelloInfo })
        case 'create': {
          const meta = this.supervisor.create(req.name, {
            command: req.command,
            args: req.args,
            cwd: req.cwd,
            env: req.env,
            cols: req.cols,
            rows: req.rows,
            logFile: req.logFile,
            title: req.title,
          })
          return send({ id: req.id, ok: true, result: { pid: meta.pid, meta } })
        }
        case 'send':
          this.supervisor.send(req.name, req.data, { enter: req.enter, asKeyName: req.asKeyName })
          return send({ id: req.id, ok: true })
        case 'sendText':
          this.supervisor.sendText(req.name, req.text, { bracketed: req.bracketed })
          return send({ id: req.id, ok: true })
        case 'capture':
          return send({
            id: req.id,
            ok: true,
            result: this.supervisor.capture(req.name, { lines: req.lines, ansi: req.ansi, joinWrapped: req.joinWrapped }),
          })
        case 'has':
          return send({ id: req.id, ok: true, result: this.supervisor.has(req.name) })
        case 'list':
          return send({ id: req.id, ok: true, result: this.supervisor.list() })
        case 'kill':
          this.supervisor.kill(req.name)
          return send({ id: req.id, ok: true })
        case 'rename':
          this.supervisor.rename(req.name, req.newName, req.logFile, req.title)
          return send({ id: req.id, ok: true })
        case 'resize':
          this.supervisor.resize(req.name, req.cols, req.rows)
          return send({ id: req.id, ok: true })
        case 'setenv':
          this.supervisor.setEnvironment(req.name, req.env)
          return send({ id: req.id, ok: true })
        case 'subscribe': {
          const offData = this.supervisor.subscribe(req.name, (chunk) =>
            send({ id: req.id, push: 'data', name: req.name, chunk }),
          )
          const offExit = this.supervisor.onExit(req.name, (exitCode) => {
            send({ id: req.id, push: 'exit', name: req.name, exitCode })
            subs.get(req.id)?.() // session over → release this subscription
          })
          subs.set(req.id, () => {
            offData()
            offExit()
            subs.delete(req.id)
          })
          return send({ id: req.id, ok: true })
        }
        case 'unsubscribe':
          // subId (0.4+) → release that subscription; omitted (older clients) → no-op ack.
          if (req.subId !== undefined) subs.get(req.subId)?.()
          return send({ id: req.id, ok: true })
        case 'logStart':
          this.supervisor.startLog(req.name, req.file, req.format)
          return send({ id: req.id, ok: true })
        case 'logStop':
          this.supervisor.stopLog(req.name, req.format)
          return send({ id: req.id, ok: true })
        case 'shutdown':
          send({ id: req.id, ok: true })
          void this.close().then(() => this.onShutdown())
          return
        default: {
          const _exhaustive: never = req
          return send({ id: (req as Request).id, ok: false, error: 'unknown op' })
        }
      }
    }
  }

  async close(): Promise<void> {
    // HARDENING: idempotent. The 'shutdown' op handler calls `void this.close()` AND callers
    // typically call close() explicitly — a second pass would re-shutdown the supervisor,
    // re-destroy sockets, and invoke server.close() on an already-closed server (error). Guard it.
    if (this.closed) return
    this.closed = true
    this.supervisor.shutdown()
    for (const s of this.sockets) s.destroy()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
    if (process.platform !== 'win32') {
      try {
        fs.unlinkSync(this.path)
      } catch {
        /* ignore */
      }
    }
    this.log('[pipe] closed')
  }
}
