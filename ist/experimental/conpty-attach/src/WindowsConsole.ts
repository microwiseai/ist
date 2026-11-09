/**
 * WindowsConsole — ConsoleController backed by Node's TTY raw mode.
 *
 * WHY NO NATIVE SetConsoleMode CALL: Node's `tty.ReadStream.setRawMode(true)` on Windows drives
 * libuv's `uv_tty_set_mode(UV_TTY_MODE_RAW)`, which calls Win32 `SetConsoleMode` on the input
 * handle to clear `ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT | ENABLE_PROCESSED_INPUT` and set
 * `ENABLE_VIRTUAL_TERMINAL_INPUT` — exactly the "VT in, line-input & echo off" the directive asks
 * for. libuv likewise enables `ENABLE_VIRTUAL_TERMINAL_PROCESSING` on a TTY stdout (Win10+), so the
 * session's VT output stream renders. So the PoC gets raw/VT mode with zero native deps.
 *
 * A bespoke native SetConsoleMode FFI would only be needed to force VT output on older Windows
 * builds that lack the libuv auto-enable — deferred (see plan §5 / R2), not required for the PoC.
 *
 * This class is Windows-oriented but degrades safely elsewhere (setRawMode is a no-op guard) so the
 * package still builds/loads on Linux for the DI tests.
 */

import type { ConsoleController } from './types.js'
import { diagEnabled, appendDiagFile } from './diag.js'

type RawCapableIn = NodeJS.ReadStream & { setRawMode?: (mode: boolean) => void; isTTY?: boolean }
type SizedOut = NodeJS.WriteStream & { columns?: number; rows?: number; isTTY?: boolean }

/** Structured console-input state — the exact signals that decide whether keystrokes can reach a session. */
export interface ConsoleInputState {
  /** `stdin.isTTY` — false when launched via a non-console launcher (npm/.cmd shim, MSYS/mintty pty, pipe). */
  isTTY: boolean
  /** Whether `setRawMode` exists on stdin (absent on non-TTY / degraded streams). */
  hasSetRawMode: boolean
  /** `stdin.isRaw` — the authoritative "raw/VT input actually engaged" flag AFTER attempting enterRaw. */
  isRaw: boolean
}

/**
 * Probe a stdin stream's raw-input capability WITHOUT mutating it. Shared by {@link WindowsConsole}
 * and the attach-doctor diagnostic so both read identical signals. This is the F2 crux: input can
 * only reach the session when the local console is in raw/VT-input mode.
 */
export function consoleInputState(stdin: RawCapableIn = process.stdin as RawCapableIn): ConsoleInputState {
  return {
    isTTY: Boolean(stdin.isTTY),
    hasSetRawMode: typeof stdin.setRawMode === 'function',
    isRaw: Boolean((stdin as { isRaw?: boolean }).isRaw),
  }
}

export interface WindowsConsoleOptions {
  stdin?: RawCapableIn
  stdout?: SizedOut
  /** Diagnostic sink (default: stderr). Injectable so tests can assert the raw-mode warning. */
  log?: (msg: string) => void
}

export class WindowsConsole implements ConsoleController {
  private readonly stdin: RawCapableIn
  private readonly stdout: SizedOut
  private readonly log: (msg: string) => void
  private wasRaw = false

  constructor(opts: WindowsConsoleOptions = {}) {
    this.stdin = opts.stdin ?? (process.stdin as RawCapableIn)
    this.stdout = opts.stdout ?? (process.stdout as SizedOut)
    this.log = opts.log ?? ((m) => process.stderr.write(`[conpty-attach] ${m}\n`))
  }

  enterRaw(): void {
    this.wasRaw = Boolean((this.stdin as { isRaw?: boolean }).isRaw)
    const isRawPre = this.wasRaw
    const canRaw = Boolean(this.stdin.isTTY) && typeof this.stdin.setRawMode === 'function'
    if (canRaw) {
      // setRawMode(true) → libuv uv_tty_set_mode(RAW): clears LINE_INPUT|ECHO|PROCESSED_INPUT and
      // sets ENABLE_VIRTUAL_TERMINAL_INPUT, so keystrokes arrive as VT sequences ready to forward.
      this.stdin.setRawMode!(true)
      // F2 HARDENING: setRawMode can be accepted-but-ineffective on some Windows terminals/launchers
      // (call returns, but VT input never actually engages). `stdin.isRaw` is the authoritative
      // read-back — verify it stuck. If not, the input path is dead and we MUST say so loudly (not
      // silently degrade to a read-only session). Attach still proceeds so output/repaint keeps
      // working and the user can detach.
      if (!Boolean((this.stdin as { isRaw?: boolean }).isRaw)) {
        this.log(
          'ERROR: raw/VT input did NOT engage (stdin.isRaw is still false after setRawMode) — ' +
            'keystrokes will NOT reach the session (screen paints but input is dead). The ' +
            'terminal/launcher does not honor VT input. ' +
            this.stateLine(),
        )
      }
    } else {
      // F2 root-cause guard: WITHOUT raw/VT-input the console keeps line-buffering + echo and
      // keystrokes never reach the session — the exact "screen paints but input is dead" symptom.
      // Never leave this a SILENT no-op: warn so a broken input path is visible (fail-safe, per
      // the no-silent-no-op directive). Attach still proceeds (output/repaint keeps working).
      this.log(
        'WARNING: stdin is not an interactive TTY (or raw mode is unavailable) — cannot enable ' +
          'raw/VT input; keystrokes may not reach the session. Run `attach` from a real console. ' +
          this.stateLine(),
      )
    }
    // F2 live diagnostic (env-gated): record the authoritative pre→post console-input state so a
    // real attach run reveals exactly what THIS process's stdin looked like (isTTY / isRaw). Emitted
    // to the injected log AND the temp diag file (survives screen repaint / pullable over SSH).
    if (diagEnabled()) {
      const post = this.inputState()
      const msg =
        `WindowsConsole.enterRaw canRaw=${canRaw} isTTY=${post.isTTY} ` +
        `setRawMode=${post.hasSetRawMode} isRaw(pre→post)=${isRawPre}→${post.isRaw}`
      this.log(msg)
      appendDiagFile(msg)
    }

    // resume() so 'data' flows even if the stream was paused.
    if (typeof (this.stdin as { resume?: () => void }).resume === 'function') {
      ;(this.stdin as { resume: () => void }).resume()
    }
  }

  /** Current structured console-input state (for diagnostics / attach-doctor). Non-mutating. */
  inputState(): ConsoleInputState {
    return consoleInputState(this.stdin)
  }

  /** One-line diagnostic of the input signals, appended to every fail-loud message. */
  private stateLine(): string {
    const s = this.inputState()
    return `[console: isTTY=${s.isTTY} setRawMode=${s.hasSetRawMode} isRaw=${s.isRaw}]`
  }

  restore(): void {
    // Only drop raw mode if WE turned it on (don't clobber a caller that was already raw).
    if (!this.wasRaw && this.stdin.isTTY && typeof this.stdin.setRawMode === 'function') {
      this.stdin.setRawMode(false)
    }
    if (typeof (this.stdin as { pause?: () => void }).pause === 'function') {
      ;(this.stdin as { pause: () => void }).pause()
    }
  }

  size(): { cols: number; rows: number } {
    return { cols: this.stdout.columns ?? 80, rows: this.stdout.rows ?? 24 }
  }

  onResize(cb: () => void): () => void {
    this.stdout.on('resize', cb)
    return () => {
      this.stdout.off('resize', cb)
    }
  }
}
