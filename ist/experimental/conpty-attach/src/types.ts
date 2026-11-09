/**
 * Shared types for the console-attach bridge.
 *
 * The bridge is written against small structural interfaces (not concrete PipeClient / process.stdin)
 * so the whole thing is dependency-injected and unit-testable on Linux with fakes. The real Windows
 * wiring (a live PipeClient + a WindowsConsole + process.stdin/stdout) is assembled in attach.ts.
 */

/** Why the attach loop ended. */
export type ExitReason = 'detach' | 'session-exit' | 'error'

/** Error code thrown by attach() when the session had already ended at attach time (0.2+). */
export const SESSION_EXITED = 'SessionExited'

/**
 * The subset of `@ist/conpty-supervisor`'s PipeClient the bridge consumes. Kept minimal and
 * structural so (a) tests can inject a fake, (b) the in-process Supervisor (direct mode) can be
 * adapted to the same shape, (c) we depend on capability, not the concrete class.
 *
 * `resize` is OPTIONAL by design: the supervisor protocol has no `resize` wire op yet (see
 * PLAN-conpty-attach-poc.md §2.1). The bridge feature-detects it — when w1 lands the wire op +
 * `PipeClient.resize`, this optional becomes satisfied with zero bridge change.
 */
export interface AttachClient {
  has(name: string): Promise<boolean>
  capture(name: string, opts?: { ansi?: boolean }): Promise<{ content: string; ansi?: string }>
  subscribe(
    name: string,
    onData: (chunk: string) => void,
    onExit?: (code: number) => void,
  ): Promise<void>
  sendText(name: string, text: string): Promise<void>
  /** Optional — present only once the supervisor exposes a daemon resize op. */
  resize?(name: string, cols: number, rows: number): Promise<void>
  /**
   * Optional (PipeClient): the connection was lost from the far side (router restart). With a
   * `reconnect` factory the bridge reconnects (P3); without one it ends with 'error'.
   */
  onClose?(cb: (err?: Error) => void): () => void
  /** Optional: release the client (called on a client the bridge replaced after a reconnect). */
  close?(): void
}

/**
 * Controls the local console's raw/VT mode + resize signal. Injectable so Linux tests use a fake
 * and Windows uses `WindowsConsole` (Node setRawMode → SetConsoleMode under the hood).
 */
export interface ConsoleController {
  /** Enter raw/VT mode: line-input & echo off, VT input/output on. */
  enterRaw(): void
  /** Restore the console mode captured before enterRaw(). Must be idempotent-safe. */
  restore(): void
  /** Current console size. */
  size(): { cols: number; rows: number }
  /** Subscribe to console resize; returns a disposer. */
  onResize(cb: () => void): () => void
  /** Optional structured input-state probe (isTTY/setRawMode/isRaw) for the F2 live diagnostic. */
  inputState?(): { isTTY: boolean; hasSetRawMode: boolean; isRaw: boolean }
}

/** Minimal writable sink (process.stdout / a test buffer). */
export interface OutputSink {
  write(chunk: string): void
}

/**
 * Minimal raw-input source (process.stdin in raw mode / a test Readable). The bridge only needs
 * data events and listener removal; setRawMode is owned by the ConsoleController, not here.
 */
export interface InputSource {
  on(event: 'data', cb: (chunk: Buffer | string) => void): void
  off(event: 'data', cb: (chunk: Buffer | string) => void): void
}
