/**
 * @ist/terminal-backend/v1 — the intent-grouped core interface (interface-v1 §1).
 *
 * - The core knows SESSIONS only (no pane/window/option/buffer/socket words).
 * - Names are LOGICAL (`foo`); the backend adds/strips its namespace (`ist--`).
 * - Every method is async and throws a typed TerminalError (errors.ts). Swallowing is an explicit
 *   per-call `onError` opt-in, and never applies to contract violations.
 * - Every call is bounded by a timeout (no unlimited option).
 */

export const INTERFACE_VERSION = 1 as const

export interface TerminalSize {
  cols: number
  rows: number
}

export type TranscriptFormat = 'raw' | 'rendered'

/** Server-owned output record: it outlives the calling process. */
export interface TranscriptSpec {
  file: string
  format: TranscriptFormat
}

/** What to run in a new session. `argv` is NEVER a shell string — the backend quotes/resolves it. */
export interface LaunchSpec {
  /** [command, ...args]. argv[0] is the logical command name; executable resolution is the backend's job. */
  argv: string[]
  /** Create-time environment (live injection is not core). */
  env?: Record<string, string>
  cwd?: string
  size?: TerminalSize
  /** Start a server-side transcript at creation (capabilities().transcript.atCreate). */
  transcript?: TranscriptSpec
  /**
   * Display title for the terminal tab (ConPTY: forced as the OSC-0 title, verbatim — the caller
   * formats it, e.g. a CLI badge + session name). Omitted → the session name. tmux: ignored (its
   * tab title comes from tmux set-titles).
   */
  title?: string
}

/** A field the backend cannot know is an explicit `null` — never guessed. */
export interface SessionDetails {
  /** Logical name (namespace stripped). */
  name: string
  createdAt: string | null
  /** Root process of the session's active pane / pty. */
  pid: number | null
  /** Current working directory of the active pane (tmux), spawn cwd (ConPTY). */
  cwd: string | null
  /** Foreground command (tmux). ConPTY: null. */
  currentCommand: string | null
  size: TerminalSize | null
  /** Panes in the CURRENT (active) window — G8 legacy `list-panes -t =S` meaning. ConPTY: 1. */
  paneCount: number
}

export interface CallOptions {
  /** Positive milliseconds. 0 / negative / null are rejected (no unlimited mode). */
  timeoutMs?: number
}

export interface RenameOptions extends CallOptions {
  /** New display title (ConPTY OSC-0). Omitted → the new session name. tmux: ignored. */
  title?: string
}

export interface AttachInteractiveOptions {
  /** Tab title forced while attached (ConPTY; caller-formatted, verbatim). Omitted → the session name. tmux: ignored. */
  title?: string
}

export interface CaptureOptions extends CallOptions {
  /** Scrollback lines to include above the visible screen. */
  history?: number
  /** Also return the ANSI-preserving form. */
  ansi?: boolean
  /** Join soft-wrapped lines. */
  joinWrapped?: boolean
  /** Opt-in: return an empty capture instead of throwing on an execution failure. */
  onError?: 'empty'
}

export interface CaptureResult {
  /** Screen text, ANSI stripped. */
  text: string
  /** ANSI-preserving screen text, when requested. */
  ansi?: string
  lineCount: number
  capturedAt: string
}

export interface ListOptions extends CallOptions {
  /** Opt-in: `[]` on any execution failure (ServerUnavailable is ALWAYS `[]`). */
  onError?: 'empty'
}
export interface HasOptions extends CallOptions {
  /** Opt-in: `false` on an execution failure instead of throwing (G7: default distinguishes). */
  onError?: 'false'
}
export interface InfoOptions extends CallOptions {
  /** Opt-in: `null` instead of SessionNotFound / execution failures. */
  onError?: 'null'
}

export interface PasteOptions extends CallOptions {
  /** Press Enter after the paste. */
  submit?: boolean
}

export interface WatchOptions {
  /** REQUIRED: 'screen' = rendered screen text on change; 'raw' = output bytes (capability watch.raw). */
  mode: 'screen' | 'raw'
  /** Screen polling interval (ms, positive). Default 500. */
  intervalMs?: number
  /**
   * Called once when the watch ENDS because of a failure (session gone, timeout …). The watch
   * never keeps polling silently after an error; without a handler it just stops.
   */
  onError?: (e: Error) => void
}

export interface WatchHandle {
  stop(): void
}

export interface StopTranscriptOptions extends CallOptions {
  format?: TranscriptFormat
}

export interface ProcessIdentity {
  session: string
  via: 'process-tree'
}

/** Structured capability declaration (interface-v1 §1.7). */
export interface Capabilities {
  interactiveAttach: boolean
  /** keyNames: pressKeys maps neutral key names (unknown names rejected by the backend itself). */
  input: { bracketedPaste: boolean; keyNames: boolean }
  capture: { ansi: boolean; joinWrapped: boolean; history: boolean }
  watch: { screen: boolean; raw: boolean }
  transcript: { raw: boolean; rendered: boolean; atCreate: { raw: boolean; rendered: boolean } }
  session: { rename: boolean }
  identity: { processTree: boolean }
}

/** Dotted leaf paths of Capabilities — the names consumers declare. */
export type CapabilityPath =
  | 'interactiveAttach'
  | 'input.bracketedPaste'
  | 'input.keyNames'
  | 'capture.ansi'
  | 'capture.joinWrapped'
  | 'capture.history'
  | 'watch.screen'
  | 'watch.raw'
  | 'transcript.raw'
  | 'transcript.rendered'
  | 'transcript.atCreate.raw'
  | 'transcript.atCreate.rendered'
  | 'session.rename'
  | 'identity.processTree'

export interface TerminalBackend {
  readonly type: 'tmux' | 'conpty'
  readonly interfaceVersion: typeof INTERFACE_VERSION
  /** Package version (+ daemon protocol for ConPTY) — reported in CapabilityUnsupported. */
  readonly version: string

  capabilities(): Capabilities
  /** Throws CapabilityUnsupportedError listing every missing path (unknown paths are missing). */
  requireCapabilities(caps: readonly CapabilityPath[]): void

  // ---- lifecycle (§1.1) ----
  createSession(name: string, spec: LaunchSpec, opts?: CallOptions): Promise<SessionDetails>
  killSession(name: string, opts?: CallOptions): Promise<void>
  hasSession(name: string, opts?: HasOptions): Promise<boolean>
  listSessions(opts?: ListOptions): Promise<SessionDetails[]>
  renameSession(name: string, newName: string, opts?: RenameOptions): Promise<void>
  getSessionInfo(name: string, opts?: InfoOptions): Promise<SessionDetails | null>

  // ---- identity (§1.2) ----
  /** Display/log only — may trust the env marker. */
  currentSession(): Promise<string | null>
  /** Authorization — ignores env markers; walks `pid`'s ancestors to a backend-owned root. */
  identifyProcess(pid?: number, opts?: CallOptions): Promise<ProcessIdentity | null>

  // ---- input (§1.3) ----
  pasteText(name: string, text: string, opts?: PasteOptions): Promise<void>
  typeText(name: string, text: string, opts?: CallOptions): Promise<void>
  pressKeys(name: string, keys: readonly string[], opts?: CallOptions): Promise<void>

  // ---- observe (§1.4–1.6) ----
  capture(name: string, opts?: CaptureOptions): Promise<CaptureResult>
  watch(name: string, cb: (chunk: string) => void, opts: WatchOptions): WatchHandle
  startTranscript(name: string, spec: TranscriptSpec, opts?: CallOptions): Promise<void>
  stopTranscript(name: string, opts?: StopTranscriptOptions): Promise<void>

  // ---- optional (§1.8) ----
  attachInteractive(name: string, opts?: AttachInteractiveOptions): Promise<void>

  /** Release client resources (ConPTY pipe/engine). Sessions keep running. */
  dispose(): Promise<void>
}

/** Default timeouts (owner decision §7-3). */
export interface Timeouts {
  /** capture / list / has / info / identify. Default 5000. */
  query: number
  /** paste / type / press. Default 5000. */
  input: number
  /** create / kill / rename / transcript. Default 15000. */
  lifecycle: number
}
export const DEFAULT_TIMEOUTS: Readonly<Timeouts> = Object.freeze({ query: 5000, input: 5000, lifecycle: 15000 })
