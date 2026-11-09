/**
 * ConsoleAttachBridge — the OS-agnostic core of ConPTY interactive attach.
 *
 * Bridges a local console (raw/VT) to a supervisor-daemon session over the control pipe:
 *   pty output  --subscribe-->  stdout   (live stream)
 *   stdin keys  --sendText--->  pty      (raw forward)
 *   console resize -----------> pty resize (feature-detected)
 *   Ctrl-] --------------------> detach (session kept alive)
 *
 * Everything is injected (AttachClient / ConsoleController / stdin / stdout) so the full control
 * flow is unit-tested on Linux with fakes — the only genuinely Windows-specific piece is
 * WindowsConsole, and even that leans on Node's built-in raw mode.
 *
 * See PLAN-conpty-attach-poc.md §4.
 */

import { containsDetach, DETACH_CTRL_RBRACKET, VT_CLEAR_HOME } from './keys.js'
import { diagEnabled, appendDiagFile } from './diag.js'
import type {
  AttachClient,
  ConsoleController,
  ExitReason,
  InputSource,
  OutputSink,
} from './types.js'

/**
 * Matches an OSC window/tab-title escape: `ESC ] {0|1|2} ; <text> (BEL | ST)`. Used to rewrite the
 * child CLI's title to the session name so the tab always shows the session label (F1).
 */
// eslint-disable-next-line no-control-regex
const TITLE_OSC = /\x1b\][012];[^\x07\x1b]*(?:\x07|\x1b\\)/g

export interface ConsoleAttachBridgeOptions {
  client: AttachClient
  /** Resolved session name (e.g. `ist--foo`) — caller does any name resolution. */
  name: string
  stdin: InputSource
  stdout: OutputSink
  console: ConsoleController
  /** Detach key byte. Default Ctrl-] (0x1d). */
  detachByte?: number
  /** Diagnostic sink (default: stderr). Kept injectable so tests can assert notices. */
  log?: (msg: string) => void
  /**
   * P3: build a fresh, connected client after the connection was lost (router restart). Omitted →
   * a lost connection ends the attach with 'error'.
   */
  reconnect?: () => Promise<AttachClient>
  /** P3: give up reconnecting after this long. Default 30 s. */
  reconnectTimeoutMs?: number
  /** P3: delay between reconnect attempts. Default 300 ms. */
  reconnectIntervalMs?: number
  /**
   * A6: rewrite a bare LF (no CR before it) in the live stream to `ESC D` (IND: down one row, column
   * kept). ConPTY emits bare LFs assuming VT semantics (column kept), but a conhost stdout without
   * DISABLE_NEWLINE_AUTO_RETURN (libuv never sets it) treats LF as CR+LF and writes from column 0 —
   * the "text missing at the line start after Esc" defect. Default: true on win32.
   */
  bareLfAsIndex?: boolean
  /**
   * Tab/window title to force on every child OSC 0/1/2 title escape (F1). The caller owns the
   * display format (e.g. a CLI badge + session name); this package only relays it verbatim
   * (control characters stripped so the OSC cannot be broken). Omitted/empty → the session name
   * without the `ist--` prefix (pre-0.3 behaviour).
   */
  title?: string
}

/** Strip C0/C1 control chars (BEL, ESC, CSI …) so a caller-provided title cannot terminate/inject an OSC. */
function sanitizeTitle(t: string): string {
  // eslint-disable-next-line no-control-regex
  return t.replace(/[\x00-\x1f\x7f-\x9f]/g, '')
}

/** Initial/re-paint text: captured rows are '\n'-joined → explicit CR+LF so each row starts at column 0. */
function paintText(text: string): string {
  return text.replace(/\r?\n/g, '\r\n')
}

/** The error means the session is gone (ended / removed), not a transport problem. */
function isSessionGone(err: unknown): boolean {
  const e = err as { code?: unknown; name?: unknown; message?: unknown } | undefined
  if (e?.code === 'SessionNotFoundError' || e?.name === 'SessionNotFoundError') return true
  // pre-0.5 supervisors keep an exited session; its dead pty rejects resize like this
  return /session not found|already exited|has exited/i.test(String(e?.message ?? ''))
}

function isConnectionLost(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | undefined
  return e?.code === 'ConnectionClosed' || /not connected|connection closed/i.test(String(e?.message ?? ''))
}

export class ConsoleAttachBridge {
  private client: AttachClient
  private readonly name: string
  private readonly stdin: InputSource
  private readonly stdout: OutputSink
  private readonly console: ConsoleController
  private readonly detachByte: number
  private readonly log: (msg: string) => void

  private settled = false
  private resolveRun?: (reason: ExitReason) => void
  private disposeResize?: () => void
  private onData?: (chunk: Buffer | string) => void
  private inRaw = false
  private resizeWarned = false
  /** F2 diagnostic: total stdin bytes forwarded to the session (distinguishes "no input" vs "not delivered"). */
  private forwardedBytes = 0
  /** E2: a resize failed for a reason other than the session ending → stop sending resizes. */
  private resizeBroken = false
  /** True once the live stream is subscribed (the attach is fully up). */
  private attached = false
  private everAttached = false
  /** E2: the session was found ended while attaching (attach() turns this into a SessionExited error). */
  endedBeforeAttach = false
  /** The session did not exist at attach time (attach() rejects with SessionNotFoundError). */
  notFound = false
  private readonly reconnect?: () => Promise<AttachClient>
  private readonly reconnectTimeoutMs: number
  private readonly reconnectIntervalMs: number
  private reconnecting = false
  private disposeClose?: () => void
  /** Keys typed while reconnecting (flushed once the session is back). */
  private pendingInput = ''
  private readonly bareLfAsIndex: boolean
  /** A6: the previous relayed chunk ended with CR (a CR+LF split across chunks is not bare). */
  private prevEndsCR = false
  /** F1: the tab title forced onto child OSC title escapes. */
  private readonly title: string

  constructor(opts: ConsoleAttachBridgeOptions) {
    this.client = opts.client
    this.name = opts.name
    this.stdin = opts.stdin
    this.stdout = opts.stdout
    this.console = opts.console
    this.detachByte = opts.detachByte ?? DETACH_CTRL_RBRACKET
    this.log = opts.log ?? ((m) => process.stderr.write(`[conpty-attach] ${m}\n`))
    this.reconnect = opts.reconnect
    this.reconnectTimeoutMs = opts.reconnectTimeoutMs ?? 30_000
    this.reconnectIntervalMs = opts.reconnectIntervalMs ?? 300
    this.bareLfAsIndex = opts.bareLfAsIndex ?? process.platform === 'win32'
    const t = opts.title !== undefined ? sanitizeTitle(opts.title) : ''
    this.title = t.length > 0 ? t : this.display
  }

  private get display(): string {
    return this.name.replace(/^ist--/, '')
  }

  /**
   * Attach and block until detach or session exit. Resolves with the reason. On any error after
   * raw mode is entered, the console is always restored (teardown is idempotent).
   */
  run(): Promise<ExitReason> {
    return new Promise<ExitReason>((resolve) => {
      this.resolveRun = resolve
      void this.start().catch((err) => {
        this.log(`attach error: ${(err as Error).message}`)
        this.settle('error')
      })
    })
  }

  /** F2 diagnostic emit (env-gated): to the injected log AND the temp diag file. No-op unless enabled. */
  private diag(msg: string): void {
    if (!diagEnabled()) return
    this.log(msg)
    appendDiagFile(msg)
  }

  private async start(): Promise<void> {
    // F2 live diagnostic: record entry + this process's console-input state BEFORE has(), so a real
    // attach reveals the launch-path stdin context even if the session lookup fails.
    if (diagEnabled()) {
      this.diag(`attach start name=${this.name}`)
      const st = this.console.inputState?.()
      if (st) this.diag(`console inputState isTTY=${st.isTTY} setRawMode=${st.hasSetRawMode} isRaw=${st.isRaw}`)
    }

    // 1. Verify the session exists BEFORE touching the console (no mode change on failure).
    const exists = await this.client.has(this.name)
    if (!exists) {
      this.notFound = true
      throw Object.assign(new Error(`session not found: ${this.name}`), { code: 'SessionNotFoundError' })
    }
    this.watchClose(this.client)

    // 2. Enter raw/VT mode. From here, every exit path must restore().
    this.console.enterRaw()
    this.inRaw = true

    // 2b. Initial size sync (L1 fix, 2026-09): the pty is created at the 80×24 default and only a
    //     console RESIZE event used to propagate geometry — so an attach from a differently-sized
    //     terminal (e.g. a web terminal at 137×13) left TUIs (Ink/claude) mis-rendered until the
    //     window was dragged. Push the current console size once, BEFORE the capture-paint, so the
    //     repaint happens at the right geometry. Clients without a resize op stay silent here (the
    //     one-time "resize ignored" warning is still reserved for an actual resize event).
    await this.handleResize({ initial: true })

    // 3. Paint the CURRENT screen — subscribe() streams only FUTURE bytes, so without this the
    //    user would attach to a blank console until the next pty output.
    try {
      const cap = await this.client.capture(this.name, { ansi: true })
      this.stdout.write(VT_CLEAR_HOME + paintText(cap.ansi ?? cap.content))
    } catch (err) {
      this.log(`initial capture failed (continuing): ${(err as Error).message}`)
    }

    // 4. Wire the INPUT path FIRST — raw key forward + detach detection + resize. The input path
    //    (stdin → client.sendText → supervisor → pty.write) MUST NOT be gated on the output
    //    subscribe below. F2 root cause: with input wired AFTER `await subscribe`, a slow/stalled
    //    daemon output stream leaves the screen painted (step 3) but keystrokes never forwarded —
    //    the exact "screen paints but attach is read-only" symptom. Attaching input here makes it
    //    live as soon as the console is raw, independent of the output stream's readiness.
    this.onData = (chunk) => this.handleInput(chunk)
    this.stdin.on('data', this.onData)
    this.disposeResize = this.console.onResize(() => void this.handleResize())

    // 5. Live output stream + session-exit signal (LAST — output relayed on a best-effort basis
    //    relative to input). A subscribe rejection still settles('error') via run()'s catch.
    await this.subscribeLive()
  }

  /** Subscribe the live stream; a session found gone here ends the attach as 'session-exit'. */
  private async subscribeLive(): Promise<void> {
    const client = this.client
    try {
      await client.subscribe(
        this.name,
        (chunk) => {
          if (this.client === client) this.relayOutput(chunk)
        },
        () => {
          if (this.client === client) this.sessionEnded()
        },
      )
    } catch (err) {
      if (isSessionGone(err)) return this.sessionEnded()
      if (isConnectionLost(err) && this.reconnect) return // the close handler reconnects
      throw err
    }
    this.attached = true
    this.everAttached = true
  }

  /** E2: the session ended (exit push, or an op found it gone). */
  private sessionEnded(): void {
    if (this.settled) return
    if (!this.everAttached) this.endedBeforeAttach = true
    this.settle('session-exit')
  }

  private watchClose(client: AttachClient): void {
    this.disposeClose?.()
    this.disposeClose = client.onClose?.(() => void this.onConnectionLost(client))
  }

  /**
   * P3: the router went away (restart). Reconnect, confirm the session still exists, then repaint
   * and re-subscribe. Session gone → 'session-exit'; no reconnect factory / timeout → 'error'.
   */
  private async onConnectionLost(lost: AttachClient): Promise<void> {
    if (this.settled || this.client !== lost || this.reconnecting) return
    if (!this.reconnect) {
      this.log('connection to the supervisor lost')
      return this.settle('error')
    }
    this.reconnecting = true
    this.attached = false
    const deadline = Date.now() + this.reconnectTimeoutMs
    let lastErr: unknown
    while (!this.settled && Date.now() < deadline) {
      try {
        const next = await this.reconnect()
        if (this.settled) {
          next.close?.()
          return
        }
        if (!(await next.has(this.name))) {
          next.close?.()
          this.reconnecting = false
          return this.sessionEnded()
        }
        this.client = next
        try {
          lost.close?.()
        } catch {
          /* already closed */
        }
        this.watchClose(next)
        this.reconnecting = false
        await this.handleResize({ initial: true })
        try {
          const cap = await next.capture(this.name, { ansi: true })
          this.stdout.write(VT_CLEAR_HOME + paintText(cap.ansi ?? cap.content))
        } catch {
          /* repaint is best-effort */
        }
        await this.subscribeLive()
        if (this.pendingInput) {
          const text = this.pendingInput
          this.pendingInput = ''
          this.forward(text)
        }
        return
      } catch (err) {
        lastErr = err
        if (isSessionGone(err)) {
          this.reconnecting = false
          return this.sessionEnded()
        }
        await new Promise((r) => setTimeout(r, this.reconnectIntervalMs))
      }
    }
    this.reconnecting = false
    if (!this.settled) {
      this.log(`reconnect failed: ${(lastErr as Error | undefined)?.message ?? 'timeout'}`)
      this.settle('error')
    }
  }

  /**
   * Relay a pty-output chunk to the terminal, forcing the tab title to the display title (F1).
   *
   * The child CLI (e.g. claude) continuously emits its OWN OSC title (`ESC ]0; ✳ Claude Code BEL`)
   * which would otherwise win the terminal tab — leaving the user without the session label (and,
   * before any title is emitted, the tab shows the process name "node"). We rewrite every OSC 0/1/2
   * title escape in the relayed stream to `ESC ]0; <title> BEL` (opts.title, default the session name),
   * so the tab ALWAYS shows the caller's label regardless of what the child sets. Non-title bytes pass through untouched.
   */
  private relayOutput(chunk: string): void {
    // Caller-provided display title (opts.title), else the clean session name (drop the framework `ist--` prefix) so the tab reads `demo`,
    // not `ist--demo` — matching the session name the user typed.
    let titled = chunk.replace(TITLE_OSC, `\x1b]0;${this.title}\x07`)
    if (this.bareLfAsIndex && titled.length > 0) {
      const src = titled
      const prevCR = this.prevEndsCR
      titled = src.replace(/\n/g, (_m, off: number) => ((off > 0 ? src[off - 1] === '\r' : prevCR) ? '\n' : '\x1bD'))
      this.prevEndsCR = src.endsWith('\r')
    }
    this.stdout.write(titled)
  }

  private handleInput(chunk: Buffer | string): void {
    if (this.settled) return
    if (containsDetach(chunk, this.detachByte)) {
      // Detach: leave WITHOUT killing. We forward nothing (the detach key is consumed here).
      this.settle('detach')
      return
    }
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (diagEnabled()) {
      this.forwardedBytes += Buffer.byteLength(text, 'utf8')
      const hex = Buffer.from(text, 'utf8').toString('hex').slice(0, 24)
      this.diag(`forward stdin→pty total=${this.forwardedBytes} lastHex=${hex}`)
    }
    if (this.reconnecting) {
      if (this.pendingInput.length < 65536) this.pendingInput += text
      return
    }
    this.forward(text)
  }

  private forward(text: string): void {
    // Fire-and-forget: interactive latency matters more than confirming each keystroke. A send
    // failure (e.g. session died) surfaces via the exit push or the next op; we settle on error.
    const client = this.client
    void client.sendText(this.name, text).catch((err) => {
      if (this.settled || this.client !== client) return
      if (isSessionGone(err)) return this.sessionEnded()
      if (isConnectionLost(err) && this.reconnect) {
        if (this.pendingInput.length < 65536) this.pendingInput += text
        return
      }
      this.log(`sendText failed: ${(err as Error).message}`)
      this.settle('error')
    })
  }

  /**
   * Push the console's current size to the session. Never rejects (failures are logged). Event
   * callers fire-and-forget; start() awaits the initial sync so the capture-paint follows it.
   */
  private async handleResize(opts: { initial?: boolean } = {}): Promise<void> {
    if (this.settled || this.resizeBroken || this.reconnecting) return
    if (typeof this.client.resize === 'function') {
      let size: { cols: number; rows: number }
      try {
        size = this.console.size()
      } catch (err) {
        this.log(`console size failed: ${(err as Error).message}`)
        return
      }
      const client = this.client
      try {
        await client.resize!(this.name, size.cols, size.rows)
      } catch (err) {
        if (this.settled || this.client !== client) return
        // E2: a dead session must end the attach, not produce a "resize failed" per drag event.
        let gone = isSessionGone(err)
        if (!gone && !isConnectionLost(err)) gone = !(await client.has(this.name).catch(() => true))
        if (gone) return this.sessionEnded()
        if (isConnectionLost(err)) return // reconnect path re-syncs the size
        this.resizeBroken = true
        this.log(`${opts.initial ? 'initial ' : ''}resize failed: ${(err as Error).message} (resize disabled for this attach)`)
      }
    } else if (!opts.initial && !this.resizeWarned) {
      // Transparent gap — no silent no-op. Warn once (per attach) to avoid log spam on drag-resize.
      this.resizeWarned = true
      this.log(
        'resize ignored: supervisor daemon has no `resize` wire op yet ' +
          '(see PLAN-conpty-attach-poc.md §2.1). Session geometry unchanged.',
      )
    }
  }

  /** Idempotent teardown → resolve the run() promise exactly once. */
  private settle(reason: ExitReason): void {
    if (this.settled) return
    this.settled = true
    this.diag(`settle reason=${reason} forwardedBytesTotal=${this.forwardedBytes}`)

    if (this.onData) {
      this.stdin.off('data', this.onData)
      this.onData = undefined
    }
    if (this.disposeResize) {
      try {
        this.disposeResize()
      } catch {
        /* best-effort */
      }
      this.disposeResize = undefined
    }
    this.disposeClose?.()
    this.disposeClose = undefined
    const wasRaw = this.inRaw
    if (this.inRaw) {
      try {
        this.console.restore()
      } catch (err) {
        this.log(`console restore failed: ${(err as Error).message}`)
      }
      this.inRaw = false
    }
    // A4/E2: leave the cursor on a fresh line at the bottom and say why the attach ended (tmux:
    // `[detached (from session x)]` / `[exited]`).
    if (wasRaw && (reason === 'detach' || reason === 'session-exit')) {
      let rows = 0
      try {
        rows = this.console.size().rows
      } catch {
        /* unknown size → just a newline */
      }
      const bottom = rows > 0 ? `\x1b[${rows};1H` : ''
      const msg = reason === 'detach' ? `[detached from ${this.display}]` : '[session exited]'
      try {
        this.stdout.write(`\x1b[0m${bottom}\r\n${msg}\r\n`)
      } catch {
        /* best-effort */
      }
    }

    this.resolveRun?.(reason)
    this.resolveRun = undefined
  }
}
