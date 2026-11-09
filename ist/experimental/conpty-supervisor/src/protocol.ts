/**
 * Control protocol (PLAN §2.3). JSON-line request/response over a net socket
 * (Windows named pipe `\\.\pipe\ist-terminal-supervisor` / POSIX unix socket).
 *
 * The transport is OS-agnostic: Node's `net` server/client speaks both named pipes and
 * unix sockets via the same `listen(path)` / `connect(path)` API — so the IPC layer is
 * fully developed and tested on Linux.
 */

export interface SessionMeta {
  name: string
  pid: number
  cwd?: string
  createdAt: string
  cols: number
  rows: number
  /** Router (0.5.4+) list rows: pid of the detached host process that owns this session's pty. */
  hostPid?: number
}

export type Request =
  | { id: number; op: 'create'; name: string; command: string; args?: string[]; cwd?: string; env?: Record<string, string>; cols?: number; rows?: number; logFile?: string; title?: string }
  | { id: number; op: 'send'; name: string; data: string; enter?: boolean; asKeyName?: boolean }
  | { id: number; op: 'sendText'; name: string; text: string; bracketed?: boolean }
  | { id: number; op: 'capture'; name: string; lines?: number; ansi?: boolean; joinWrapped?: boolean }
  | { id: number; op: 'has'; name: string }
  | { id: number; op: 'list' }
  | { id: number; op: 'kill'; name: string }
  | { id: number; op: 'rename'; name: string; newName: string; logFile?: string; title?: string }
  | { id: number; op: 'resize'; name: string; cols: number; rows: number }
  | { id: number; op: 'setenv'; name: string; env: Record<string, string> }
  | { id: number; op: 'subscribe'; name: string }
  /** `subId` = the `id` of the subscribe request to cancel (omitted → legacy no-op). */
  | { id: number; op: 'unsubscribe'; name: string; subId?: number }
  | { id: number; op: 'logStart'; name: string; file: string; format?: 'raw' | 'rendered' }
  | { id: number; op: 'logStop'; name: string; format?: 'raw' | 'rendered' }
  | { id: number; op: 'ping' }
  /** ≥0.4.0: capability handshake → HelloInfo. Older daemons answer `unknown op` (= protocol 0). */
  | { id: number; op: 'hello' }
  /**
   * Router: scope 'control' (default) = control plane only, hosts survive, the watchdog respawns it;
   * 'all' (feature `shutdown.scope`) = kill every session + host, router and watchdog end.
   * A host (daemon.js) ignores scope and exits. Older routers ignore scope (= 'control').
   */
  | { id: number; op: 'shutdown'; scope?: 'control' | 'all' }

export type Response =
  | { id: number; ok: true; result?: unknown }
  | { id: number; ok: false; error: string; code?: string }
  /** Async push for stream subscriptions (id echoes the subscribe request id). */
  | { id: number; push: 'data'; name: string; chunk: string }
  | { id: number; push: 'exit'; name: string; exitCode: number }

export interface CreateResult {
  pid: number
  meta: SessionMeta
}
export interface CaptureResultWire {
  content: string
  ansi?: string
  lineCount: number
  capturedAt: string
}

/**
 * Wire protocol version (R-CAP). 0 = a daemon without `hello` (≤0.3.x): a client cannot know which
 * optional request fields it honours (an old daemon silently ignores e.g. `sendText.bracketed`), so
 * it must treat every feature below as ABSENT (fail-closed).
 */
export const PROTOCOL_VERSION = 1

/**
 * Optional behaviours this protocol version honours — named `<op>.<field>` where a request field
 * would otherwise be silently ignored by an older peer.
 */
export const PROTOCOL_FEATURES = [
  'sendText.bracketed', // DECSET 2004-aware bracketed paste
  'send.keyName', // tmux key names → VT bytes, unknown names rejected
  'capture.joinWrapped',
  'capture.ansiLines', // `ansi` honours `lines`
  'log.raw', // logStart/logStop format 'raw'
  'log.rendered', // logStart/logStop format 'rendered'
  'create.logFile', // server-side rendered transcript from creation
  'subscribe.release', // unsubscribe{subId} releases server-side subscriptions
  'shutdown.scope', // shutdown{scope:'all'} ends sessions, router and watchdog (router only)
  'session.endOnExit', // 0.5: a session whose process exited is removed (has=false, send/capture → SessionNotFoundError)
  'create.title', // 0.6: caller-formatted OSC-0 tab title (default: session name)
  'rename.title', // 0.6: new display title on rename (default: the new session name)
] as const
export type ProtocolFeature = (typeof PROTOCOL_FEATURES)[number]

export interface HelloInfo {
  protocol: number
  features: string[]
  /** 0.5+: pid of the answering process (router or host) — lets the router verify a host's identity. */
  pid?: number
}

export const DEFAULT_PIPE_WINDOWS ='\\\\.\\pipe\\ist-terminal-supervisor'
export const DEFAULT_SOCK_POSIX = '/tmp/ist-terminal-supervisor.sock'

export function defaultPipePath(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? DEFAULT_PIPE_WINDOWS : DEFAULT_SOCK_POSIX
}

/** Frame a message as a single JSON line. */
export function encodeMessage(msg: Request | Response): string {
  return JSON.stringify(msg) + '\n'
}

/**
 * Stateful newline-delimited JSON decoder. Feed chunks, get complete messages.
 */
export class LineDecoder<T> {
  private buf = ''
  /** Optional hook to report a malformed line (skipped, not thrown). */
  constructor(private readonly onError?: (line: string, err: unknown) => void) {}
  push(chunk: string): T[] {
    this.buf += chunk
    const out: T[] = []
    let idx: number
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx)
      this.buf = this.buf.slice(idx + 1)
      if (!line.trim()) continue
      // HARDENING: a single malformed line must NOT throw out of push(). Previously one bad
      // JSON line threw, and the caller's catch discarded the WHOLE chunk — losing every valid
      // message buffered after it (→ pending request never resolves → client hang). Skip the
      // bad line, report it, and keep decoding the rest. Valid streams are unaffected.
      try {
        out.push(JSON.parse(line) as T)
      } catch (err) {
        this.onError?.(line, err)
      }
    }
    return out
  }
}
