/**
 * Supervisor — the OS-agnostic terminal-session engine ("Windows-side mini tmux server").
 *
 * Owns every session's pty from birth (PLAN §2). Per session it keeps:
 *   - the pty (via injected IPtyModule — node-pty on real runs, FakePty in unit tests)
 *   - a ScreenBuffer (@xterm/headless) fed by pty.onData → capture fidelity
 *   - a subscriber set for stream (pipe-pane equivalent onData tee)
 *
 * All logic here is platform-independent. The two OS-specific pieces (ConPTY prebuilt load,
 * process-tree kill) are injected (ptyModule, killStrategy). This is what lets us develop
 * and integration-test the whole engine on Linux with real ptys, and reserve Windows node
 * for ConPTY-edge E2E only (owner directive).
 */

import * as fs from 'fs'
import { ScreenBuffer } from './ScreenBuffer.js'
import { keyNameToBytes } from './keys.js'
import { defaultKillStrategy, type KillStrategy } from './kill.js'
import { loadNodePty, type IPty, type IPtyModule } from './pty-types.js'
import type { SessionMeta, CaptureResultWire } from './protocol.js'

/** Scrollback rows included in the server-side log transcript (matches the capture seed depth). */
const LOG_SCROLLBACK_LINES = 2000
/**
 * F2: emulator scrollback depth for the ScreenBuffer. Matches the plain `.txt` render depth
 * (LOG_SCROLLBACK_LINES) AND Linux `tmux capture-pane -S -2000`, so the consumer-facing plain
 * transcript carries the same history depth on both platforms.
 */
const SCREEN_SCROLLBACK_LINES = 2000
/**
 * F2: raw companion log safety cap (Linux PipePaneProcessor parity). When the unbounded raw
 * append file exceeds this, it is truncated to empty and appending continues — bounding disk use
 * while the plain `.txt` (consumer-facing) keeps its own scrollback-depth view.
 */
const RAW_LOG_MAX_BYTES = 50 * 1024 * 1024

export interface SupervisorOptions {
  /** Injected pty module. Defaults to lazily-loaded node-pty. */
  ptyModule?: IPtyModule
  /** Injected kill strategy. Defaults to platform default (win32 → taskkill /T /F). */
  killStrategy?: KillStrategy
  /** Force platform for the default kill strategy (tests). */
  platform?: NodeJS.Platform
  /** node-pty Windows knob: use the newer ConPTY DLL path. Default false (spike default). */
  useConptyDll?: boolean
  /** Default shell when create() gives no command. */
  defaultShell?: string
  /** F2: raw companion log safety cap (bytes). Defaults to RAW_LOG_MAX_BYTES; small values for tests. */
  rawLogMaxBytes?: number
  /**
   * E1 (0.5): called after a session is gone from the supervisor — its process exited ('exit',
   * with the exit code) or it was killed ('kill'). The daemon's host mode uses it to end the host.
   */
  onSessionEnd?: (name: string, reason: 'exit' | 'kill', exitCode?: number) => void
}

export interface CreateOptions {
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  cols?: number
  rows?: number
  /**
   * Optional server-side log file. When set, the HOST writes the rendered transcript (screen +
   * scrollback) to this path on a 50ms debounce, fed by pty.onData — a persistent, pipe-pane-
   * equivalent tee that lives as long as the session (host) does. This is what makes a DETACHED
   * session keep logging after the creating client exits (the client-side stream processor dies
   * with it). Additive/optional: omit → no server-side logging (byte-identical to before).
   */
  logFile?: string
  /**
   * Display title pushed as the OSC-0 tab title (subscribe / rename). Caller-formatted (e.g. a CLI
   * badge + session name) and emitted verbatim, control characters stripped. Omitted → the session
   * name (pre-0.6 behaviour). The supervisor never builds a title itself.
   */
  title?: string
}

type StreamSink = (chunk: string) => void

interface Session {
  name: string
  /** Caller-provided display title (sanitized); undefined → the session name. */
  title?: string
  pty: IPty
  screen: ScreenBuffer
  meta: SessionMeta
  subscribers: Set<StreamSink>
  exited: boolean
  exitCode?: number
  onExitCbs: Set<(code: number) => void>
  /** Server-side log tee (W1(b)): destination file + pending debounce timer. */
  logFile?: string
  logTimer?: ReturnType<typeof setTimeout>
  /**
   * F2: raw companion log (Linux RAW_FILE parity). Full, unbounded transcript of raw pty output
   * appended as it arrives — the history archive the bounded plain `.txt` render cannot hold.
   */
  rawLogPath?: string
  rawLogFd?: number
  rawLogBytes?: number
  /**
   * Explicit RAW output tap started at runtime by startLog(format:'raw') — the tmux `pipe-pane
   * 'cat >> file'` equivalent. Independent of the create-time logFile/companion pair.
   */
  rawTap?: { path: string; fd: number; bytes: number }
}

/** Output-log format: 'raw' = pty bytes appended (pipe-pane), 'rendered' = plain transcript (+ .raw companion). */
export type LogFormat = 'raw' | 'rendered'

export class SessionNotFoundError extends Error {
  constructor(name: string) {
    super(`session not found: ${name}`)
    this.name = 'SessionNotFoundError'
  }
}
export class SessionExistsError extends Error {
  constructor(name: string) {
    super(`session already exists: ${name}`)
    this.name = 'SessionExistsError'
  }
}

export class Supervisor {
  private readonly sessions = new Map<string, Session>()
  private readonly ptyModule: IPtyModule
  private readonly killStrategy: KillStrategy
  private readonly useConptyDll: boolean
  private readonly defaultShell: string
  private readonly rawLogMaxBytes: number
  private readonly onSessionEnd: NonNullable<SupervisorOptions['onSessionEnd']>
  /** Kill strategies still running (win32 taskkill) — awaited by settled() before a host exits. */
  private readonly pendingKills = new Set<Promise<void>>()

  constructor(opts: SupervisorOptions = {}) {
    this.ptyModule = opts.ptyModule ?? lazyPty()
    this.killStrategy = opts.killStrategy ?? defaultKillStrategy(opts.platform)
    this.useConptyDll = opts.useConptyDll ?? false
    this.rawLogMaxBytes = opts.rawLogMaxBytes ?? RAW_LOG_MAX_BYTES
    this.onSessionEnd = opts.onSessionEnd ?? (() => {})
    this.defaultShell =
      opts.defaultShell ?? ((opts.platform ?? process.platform) === 'win32' ? 'cmd.exe' : 'bash')
  }

  // ---- lifecycle ----

  create(name: string, opts: CreateOptions = {}): SessionMeta {
    if (this.sessions.has(name)) throw new SessionExistsError(name)
    const cols = opts.cols ?? 80
    const rows = opts.rows ?? 24
    // HIGH fix: use `||` not `??` — the daemon pipe-client sends `command ?? ''` (empty string,
    // not undefined), which `??` would pass straight to pty.spawn('') and fail. Treat an empty/
    // missing command as "spawn the default shell" (matches tmux new-session with no command).
    const command = opts.command || this.defaultShell
    // Current-session marker (owner ruling #1): stamp IST_SESSION_NAME into every session's env so
    // a process running inside it can identify its OWN session without `tmux display-message`
    // (which does not exist on win32). Set unconditionally — the supervisor is the ConPTY engine
    // but is DI-tested on Linux, so a single unified injection covers both platforms. This is the
    // value `ConPtyBackend.getCurrentSession()` reads. Non-destructive: purely additive to the env.
    const baseEnv = opts.env ?? (process.env as Record<string, string>)
    const env: Record<string, string> = { ...baseEnv, IST_SESSION_NAME: name }
    const pty = this.ptyModule.spawn(command, opts.args ?? [], {
      name: 'xterm-color',
      cols,
      rows,
      cwd: opts.cwd,
      env,
      useConpty: true,
      useConptyDll: this.useConptyDll,
    })
    const screen = new ScreenBuffer({ cols, rows, scrollback: SCREEN_SCROLLBACK_LINES })
    const meta: SessionMeta = {
      name,
      pid: pty.pid,
      cwd: opts.cwd,
      createdAt: new Date().toISOString(),
      cols,
      rows,
    }
    const session: Session = {
      name,
      title: cleanTitle(opts.title),
      pty,
      screen,
      meta,
      subscribers: new Set(),
      exited: false,
      onExitCbs: new Set(),
      logFile: opts.logFile,
    }
    // F2: open the raw companion append stream (full-history archive, Linux RAW_FILE parity).
    if (session.logFile) this.openRawLog(session)
    pty.onData((data) => {
      screen.write(data)
      // W1(b): server-side log tee — persists independent of any client's lifetime.
      if (session.logFile) this.scheduleLogFlush(session)
      // F2: append raw output to the companion file — unbounded full history the bounded plain
      // `.txt` render cannot retain (its emulator scrollback trims). Consumer-facing format unchanged.
      this.appendRawLog(session, data)
      this.appendRawTap(session, data)
      for (const sink of session.subscribers) {
        try {
          sink(data)
        } catch {
          /* a bad sink must not break capture */
        }
      }
    })
    pty.onExit(({ exitCode }) => {
      session.exited = true
      session.exitCode = exitCode
      // Final log flush so the last output before exit is persisted.
      if (session.logTimer) {
        clearTimeout(session.logTimer)
        session.logTimer = undefined
      }
      this.flushLog(session)
      // F2: close the raw companion stream — the pty produces no more output.
      this.closeRawLog(session)
      this.closeRawTap(session)
      for (const cb of session.onExitCbs) {
        try {
          cb(exitCode)
        } catch {
          /* ignore */
        }
      }
      // E1/E3 (0.5, tmux parity: the pane closes when its process ends): drop the ended session so
      // has/list stop reporting it, send/capture fail with SessionNotFoundError, and the name can
      // be created again. Skipped when kill() already removed it.
      if (this.sessions.get(session.name) === session) {
        this.sessions.delete(session.name)
        session.subscribers.clear()
        session.onExitCbs.clear()
        session.screen.dispose()
        this.notifyEnd(session.name, 'exit', exitCode)
      }
    })
    this.sessions.set(name, session)
    // F1 (NOTE-win32-live-findings): the Windows Terminal tab title is set by an OSC-0 escape on
    // the OUTPUT stream (what a terminal-facing consumer relays). It is emitted when a consumer
    // SUBSCRIBES (see subscribe()) — not at create (no subscribers yet) and never to pty input.
    return meta
  }

  /** W1(b): debounced (50ms) server-side log flush — writes the full rendered transcript. */
  private scheduleLogFlush(s: Session): void {
    if (s.logTimer) return
    s.logTimer = setTimeout(() => {
      s.logTimer = undefined
      this.flushLog(s)
    }, 50)
  }

  private flushLog(s: Session): void {
    if (!s.logFile) return
    try {
      fs.writeFileSync(s.logFile, s.screen.renderPlainWithScrollback(LOG_SCROLLBACK_LINES))
    } catch {
      /* best-effort: log dir may have been renamed/removed, disk full, etc. */
    }
  }

  // ---- F2: raw companion log (Linux RAW_FILE parity) ----

  /** Derive the raw companion path from the plain `.txt` log path (sibling `.raw`). */
  private rawPathFor(logFile: string): string {
    return logFile.endsWith('.txt') ? `${logFile.slice(0, -4)}.raw` : `${logFile}.raw`
  }

  /**
   * Open the raw append fd (O_APPEND → full history preserved across restarts/reattach). Uses a
   * synchronous fd + writeSync rather than a WriteStream so writes are immediately on disk — the
   * rename copy (F2-b) and post-exit reads never race an unflushed async buffer.
   */
  private openRawLog(s: Session): void {
    if (!s.logFile) return
    try {
      const rawPath = this.rawPathFor(s.logFile)
      s.rawLogPath = rawPath
      let existing = 0
      try {
        existing = fs.statSync(rawPath).size
      } catch {
        /* file not yet created — starts at 0 */
      }
      s.rawLogBytes = existing
      s.rawLogFd = fs.openSync(rawPath, 'a')
    } catch {
      /* best-effort: no raw archive if the dir is missing / not writable */
    }
  }

  /** Append raw pty output; truncate-and-continue past the safety cap (Linux PipePaneProcessor). */
  private appendRawLog(s: Session, data: string): void {
    if (s.rawLogFd === undefined) return
    try {
      const bytes = Buffer.byteLength(data, 'utf8')
      if ((s.rawLogBytes ?? 0) + bytes > this.rawLogMaxBytes) {
        // Safety-truncate to empty and continue (matches Linux raw-file 50MB behavior). The plain
        // `.txt` keeps its own scrollback-depth view, so live consumers are unaffected. O_APPEND
        // makes the next write land at offset 0 after truncation.
        fs.ftruncateSync(s.rawLogFd, 0)
        s.rawLogBytes = 0
      }
      fs.writeSync(s.rawLogFd, data)
      s.rawLogBytes = (s.rawLogBytes ?? 0) + bytes
    } catch {
      /* best-effort */
    }
  }

  /** Close the raw fd (pty exit / kill). */
  private closeRawLog(s: Session): void {
    if (s.rawLogFd === undefined) return
    try {
      fs.closeSync(s.rawLogFd)
    } catch {
      /* ignore */
    }
    s.rawLogFd = undefined
  }

  /**
   * F2-(b): move the raw companion to the new log path on rename. Close the old fd (all writes are
   * synchronous, so the old file is complete on disk), copy the accumulated history to the new
   * `.raw` path, then reopen the append fd there. Best-effort: if the old file is gone (dir already
   * moved) the copy is skipped and appending resumes fresh at the new path.
   */
  private retargetRawLog(s: Session, newLogFile: string): void {
    const newRawPath = this.rawPathFor(newLogFile)
    if (s.rawLogPath === newRawPath) return
    const oldRawPath = s.rawLogPath
    this.closeRawLog(s)
    try {
      if (oldRawPath && oldRawPath !== newRawPath && fs.existsSync(oldRawPath)) {
        fs.copyFileSync(oldRawPath, newRawPath)
      }
    } catch {
      /* best-effort: keep going and append from here even if history copy failed */
    }
    // Reopen at the new path (openRawLog seeds rawLogBytes from the copied file's size).
    s.logFile = newLogFile
    this.openRawLog(s)
  }

  // ---- runtime output logs (tmux pipe-pane equivalent) ----

  /**
   * Start a server-side output log on a LIVE session (additive; create-time `logFile` unchanged).
   *   'raw'      → append every pty output chunk to `file` (tmux `pipe-pane 'cat >> file'`), with
   *                the same truncate-and-continue cap as the raw companion. Replaces a prior tap.
   *   'rendered' → the create-time logFile behaviour, retargeted to `file`: debounced plain
   *                transcript + sibling `.raw` companion. Replaces a prior rendered log.
   */
  startLog(name: string, file: string, format: LogFormat = 'raw'): void {
    const s = this.require(name)
    if (format === 'raw') {
      this.closeRawTap(s)
      let bytes = 0
      try {
        bytes = fs.statSync(file).size
      } catch {
        /* new file */
      }
      s.rawTap = { path: file, fd: fs.openSync(file, 'a'), bytes }
      return
    }
    this.stopRendered(s)
    s.logFile = file
    this.openRawLog(s)
    this.flushLog(s) // seed the transcript with the current screen
  }

  /** Stop a runtime/create-time output log. `format` omitted → stop both kinds. */
  stopLog(name: string, format?: LogFormat): void {
    const s = this.require(name)
    if (format === undefined || format === 'raw') this.closeRawTap(s)
    if (format === undefined || format === 'rendered') this.stopRendered(s)
  }

  private stopRendered(s: Session): void {
    if (!s.logFile) return
    if (s.logTimer) {
      clearTimeout(s.logTimer)
      s.logTimer = undefined
    }
    this.flushLog(s)
    this.closeRawLog(s)
    s.logFile = undefined
    s.rawLogPath = undefined
  }

  private appendRawTap(s: Session, data: string): void {
    const tap = s.rawTap
    if (!tap) return
    try {
      const bytes = Buffer.byteLength(data, 'utf8')
      if (tap.bytes + bytes > this.rawLogMaxBytes) {
        fs.ftruncateSync(tap.fd, 0)
        tap.bytes = 0
      }
      fs.writeSync(tap.fd, data)
      tap.bytes += bytes
    } catch {
      /* best-effort */
    }
  }

  private closeRawTap(s: Session): void {
    if (!s.rawTap) return
    try {
      fs.closeSync(s.rawTap.fd)
    } catch {
      /* ignore */
    }
    s.rawTap = undefined
  }

  kill(name: string): void {
    const s = this.sessions.get(name)
    if (!s) throw new SessionNotFoundError(name)
    // Final log flush + stop the tee before the pty dies.
    if (s.logTimer) {
      clearTimeout(s.logTimer)
      s.logTimer = undefined
    }
    this.flushLog(s)
    this.closeRawLog(s)
    this.closeRawTap(s)
    this.sessions.delete(name)
    const done = this.killStrategy(s.pty)
    if (done && typeof (done as Promise<void>).then === 'function') {
      const p: Promise<void> = Promise.resolve(done).catch(() => {}).finally(() => this.pendingKills.delete(p))
      this.pendingKills.add(p)
    }
    s.screen.dispose()
    this.notifyEnd(name, 'kill')
  }

  private notifyEnd(name: string, reason: 'exit' | 'kill', exitCode?: number): void {
    try {
      this.onSessionEnd(name, reason, exitCode)
    } catch {
      /* a bad hook must not break kill/exit handling */
    }
  }

  /** Resolves once every kill strategy started so far finished (or `timeoutMs` passed). */
  async settled(timeoutMs = 5000): Promise<void> {
    if (this.pendingKills.size === 0) return
    let t: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.all([...this.pendingKills]),
      new Promise<void>((r) => (t = setTimeout(r, timeoutMs))),
    ])
    if (t) clearTimeout(t)
  }

  /** Number of live sessions. */
  get size(): number {
    return this.sessions.size
  }

  /**
   * Rename a live session's registry key (the pty keeps running). Backs ConPtyBackend.renameSession
   * so has/list/kill/capture address the session by its new name. (The child process's own
   * IST_SESSION_NAME env, stamped at create, is not rewritten — a rare edge for a mid-session
   * rename; the registry key is the authority for backend ops.)
   */
  /**
   * `title`: the new caller-formatted display title. Omitted → the title falls back to the new
   * session name (a title from create is NOT kept, since it usually embeds the old name). Same
   * name + a title → only the title changes (pushed to subscribers).
   */
  rename(oldName: string, newName: string, logFile?: string, title?: string): void {
    const s = this.sessions.get(oldName)
    if (!s) throw new SessionNotFoundError(oldName)
    if (oldName === newName) {
      // Same name + a title → update the display title only (e.g. the CLI badge changed).
      if (title !== undefined) {
        s.title = cleanTitle(title)
        this.pushTitle(s)
      }
      return
    }
    if (this.sessions.has(newName)) throw new SessionExistsError(newName)
    this.sessions.delete(oldName)
    s.name = newName
    s.meta.name = newName
    s.title = cleanTitle(title)
    // W1(b)/residual②: when the consumer renamed the log dir, retarget the server-side tee to the
    // new path (else post-rename output would be written to the now-gone old dir and lost). Flush
    // the accumulated transcript to the new file immediately so it isn't empty until the next chunk.
    if (logFile !== undefined && logFile !== s.logFile) {
      // F2-(b): retarget the raw companion first — copy the accumulated history to the new path,
      // then reopen the append stream there so no full-history transcript is lost across rename.
      this.retargetRawLog(s, logFile)
      s.logFile = logFile
      this.flushLog(s)
    }
    this.sessions.set(newName, s)
    // F1: push the new OSC title down the OUTPUT stream so any attached consumer (attach bridge →
    // Windows Terminal) updates its tab title live. Never written to pty input.
    this.pushTitle(s)
  }

  /**
   * Push the session's OSC-0 tab title (`ESC ] 0 ; <name> BEL`) to every current subscriber.
   * F1 (NOTE-win32-live-findings): the title MUST ride the OUTPUT stream — the bytes a
   * terminal-facing consumer (attach bridge → stdout → Windows Terminal) reads — NOT pty input.
   * The prior impl wrote it via pty.write(), i.e. to the child's stdin: cmd.exe received it as
   * keystrokes and the tab never changed ("still shows node"). Emitting it on the subscribe/output
   * stream is what actually sets the WT tab title. ConPTY-only engine — the tmux/Linux path sets
   * its label via tmux and is untouched.
   *
   * TODO(F1-icon): a per-tab CLI icon is out of scope. WT tab icons are profile-driven; a per-tab
   * icon via escape is non-standard — needs a spike (WT profile per CLI / OSC 9;9). Text label only.
   */
  private pushTitle(s: Session): void {
    const seq = oscTitle(titleOf(s))
    for (const sink of s.subscribers) {
      try {
        sink(seq)
      } catch {
        /* a bad sink must not break title emission */
      }
    }
  }

  // ---- input ----

  send(name: string, data: string, opts: { enter?: boolean; asKeyName?: boolean } = {}): void {
    const s = this.require(name)
    // asKeyName maps a tmux key-name token to VT input bytes (full tmux key-name system, see
    // keys.ts). An unknown key name THROWS (UnknownKeyNameError) — never typed as literal text.
    let payload = opts.asKeyName
      ? keyNameToBytes(data, { applicationCursorKeys: s.screen.applicationCursorKeysMode })
      : data
    if (opts.enter) payload += '\r'
    s.pty.write(payload)
  }

  /**
   * Special-char-safe text injection (messenger buffer equivalent — raw write).
   *
   * `bracketed` mirrors tmux `paste-buffer -p`: the text is wrapped in ESC[200~ … ESC[201~ ONLY
   * while the app has bracketed-paste mode on (DECSET 2004, tracked from its output by the
   * screen buffer); otherwise it is a plain write, exactly like tmux. The whole paste goes out in
   * ONE pty write so a multi-line message reaches the app as a single paste, not line-by-line
   * submits. Omitted/false → byte-identical to the previous raw write.
   */
  sendText(name: string, text: string, opts: { bracketed?: boolean } = {}): void {
    const s = this.require(name)
    if (opts.bracketed && s.screen.bracketedPasteMode) {
      s.pty.write(`\x1b[200~${text}\x1b[201~`)
      return
    }
    s.pty.write(text)
  }

  /**
   * Resize a session's pty + screen buffer, keeping capture geometry in sync. Minimal
   * engine-level support (previously absent). No existing behavior changes — this is purely
   * additive; a daemon 'resize' wire op + ITerminalBackend.resize can layer on it when a
   * consumer (terminal resize) needs the remote/daemon path.
   */
  resize(name: string, cols: number, rows: number): void {
    const s = this.require(name)
    s.pty.resize(cols, rows)
    s.screen.resize(cols, rows)
    s.meta.cols = cols
    s.meta.rows = rows
  }

  // ---- capture ----

  /**
   * Screen capture. `lines` = tmux `-S -N` (plain AND — since 0.4 — ansi honour it; ansi
   * previously always serialized the whole buffer). `joinWrapped` = tmux `-J` (plain content;
   * the ansi serialization keeps the emulator's row structure).
   */
  capture(name: string, opts: { lines?: number; ansi?: boolean; joinWrapped?: boolean } = {}): CaptureResultWire {
    const s = this.require(name)
    const render = { joinWrapped: opts.joinWrapped }
    const content =
      opts.lines !== undefined
        ? s.screen.renderPlainWithScrollback(opts.lines, render)
        : s.screen.renderPlain(render)
    return {
      content,
      ansi: opts.ansi ? s.screen.renderAnsi(opts.lines) : undefined,
      lineCount: content === '' ? 0 : content.split('\n').length,
      capturedAt: new Date().toISOString(),
    }
  }

  // ---- state ----

  has(name: string): boolean {
    return this.sessions.has(name)
  }

  list(): SessionMeta[] {
    return [...this.sessions.values()].map((s) => ({ ...s.meta }))
  }

  // ---- env (create-time only in ConPTY; live injection unsupported → throws) ----

  setEnvironment(name: string, _env: Record<string, string>): void {
    this.require(name)
    throw new Error(
      'setEnvironment: live env injection is not supported on a ConPTY session (PLAN R6). ' +
        'Pass env at create() time instead.',
    )
  }

  // ---- streaming (pipe-pane equivalent) ----

  subscribe(name: string, sink: StreamSink): () => void {
    const s = this.require(name)
    s.subscribers.add(sink)
    // F1: emit the OSC-0 title as the FIRST output chunk so a terminal-facing consumer (attach
    // bridge → stdout → Windows Terminal) sets the tab title = session name the moment it attaches.
    // Rides the OUTPUT stream (what the terminal reads), never pty input.
    try {
      sink(oscTitle(titleOf(s)))
    } catch {
      /* a bad sink must not break subscribe */
    }
    return () => s.subscribers.delete(sink)
  }

  /** Live output subscribers + exit callbacks of a session (leak diagnostics / tests). */
  subscriberCount(name: string): number {
    const s = this.sessions.get(name)
    return s ? s.subscribers.size + s.onExitCbs.size : 0
  }

  /**
   * Register an exit callback. HIGH fix: returns a disposer (like subscribe) so callers can
   * release the callback — previously there was no unsubscribe, leaking callbacks for every
   * daemon client that connected/disconnected over a session's lifetime.
   */
  onExit(name: string, cb: (code: number) => void): () => void {
    const s = this.require(name)
    s.onExitCbs.add(cb)
    return () => s.onExitCbs.delete(cb)
  }

  // ---- teardown ----

  shutdown(): void {
    for (const name of [...this.sessions.keys()]) {
      try {
        this.kill(name)
      } catch {
        /* ignore */
      }
    }
  }

  private require(name: string): Session {
    const s = this.sessions.get(name)
    if (!s) throw new SessionNotFoundError(name)
    return s
  }
}

/**
 * OSC 0 window/tab title escape: `ESC ] 0 ; <name> BEL`. Emitted on the OUTPUT stream so a
 * terminal-facing consumer relays it and the terminal (Windows Terminal) sets the tab title.
 */
function oscTitle(name: string): string {
  return `\x1b]0;${name}\x07`
}

/** Strip C0/C1 control chars so a caller title cannot terminate/inject the OSC; empty → undefined. */
function cleanTitle(title: string | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex
  const t = title?.replace(/[\x00-\x1f\x7f-\x9f]/g, '')
  return t ? t : undefined
}

/** The tab title for a session: the caller's display title, else the session name. */
function titleOf(s: Session): string {
  return s.title ?? s.name
}

/** Defer node-pty resolution until first use so Linux consumers never load it. */
function lazyPty(): IPtyModule {
  let real: IPtyModule | undefined
  return {
    spawn(file, args, options) {
      if (!real) real = loadNodePty()
      return real.spawn(file, args, options)
    },
  }
}
