/**
 * OS-branch session-launch input builder (T-b2).
 *
 * Given a CLEAN argv (from `adapter.buildArgs()` — element [0] is the logical command, the
 * rest are raw values), produce the `CreateSessionOptions`-shaped input for
 * `backend.createSession(name, opts)`, per OS. This is the pure, adapter-independent half of
 * T-b2 — `start()` will call `adapter.buildArgs()` (currently blocked on the adapters build)
 * and hand the argv here.
 *
 *   Linux : tmux needs a command STRING. We escape argv (double-shell-safe, see shell-escape)
 *           into a single `command` and rely on TmuxBackend `quoteCommand:false`.
 *   win32 : the ConPTY supervisor spawns argv DIRECTLY (no shell), so we pass command+args+env.
 *           env is create-time (ConPTY has no live set-environment — PLAN R6).
 *
 * The old bash exec-script (`createCommandScript` + `buildCommand`) is retired: the exec()
 * self-replace behavior it provided is preserved because tmux new-session already runs the
 * command as the pane's root process (exits → pane/session closes), and ConPTY spawns the CLI
 * as the pty root (exits → onExit → session ends), both proven in R4.
 */

import { tmuxCommandArg, shellQuote } from './shell-escape'

/** Minimal shape of the createSession options this builder fills (subset of the backend type). */
export interface SessionCreateInput {
  command: string
  args?: string[]
  env?: Record<string, string>
  /** win32 server-side log file (W1(b)) — the supervisor host tees the transcript here. */
  logFile?: string
  /** Working directory of the session's root process (C2 — always set by LoggableSession.start). */
  cwd?: string
  /** Initial terminal size (C4). Omitted → backend default. */
  cols?: number
  rows?: number
}

/** Session placement passed through to createSession (cwd + initial size). */
export interface SessionPlacement {
  cwd?: string
  cols?: number
  rows?: number
}

/** Copy the defined placement fields onto `base` (undefined fields are omitted, not set). */
function applyPlacement(base: SessionCreateInput, p: SessionPlacement | undefined, cwd?: string): SessionCreateInput {
  if (cwd !== undefined) base.cwd = cwd
  if (p?.cols !== undefined) base.cols = p.cols
  if (p?.rows !== undefined) base.rows = p.rows
  return base
}

/** A positive integer terminal dimension, or undefined. */
function validDim(n: unknown): number | undefined {
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : undefined
}

/**
 * Initial session size (C4). Explicit `cols`/`rows` win (must be positive integers — anything
 * else throws); otherwise the CALLER's terminal size (`stdout.columns/rows`, TTY only); otherwise
 * undefined → backend default (the prior behavior). Each dimension resolves independently.
 */
export function resolveSessionSize(
  opts: { cols?: number; rows?: number } = {},
  stdout: { isTTY?: boolean; columns?: number; rows?: number } = process.stdout,
): { cols?: number; rows?: number } {
  for (const k of ['cols', 'rows'] as const) {
    if (opts[k] !== undefined && validDim(opts[k]) === undefined) {
      throw new Error(`Invalid ${k}: ${String(opts[k])} (expected a positive integer)`)
    }
  }
  const tty = stdout.isTTY ? stdout : undefined
  const out: { cols?: number; rows?: number } = {}
  const cols = opts.cols ?? validDim(tty?.columns)
  const rows = opts.rows ?? validDim(tty?.rows)
  if (cols !== undefined) out.cols = cols
  if (rows !== undefined) out.rows = rows
  return out
}

/**
 * Linux: single escaped command string for `new-session`. Pair with quoteCommand:false.
 *
 * `env` (optional) carries SESSION-LOCAL env seeded at CREATE time — the mechanism-A
 * env-injection path (`isesh start --env-var KEY=VAL`). TmuxBackend.createSession emits it as
 * `new-session -e KEY=VAL` (tmux 3.2+ inline env), so the pane's root process (the CLI) sees it
 * at launch. Session-scoped: no global `set-environment`, so no cross-session leak / race.
 * Omitted/empty → byte-identical to the prior `{ command }`-only return (golden-locked).
 */
export function linuxCreateInput(
  argv: readonly string[],
  env?: Record<string, string>,
  placement?: SessionPlacement,
): SessionCreateInput {
  const base: SessionCreateInput = { command: tmuxCommandArg(argv) }
  if (env && Object.keys(env).length > 0) base.env = env
  // cwd is emitted as `new-session -c <cwd>`. The loggable TmuxBackend uses quoteTarget:false
  // (raw shell-word syntax), so the path is POSIX single-quoted here → exactly one literal word
  // (spaces, `$`, `#`, quotes survive). cols/rows are passed through (TmuxBackend currently
  // ignores them — the attaching client sizes the pane).
  return applyPlacement(base, placement, placement?.cwd !== undefined ? shellQuote(placement.cwd) : undefined)
}

/**
 * win32: clean argv split for direct ConPTY spawn + create-time env.
 *
 * element [0] is the LOGICAL command (e.g. 'claude'). A globally npm-installed CLI on Windows
 * is usually a `.cmd`/`.ps1` shim that CreateProcess/node-pty cannot spawn by bare name
 * (PATHEXT is not auto-resolved). The launcher must resolve it to an ABSOLUTE path, and batch
 * shims must run via `cmd.exe /c` (REPORT-r4 §4, REPORT-adapters-buildargs §4). That FS/PATHEXT
 * resolution is win-only and validated by the Windows devkit E2E; this function keeps the
 * OS-agnostic split and env, and delegates command resolution to `resolveCommand`.
 */
export function win32CreateInput(
  argv: readonly string[],
  env: Record<string, string>,
  resolveCommand: (logical: string) => { command: string; prefixArgs?: string[] } = (c) => ({
    command: c,
  }),
  logFile?: string,
  placement?: SessionPlacement,
): SessionCreateInput {
  const [logical, ...rest] = argv
  const { command, prefixArgs = [] } = resolveCommand(logical)
  // ConPTY spawns directly (no shell) → cwd verbatim; cols/rows size the pty.
  return applyPlacement({ command, args: [...prefixArgs, ...rest], env, logFile }, placement, placement?.cwd)
}

/** OS switch (mirrors pickBackend). Callers pass process.platform (overridable for tests). */
export function buildSessionCreateInput(
  argv: readonly string[],
  opts: {
    platform?: NodeJS.Platform
    env?: Record<string, string>
    resolveWin32Command?: (logical: string) => { command: string; prefixArgs?: string[] }
    /** win32 server-side log file (W1(b)) — plumbed to the supervisor host tee. */
    logFile?: string
    /** Session working directory (C2). */
    cwd?: string
    /** Initial terminal size (C4). */
    cols?: number
    rows?: number
  } = {},
): SessionCreateInput {
  const platform = opts.platform ?? process.platform
  const placement: SessionPlacement = { cwd: opts.cwd, cols: opts.cols, rows: opts.rows }
  if (platform === 'win32') {
    return win32CreateInput(argv, opts.env ?? {}, opts.resolveWin32Command, opts.logFile, placement)
  }
  return linuxCreateInput(argv, opts.env, placement)
}
