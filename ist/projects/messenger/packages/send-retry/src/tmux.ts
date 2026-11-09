/**
 * Low-level terminal operations — all tmux access goes through @ist/terminal-backend
 * (messenger → terminal-backend, one direction; send-retry does not build tmux commands).
 *
 * Backend chosen by terminal-backend `pickBackend` (win32 → ConPty, else tmux).
 * tmux convention = messenger/basic: no prefix, exact-match `=`, unquoted target → `-t =S:`.
 * Since backend 0.4.0 every call is an argv (`execFile`), never a shell string; the session
 * name is still validated first (UnsafeTmuxArgError, nothing run) — same rule as basic ≥0.4.1.
 * No direct tmux/child_process call is left in this package.
 */

import type { ITerminalBackend, CommandExecutor } from '@ist/terminal-backend'
import { assertSafeSessionName } from './sessionName.js'

export { UnsafeTmuxArgError, isSafeSessionName, assertSafeSessionName } from './sessionName.js'

/**
 * Time limit for ONE tmux call (backend `timeoutMs`: execFile timeout + SIGKILL, then
 * TerminalTimeoutError). A healthy call takes tens of ms (~300ms on a heavily loaded host); a hung
 * tmux server must not make the fail-fast paths unbounded (QA M4). On timeout each function keeps
 * its 0.4.1 error class: hasSession → false, capturePane → reject, paneInfo → nulls, the rest reject.
 * 5000ms = terminal-backend interface v1's default input timeout (0.5.0-beta.3; 2000ms through
 * beta.2 was tight under load). There is deliberately no "unlimited" setting.
 */
export const TMUX_CALL_TIMEOUT_MS = 5000

let executor: CommandExecutor | undefined
let backendP: Promise<ITerminalBackend> | undefined

/** @internal test seam for the dynamic import (L1) */
let loadBackend: () => Promise<typeof import('@ist/terminal-backend')> = () => import('@ist/terminal-backend')

/**
 * TmuxBackend options = the messenger/basic convention (`-t =<name>` / `-t =<name>:`), same as
 * basic's `_TMUX_OPTIONS`. Frozen: the tmux argv shape is locked by tests/tmux.golden.test.ts.
 * @internal exported for tests
 */
export const _TMUX_OPTIONS = Object.freeze({
  prefix: '', exactMatch: true, quoteTarget: false, hasSessionRedirect: false,
})

/**
 * ConPtyBackend options (Windows, 0.5.0).
 * - `prefix: 'ist--'` (the backend default): the backend owns the `ist--` namespace — a user name
 *   `m1` targets the supervisor session `ist--m1`, and `ist--m1` is left as is (backend
 *   resolveName). Through 0.5.0-beta.3 this was `''`, so `m1` never matched (capability matrix M1).
 * - `autoStartDaemon: false` (M10, owner decision 2026-11-04 (가)): send-retry only talks to
 *   existing sessions; it must never boot a supervisor. No daemon on the pipe = no session.
 *   The pipe is the backend's (IST_SUPERVISOR_PIPE, else the one production pipe).
 * @internal exported for tests
 */
export const _CONPTY_OPTIONS = Object.freeze({ prefix: 'ist--', autoStartDaemon: false })

/** ConPtyBackend's connect failure (no daemon on the pipe) — the ConPTY "no server running". */
const NO_DAEMON_RE = /ConPTY daemon (not reachable|did not become reachable)/

/** @internal a backend error that means "no supervisor daemon" */
export function isNoDaemonError(err: unknown): boolean {
  return NO_DAEMON_RE.test(String((err as { message?: unknown } | null)?.message ?? err))
}

/**
 * Lazily construct the (ESM) backend once; send-retry is CJS so it is loaded via import().
 * `pickBackend` is the backend's OS switch: win32 → ConPtyBackend, anything else → TmuxBackend
 * (so Windows no longer shells out to tmux). Same call shape as messenger/basic.
 * Only a SUCCESSFUL load is cached: a failed import() is dropped so the next call retries
 * (a cached rejected promise would fail every later call for the life of the process).
 */
function backend(): Promise<ITerminalBackend> {
  if (!backendP) {
    const p: Promise<ITerminalBackend> = loadBackend().then(({ pickBackend }) =>
      pickBackend({
        tmux: { ..._TMUX_OPTIONS, ...(executor ? { exec: executor } : {}), timeoutMs: TMUX_CALL_TIMEOUT_MS },
        conpty: { ..._CONPTY_OPTIONS },
      })
    )
    backendP = p
    p.catch(() => { if (backendP === p) backendP = undefined })
  }
  return backendP
}

/** @internal the backend send-retry uses (tests: pickBackend → tmux on Linux) */
export function __backendForTests(): Promise<ITerminalBackend> {
  return backend()
}

/**
 * Test seam: replace the backend module loader (`undefined` restores the real import()).
 * Resets the cached backend.
 * @internal
 */
export function __setBackendLoaderForTests(l: (() => Promise<typeof import('@ist/terminal-backend')>) | undefined): void {
  loadBackend = l ?? (() => import('@ist/terminal-backend'))
  backendP = undefined
}

/**
 * Test seam: inject the backend's CommandExecutor (`runArgv`). `undefined` restores the default
 * (execFile). Resets the cached backend so the next call picks it up.
 * @internal
 */
export function __setTmuxExecutorForTests(e: CommandExecutor | undefined): void {
  executor = e
  backendP = undefined
}

/**
 * Check if tmux session exists.
 * Throws UnsafeTmuxArgError (nothing run) if the name has characters outside [A-Za-z0-9._-].
 *
 * Error semantics (gate 5, tests/tmux.errors.test.ts) — same as 0.4.1: no session / no tmux
 * server / any tmux failure / timeout (TMUX_CALL_TIMEOUT_MS) → `false`. The backend swallows the
 * error (hasSession has no throwOnError option), exactly what 0.4.1's own try/catch did.
 */
export async function hasSession(sessionName: string): Promise<boolean> {
  assertSafeSessionName(sessionName)
  // "=" anchors an EXACT-match target; without it tmux prefix-matches, so a
  // dead parent (ist--foo) with a live child (ist--foo-w1) is falsely matched.
  const b = await backend()
  try {
    return await b.hasSession({ session: sessionName })
  } catch (err) {
    // ConPTY (M10): no daemon reachable = no session. (tmux never gets here: it swallows errors.)
    if (isNoDaemonError(err)) { dropBackend(b); return false }
    throw err
  }
}

/** Max chars of stderr put into the error message (the full text stays on `err.stderr`). */
export const TMUX_STDERR_MESSAGE_MAX = 500

/**
 * Make a failed tmux call's error carry tmux's stderr IN ITS FIRST LINE (QA C).
 *
 * exec/execFile errors read `Command failed: tmux paste-buffer -b <buf> -d -p -t =<s>:\n<stderr>`
 * — the cause sits on line 2, and event writers keep line 1 only (`@ist/messenger-events`
 * reasonOf: first line, ≤200 chars), so 28 paste-buffer failures on 2026-10-30 were logged
 * without a cause. The message is rewritten IN PLACE to
 *   `tmux <subcommand> failed: <stderr, one line> (<original first line>)`
 * — stderr first, so a 200-char cut keeps it. The error object itself is untouched otherwise:
 * same class (TerminalTimeoutError / TerminalCommandError / exec Error — gate 5), full `stderr`,
 * `code`. Errors without stderr (timeout, ENOENT, maxBuffer) are left as they are.
 */
export function annotateTmuxError(err: unknown, label = ''): unknown {
  if (!(err instanceof Error)) return err
  const e = err as Error & { stderr?: unknown; cmd?: unknown; command?: unknown; __tmuxAnnotated?: boolean }
  const stderr = typeof e.stderr === 'string' ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString('utf8') : ''
  const line = stderr.split(/\r?\n/).map(l => l.trim()).filter(Boolean).join(' | ')
  if (!line || e.__tmuxAnnotated) return err
  const shown = line.length > TMUX_STDERR_MESSAGE_MAX ? line.slice(0, TMUX_STDERR_MESSAGE_MAX) + '…' : line
  const first = String(e.message ?? '').split('\n')[0].trim()
  try {
    // the step that failed: execFile's `cmd` ("tmux paste-buffer …") / typed error's argv, else the caller's label
    const sub = (Array.isArray(e.command) && typeof e.command[1] === 'string' ? e.command[1]
      : typeof e.cmd === 'string' ? e.cmd.trim().split(/\s+/)[1] : undefined) || label
    e.message = `tmux ${sub} failed: ${shown}${first && first !== shown ? ` (${first})` : ''}`
    Object.defineProperty(e, '__tmuxAnnotated', { value: true, enumerable: false })
  } catch { /* frozen error: leave it */ }
  return err
}

/**
 * Forget a backend whose daemon connection failed. ConPtyBackend caches its (rejected) connect
 * promise for the life of the instance, so without this a daemon started later would never be seen.
 */
function dropBackend(b: ITerminalBackend): void {
  void backendP?.then(cur => { if (cur === b) backendP = undefined }, () => {})
}

/**
 * Run one backend call; on failure annotate the error with stderr (see annotateTmuxError).
 * ConPTY "no daemon" (M10) → TerminalSessionNotFoundError: connection impossible = no session.
 */
async function call<T>(label: string, fn: (b: ITerminalBackend) => Promise<T>, session?: string): Promise<T> {
  const b = await backend()
  try {
    return await fn(b)
  } catch (err) {
    if (session !== undefined && isNoDaemonError(err)) {
      dropBackend(b)
      const { TerminalSessionNotFoundError } = await loadBackend()
      throw new TerminalSessionNotFoundError(b.displayName, session, [], String((err as Error).message ?? err))
    }
    throw annotateTmuxError(err, label)
  }
}

/** @internal the backend type in use ('tmux' on Linux/mac, 'conpty' on win32) */
export async function backendType(): Promise<string> {
  return (await backend()).type
}

/** Result of checkSession: `timeout` = has-session hit TMUX_CALL_TIMEOUT_MS — the session may exist. */
export type SessionCheck = 'exists' | 'missing' | 'timeout'

/**
 * hasSession that tells a timeout apart from a missing session (QA N2). Under heavy load a slow
 * has-session is killed at TMUX_CALL_TIMEOUT_MS and hasSession() returns false like "no session";
 * callers must not treat that as a dead target. The backend's hasSession swallows the error type
 * (no throwOnError), so a `false` that took >= the limit is classified as a timeout: the backend
 * kills the child at exactly that limit, while a real "can't find session" answers in ms.
 * (An event-loop stall can push a fast "missing" over the limit → reported as timeout: the safe
 * direction, "unknown" rather than "dead".)
 */
export async function checkSession(sessionName: string): Promise<SessionCheck> {
  const t0 = Date.now()
  if (await hasSession(sessionName)) return 'exists'
  return Date.now() - t0 >= TMUX_CALL_TIMEOUT_MS ? 'timeout' : 'missing'
}

/** Error text for a failed checkSession (`missing` keeps the ≤0.5.0 message verbatim). */
export function sessionCheckError(sessionName: string, c: Exclude<SessionCheck, 'exists'>): string {
  return c === 'timeout'
    ? `Session "${sessionName}" could not be checked: tmux has-session timed out after ${TMUX_CALL_TIMEOUT_MS}ms (the session may exist)`
    : `Session "${sessionName}" does not exist`
}

/**
 * Capture current pane content
 */
export async function capturePane(sessionName: string, lines?: number, escapes = false): Promise<string> {
  assertSafeSessionName(sessionName)
  if (lines !== undefined && !Number.isInteger(lines)) throw new TypeError(`capturePane: lines must be an integer, got ${JSON.stringify(lines)}`)
  // legacy: `-S -N` only for a truthy lines (0 → whole visible pane)
  // throwOnError (backend ≥0.4.0-beta.4): any tmux failure REJECTS, as 0.4.1 did — no session /
  // no server (TerminalSessionNotFoundError / TerminalCommandError), a failure while the session
  // is alive (e.g. stdout > 1 MB maxBuffer), or a timeout (TerminalTimeoutError). The backend's
  // default would swallow it into '' (fail-open: a false lost/no-echo). Gate 5: tests/tmux.errors.
  const r = await call('capture-pane', b => b.capture({ session: sessionName }, { ansi: escapes, lines: lines || undefined, throwOnError: true }), sessionName)
  const out = escapes ? (r.ansi ?? '') : r.content
  return out
}

/**
 * Send text to session using a unique named load-buffer (handles special chars, no race
 * between concurrent senders on the global paste buffer).
 */
export async function pasteText(sessionName: string, text: string): Promise<void> {
  assertSafeSessionName(sessionName)
  // sendText = load-buffer + paste-buffer; the failing step is named by the error's own text.
  // ConPTY: multi-line text is ALWAYS bracketed (M9, 2026-11-04): unbracketed, each CR submits its
  // line or not depending on timing. tmux keeps the plain paste (Linux argv unchanged).
  await call('load-buffer/paste-buffer', b =>
    b.type === 'conpty' && /[\r\n]/.test(text)
      ? b.sendText({ session: sessionName }, text, { bracketed: true })
      : b.sendText({ session: sessionName }, text), sessionName)
}

/**
 * Paste text as a BRACKETED paste (`paste-buffer -p`).
 *
 * Without -p tmux sends LF as CR, and Claude Code / codex swallow the next lone CR (the Enter)
 * after a small (≤800 B) multi-line unbracketed chunk → the message stays in the input box
 * (see experiments/multiline-enter/RESULTS.md: 100% STUCK without -p, 53/53 OK with -p).
 * tmux only emits the bracket markers when the app enabled bracketed-paste mode, so this is
 * a plain paste for apps that don't (cat, raw shells).
 */
export async function pasteTextBracketed(sessionName: string, text: string): Promise<void> {
  assertSafeSessionName(sessionName)
  await call('load-buffer/paste-buffer', b => b.sendText({ session: sessionName }, text, { bracketed: true }), sessionName)
}

export interface PaneInfo {
  /** session creation time, epoch ms (tmux #{session_created}) */
  sessionCreatedMs: number | null
  /** tmux #{pane_current_command} */
  paneCommand: string | null
}

/**
 * Session creation time and foreground command. Never throws (nulls on failure or an unsafe name).
 * Error semantics (gate 5) — same as 0.4.1: every tmux failure, incl. a timeout → nulls. The
 * backend swallows the error itself (getSessionInfo catch → null; it has no throwOnError option);
 * this function's own catch covers the import/unsafe name. Never throws is the contract.
 * Backend `getSessionInfo` (tmux: one `display-message`; it also asks for session_name/pane_pid,
 * so the argv differs from ≤0.5.0 — owner-approved gate exception; parsing parity is tested).
 */
export async function paneInfo(sessionName: string): Promise<PaneInfo> {
  try {
    assertSafeSessionName(sessionName)
    const b = await backend()
    let info
    try {
      info = b.getSessionInfo ? await b.getSessionInfo({ session: sessionName }) : null
    } catch (err) {
      if (isNoDaemonError(err)) dropBackend(b)
      throw err
    }
    if (!info) return { sessionCreatedMs: null, paneCommand: null }
    const ms = info.createdAt ? Date.parse(info.createdAt) : NaN
    return { sessionCreatedMs: Number.isFinite(ms) && ms > 0 ? ms : null, paneCommand: info.currentCommand || null }
  } catch {
    return { sessionCreatedMs: null, paneCommand: null }
  }
}

/**
 * Send Enter key
 */
export async function sendEnter(sessionName: string): Promise<void> {
  assertSafeSessionName(sessionName)
  await call('send-keys', b => b.sendKeys({ session: sessionName }, 'Enter', { asKeyName: true }), sessionName)
}

/**
 * Send Escape key
 */
export async function sendEscape(sessionName: string): Promise<void> {
  assertSafeSessionName(sessionName)
  await call('send-keys', b => b.sendKeys({ session: sessionName }, 'Escape', { asKeyName: true }), sessionName)
}

/**
 * Sleep helper
 */
export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
