/**
 * @ist/loggable-tail
 *
 * Tail session output via @ist/terminal-backend (BACKEND-DELEGATED ASYNC).
 *
 * tailSessionViaBackend / sessionExistsViaBackend / listSessionsViaBackend route through
 * @ist/terminal-backend (Linux → TmuxBackend, win32 → ConPtyBackend) via the internal
 * ./backend bridge. OS-branch 0 in the consumer. This is the path the `ilogsession tail`
 * CLI command uses, so tail works on Windows (Stream G, D-Tier-B). The emitted Linux tmux
 * strings are locked byte-for-byte by the golden test (index.test.ts). These helpers return
 * PLAIN types (string/boolean/string[]), so @ist/terminal-backend never leaks into this
 * package's public `.d.ts`.
 *
 * The legacy sync API (tailSession / sessionExists / listSessions, execSync-based) was
 * removed in 0.3.0; use the *ViaBackend equivalents (same arguments, return Promises).
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { getBackend, getScreenBackend } from './backend.js'

export interface TailOptions {
  /** Number of lines to capture (default: 50) */
  lines?: number
}

// ---------------------------------------------------------------------------
// Backend-delegated async surface (OS-branch 0; win32-correct via ConPtyBackend)
// ---------------------------------------------------------------------------

/**
 * Tail the output of a loggable session via @ist/terminal-backend (ASYNC; win32-safe).
 * Has-session check first (throws a "not found" error), then capture.
 */
export async function tailSessionViaBackend(
  sessionName: string,
  options?: TailOptions,
): Promise<string> {
  const lines = options?.lines ?? 50
  const backend = await getBackend()

  const exists = await backend.hasSession({ session: sessionName })
  if (!exists) {
    throw new Error(`Session '${sessionName}' not found (tmux session: ist--${sessionName})`)
  }

  const result = await backend.capture({ session: sessionName }, { lines })
  return result.content
}

/** Check if a session exists via @ist/terminal-backend (ASYNC; win32-safe). */
export async function sessionExistsViaBackend(sessionName: string): Promise<boolean> {
  const backend = await getBackend()
  return backend.hasSession({ session: sessionName })
}

/**
 * List all ist-- prefixed sessions via @ist/terminal-backend (ASYNC; win32-safe).
 * @returns Array of session names (without ist-- prefix)
 */
export async function listSessionsViaBackend(): Promise<string[]> {
  const backend = await getBackend()
  const sessions = await backend.listSessions()
  return sessions
    .map((s) => s.name)
    .filter((name) => name.startsWith('ist--'))
    .map((name) => name.replace('ist--', ''))
}

/** smon-cli prompt legacy `execSync(..., { timeout: 5000 })`. */
const CAPTURE_SCREEN_TIMEOUT_MS = 5000

/** Options for {@link captureScreen}. All optional; the defaults are smon-cli `prompt` parity. */
export interface CaptureScreenOptions {
  /** Scrollback lines above the visible screen (tmux `-S -<lines>`). Default 50. */
  lines?: number
  /** Keep ANSI escape sequences (tmux `-e`). Default false (plain text). */
  ansi?: boolean
  /** Join wrapped lines (tmux `-J`). Default false. */
  joinWrapped?: boolean
  /** Visible screen only — no scrollback (`-S` omitted; `lines` is ignored). Default false. */
  visibleOnly?: boolean
  /**
   * Strip trailing whitespace (incl. the blank rows below the cursor). Default true (smon parity).
   * With `false` the capture is returned as tmux printed it.
   */
  trim?: boolean
}

/**
 * Capture the current pane screen of a loggable session, raw (ASYNC; win32-safe via
 * @ist/terminal-backend).
 *
 * Vendor-agnostic: dumps whatever text is currently visible in the pane (claude / codex /
 * gemini / etc. all treated the same — no prompt parsing). Drop-in for smon-cli `prompt`'s
 * local captureScreen: with default options, on Linux it emits exactly
 * `tmux capture-pane -t ist--<name> -p -S -<lines>` (bare target, no has-session pre-check;
 * golden-locked in index.test.ts), strips trailing whitespace, and returns `null` when the
 * session does not exist or the screen is empty. Optional flags append `-e` (ansi), `-J`
 * (joinWrapped) or drop `-S` (visibleOnly).
 *
 * @param sessionName - The session name (without ist-- prefix)
 * @param opts - Capture options (see {@link CaptureScreenOptions})
 * @returns The pane text, or `null` on ANY failure or an empty / all-whitespace screen — never
 *   throws (smon-cli prompt parity: session missing, no tmux server, tmux command failure, tmux
 *   binary missing, 5s timeout, or a shell-hostile name such as `x; rm` / `$(id)`, which the
 *   backend refuses before invoking tmux). `$VAR` is never expanded.
 */
export async function captureScreen(
  sessionName: string,
  opts?: CaptureScreenOptions,
): Promise<string | null> {
  const lines = opts?.visibleOnly ? undefined : (opts?.lines ?? 50)
  const backend = await getScreenBackend()
  // Legacy semantics made explicit (smon-cli prompt: execSync {timeout: 5000} in try/catch → null):
  // timeoutMs 5000 bounds the call (TerminalTimeoutError), throwOnError surfaces every failure as
  // a typed error which is mapped to null HERE — not reliant on the backend's default swallowing.
  let text: string
  try {
    const result = await backend.capture(
      { session: sessionName },
      {
        ...(lines !== undefined ? { lines } : {}),
        ...(opts?.ansi ? { ansi: true } : {}),
        ...(opts?.joinWrapped ? { joinWrapped: true } : {}),
        timeoutMs: CAPTURE_SCREEN_TIMEOUT_MS,
        throwOnError: true,
      },
    )
    // With ansi the backend returns the stripped text in `content` and the raw capture in `ansi`.
    text = opts?.ansi ? (result.ansi ?? result.content) : result.content
  } catch {
    return null
  }
  if (text.replace(/\s+$/, '') === '') return null
  return opts?.trim === false ? text : text.replace(/\s+$/, '')
}

/** Strip trailing whitespace / blank rows (what {@link captureScreen} does by default). */
export function trimTrailing(text: string): string {
  return text.replace(/\s+$/, '')
}

// ---------------------------------------------------------------------------
// Session logs (~/.ist/logs/<name>/) — ended-session view
// ---------------------------------------------------------------------------

/** Default loggable logs root: `~/.ist/logs`. */
export function defaultLogsDir(): string {
  return path.join(process.env.HOME || os.homedir(), '.ist', 'logs')
}

/** Strip an optional `ist--` prefix (callers may pass the tmux name). */
function bareName(sessionName: string): string {
  return sessionName.startsWith('ist--') ? sessionName.slice('ist--'.length) : sessionName
}

/** Run log files of a session, most recent first (file names are `YYYY-MM-DD_HH-MM-SS.txt`). */
function listRunLogs(sessionName: string, logsDir: string): { dir: string; files: string[] } | null {
  const dir = path.join(logsDir, bareName(sessionName))
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return null
  }
  const files = entries.filter((f) => f.endsWith('.txt')).sort().reverse()
  return { dir, files }
}

/**
 * Read the last `lines` lines of one run's log file (moved from loggable-cli `tailFromLogFile`).
 *
 * @param run - 1 = latest run, 2 = previous run, …
 * @param opts.trim - strip trailing blank lines before taking the last N (default true)
 * @param opts.logsDir - logs root (default `~/.ist/logs`)
 * @throws Error when the session has no log dir, no runs, or fewer than `run` runs
 */
export function tailFromLogFile(
  sessionName: string,
  run: number,
  lines: number,
  opts?: { trim?: boolean; logsDir?: string },
): string {
  const logs = listRunLogs(sessionName, opts?.logsDir ?? defaultLogsDir())
  if (!logs) {
    throw new Error(`Session '${sessionName}' not found`)
  }
  if (logs.files.length === 0) {
    throw new Error(`No log files found for session '${sessionName}'`)
  }
  const fileIndex = run - 1
  if (fileIndex < 0 || fileIndex >= logs.files.length) {
    throw new Error(`Run ${run} not found. Session has ${logs.files.length} run(s).`)
  }
  let content = fs.readFileSync(path.join(logs.dir, logs.files[fileIndex]), 'utf-8')
  if (opts?.trim !== false) content = trimTrailing(content)
  return content.split('\n').slice(-lines).join('\n')
}

/** Liveness + log facts about a session, for "running / ended / never existed" reporting. */
export interface SessionDescription {
  /** running = live terminal session; ended = no live session but run logs exist; unknown = neither */
  state: 'running' | 'ended' | 'unknown'
  /** Start of the latest run (metadata.json, else parsed from the log file name) */
  startedAt?: Date
  /** mtime of the latest run log ≈ last output (≈ end time for an ended session) */
  lastOutputAt?: Date
  /** Absolute path of the latest run log */
  logFile?: string
  /** Number of run logs (0 when there are none) */
  runs: number
}

/** `2026-10-06_21-03-29.txt` → local Date */
function parseRunFileName(file: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})\.txt$/.exec(file)
  if (!m) return undefined
  const [, y, mo, d, h, mi, s] = m.map(Number)
  return new Date(y, mo - 1, d, h, mi, s)
}

/** started_at of `file` from metadata.json, if present and valid. */
function metadataStartedAt(dir: string, file: string): Date | undefined {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf-8'))
    const entry = Array.isArray(meta?.log_files)
      ? meta.log_files.find((l: { file?: string }) => l?.file === file)
      : undefined
    const iso = entry?.started_at
    if (typeof iso !== 'string') return undefined
    const d = new Date(iso)
    return Number.isNaN(d.getTime()) ? undefined : d
  } catch {
    return undefined
  }
}

/**
 * Describe a session: is it live, and what do its run logs say (start / last output / runs)?
 * Liveness comes from the terminal backend (`has-session`); log facts from `~/.ist/logs/<name>/`.
 * Never throws.
 */
export async function describeSession(
  sessionName: string,
  opts?: { logsDir?: string; isRunning?: (name: string) => Promise<boolean> },
): Promise<SessionDescription> {
  const name = bareName(sessionName)
  let running = false
  try {
    running = await (opts?.isRunning ?? sessionExistsViaBackend)(name)
  } catch {
    running = false
  }

  const logs = listRunLogs(name, opts?.logsDir ?? defaultLogsDir())
  const runs = logs?.files.length ?? 0
  const desc: SessionDescription = {
    state: running ? 'running' : runs > 0 ? 'ended' : 'unknown',
    runs,
  }
  if (logs && runs > 0) {
    const latest = logs.files[0]
    desc.logFile = path.join(logs.dir, latest)
    desc.startedAt = metadataStartedAt(logs.dir, latest) ?? parseRunFileName(latest)
    try {
      desc.lastOutputAt = fs.statSync(desc.logFile).mtime
    } catch {
      // unreadable log: leave lastOutputAt undefined
    }
  }
  return desc
}

/** `HH:MM` for today, `MM-DD HH:MM` otherwise (local time). */
function shortTime(d: Date | undefined, now: Date): string {
  if (!d) return '?'
  const pad = (n: number) => String(n).padStart(2, '0')
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return sameDay ? hm : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`
}

/**
 * One-line summary of an ended session:
 * `Session 'X' ended (started HH:MM, last output HH:MM, N runs).`
 */
export function formatEndedHeader(sessionName: string, desc: SessionDescription, now: Date = new Date()): string {
  const runs = `${desc.runs} run${desc.runs === 1 ? '' : 's'}`
  return (
    `Session '${bareName(sessionName)}' ended ` +
    `(started ${shortTime(desc.startedAt, now)}, last output ${shortTime(desc.lastOutputAt, now)}, ${runs}).`
  )
}
