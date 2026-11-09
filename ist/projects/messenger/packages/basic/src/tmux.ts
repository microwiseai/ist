/**
 * @ist/basic-messenger - Core terminal operations
 *
 * Since 0.5.0 every terminal call is DELEGATED to @ist/terminal-backend (pure OS switch:
 * Linux → TmuxBackend, win32 → ConPtyBackend, no fallback). This module knows no tmux syntax.
 *
 * The backend is configured to reproduce this package's legacy tmux surface:
 *   prefix '' · exact-match '=' · unquoted target · no `2>/dev/null` on has-session
 * TmuxBackend ≥0.4 runs tmux as an ARGV (execFile, no shell). The arguments are byte-identical
 * to the shell words of the ≤0.4.1 exec strings (golden: src/tmux.golden.test.ts).
 *
 * The 0.4.1 input validation (session / key names, tmuxArgs.ts) stays in front of the backend:
 * defense in depth with the backend's argv execution.
 *
 * @ist/terminal-backend is ESM and this package is CommonJS, so the backend is loaded through a
 * cached dynamic import() (CJS→ESM safe) with type-only static imports.
 */

import type { ITerminalBackend, SessionTarget, CommandExecutor } from '@ist/terminal-backend'
import { _primitive } from './eventLog.js'
import { assertSafeSessionName, assertSafeKeyName } from './tmuxArgs.js'

export {
  UnsafeTmuxArgError,
  isSafeSessionName,
  isSafeKeyName,
  assertSafeSessionName,
  assertSafeKeyName,
} from './tmuxArgs.js'

// ─── Backend (lazy, cached) ───────────────────────────────────────────────────

let _backend: Promise<ITerminalBackend> | undefined
let _executor: CommandExecutor | undefined

/**
 * TmuxBackend options reproducing the legacy basic-messenger tmux surface
 * (`-t =<name>` / `-t =<name>:`, see the "messenger/basic" row of the backend design doc).
 * @internal exported for the golden / backend-behavior tests
 */
export const _TMUX_OPTIONS = Object.freeze({
  prefix: '',
  exactMatch: true,
  quoteTarget: false,
  hasSessionRedirect: false,
})

/**
 * Time limit for ONE tmux call (backend `timeoutMs`: execFile timeout + SIGKILL, guard deadline
 * +250ms → TerminalTimeoutError). Same value as @ist/send-retry. ≤0.4.1 had no limit (a hung tmux
 * hung the caller); a timeout now lands in the same result class as any other failed tmux call
 * of 0.4.1 (hasSession false, listSessions [], getCurrentSession null, everything else rejects).
 */
export const TMUX_CALL_TIMEOUT_MS = 2000

/**
 * Windows session namespace = the ConPtyBackend default prefix. A user name `m1` is the supervisor
 * session `ist--m1`; the backend adds the prefix itself, idempotently (`ist--m1` stays `ist--m1`).
 * Linux tmux keeps prefix '' (names unchanged, byte-identical to 0.4.1).
 */
export const CONPTY_SESSION_NAMESPACE = 'ist--'

/**
 * Backend session name → user session name. ConPTY strips `ist--` (`ist--m1` → `m1`), the reverse
 * of the backend's own prefixing. tmux: unchanged.
 */
export function toUserSessionName(name: string, backendType: string): string {
  return backendType === 'conpty' && name.startsWith(CONPTY_SESSION_NAMESPACE)
    ? name.slice(CONPTY_SESSION_NAMESPACE.length)
    : name
}

/** Test seam state: forced platform / extra ConPtyBackend options (e.g. a fake supervisor module). */
let _overrides: { platform?: NodeJS.Platform; conpty?: Record<string, unknown> } = {}

function makeBackend(conptyExtra: Record<string, unknown>): Promise<ITerminalBackend> {
  return import('@ist/terminal-backend').then(({ pickBackend }) =>
    pickBackend({
      tmux: { ..._TMUX_OPTIONS, ...(_executor ? { exec: _executor } : {}), timeoutMs: TMUX_CALL_TIMEOUT_MS },
      conpty: { prefix: CONPTY_SESSION_NAMESPACE, ..._overrides.conpty, ...conptyExtra },
      ...(_overrides.platform ? { platform: _overrides.platform } : {}),
    })
  )
}

/** Backend for INPUT calls (on Windows it may start the ConPTY supervisor). */
function backend(): Promise<ITerminalBackend> {
  if (!_backend) {
    _backend = makeBackend({})
    _backend.catch(() => { _backend = undefined }) // a failed load is retried on the next call
  }
  return _backend
}

let _readBackend: Promise<ITerminalBackend> | undefined

function isWin32(): boolean {
  return (_overrides.platform ?? process.platform) === 'win32'
}

/**
 * Backend for READ calls (has / list / capture), capability-matrix M10. ConPTY:
 * `autoStartDaemon: false` — a read never starts the supervisor, and a supervisor that cannot be
 * reached means "no session". tmux: the input backend itself (no daemon; Linux unchanged).
 */
function readBackend(): Promise<ITerminalBackend> {
  if (!isWin32()) return backend()
  if (!_readBackend) {
    _readBackend = makeBackend({ autoStartDaemon: false })
    _readBackend.catch(() => { _readBackend = undefined })
  }
  return _readBackend
}

/**
 * ConPtyBackend caches its first connect attempt, a failed one included. Drop the read backend
 * after a failure so the next read dials the supervisor again (it may have started since).
 */
function dropReadBackend(): void {
  _readBackend = undefined
}

/**
 * Test seam: route the backend's tmux calls through `executor` (`runArgv(file, args)`), or back
 * to the real execFile executor with `undefined`. Resets the cached backends.
 * @internal
 */
export function _setExecutorForTests(executor: CommandExecutor | undefined): void {
  _executor = executor
  _backend = undefined
  _readBackend = undefined
}

/**
 * Test seam: force a platform and extra ConPtyBackend options. Resets the cached backends.
 * @internal
 */
export function _setBackendOverridesForTests(o: { platform?: NodeJS.Platform; conpty?: Record<string, unknown> }): void {
  _overrides = o
  _backend = undefined
  _readBackend = undefined
}

/** Messenger sessions carry the full name; the backend adds `=` and the `:` location. */
function target(sessionName: string): SessionTarget {
  return { session: sessionName }
}

// ─── Session queries ─────────────────────────────────────────────────────────

/**
 * Check if session exists.
 * Throws UnsafeTmuxArgError (nothing run) if the name has characters outside [A-Za-z0-9._-].
 * tmux: `has-session -t =<name>`
 * Errors SWALLOWED → false (as 0.4.1's try/catch): no session, no server, tmux missing, any tmux
 * failure, timeout. A `false` therefore means "not reachable", not strictly "does not exist".
 */
export async function hasSession(sessionName: string): Promise<boolean> {
  assertSafeSessionName(sessionName)
  if (!isWin32()) return (await backend()).hasSession(target(sessionName))
  // ConPTY (M10): supervisor not reachable, or any other failure → false (same contract as tmux).
  try {
    return await (await readBackend()).hasSession(target(sessionName))
  } catch {
    dropReadBackend()
    return false
  }
}

// ─── Input (internal bodies; public wrappers below add the event log) ────────
// Errors are NOT swallowed: every send primitive rejects on any tmux failure (no session / no
// server / command fails / timeout → TerminalTimeoutError), as 0.4.1's bare `await execAsync()`.

async function _sendKeys(
  sessionName: string,
  text: string,
  options?: { postPasteDelay?: number }
): Promise<void> {
  assertSafeSessionName(sessionName)
  const postPasteDelay = options?.postPasteDelay ?? 200
  const b = await backend()
  const t = target(sessionName)
  // Bracketed paste (tmux `paste-buffer -p`). Without it a multi-line paste (≤800 B) makes
  // Claude Code swallow the next Enter, leaving the text in the input box (0.3.1).
  await b.sendText(t, text, { bracketed: true })
  if (postPasteDelay > 0) await sleep(postPasteDelay)
  await b.sendKeys(t, 'Enter', { asKeyName: true })
}

async function _sendText(sessionName: string, text: string): Promise<void> {
  assertSafeSessionName(sessionName)
  await (await backend()).sendText(target(sessionName), text, { bracketed: true })
}

async function _sendLiteral(sessionName: string, text: string): Promise<void> {
  assertSafeSessionName(sessionName)
  const b = await backend()
  // ConPTY: multi-line text is ALWAYS a bracketed paste (M9). A raw write of several lines is
  // submitted line by line or as one block depending on timing. tmux: unchanged (`send-keys -l`).
  if (b.type === 'conpty' && /[\r\n]/.test(text)) {
    await b.sendText(target(sessionName), text, { bracketed: true })
    return
  }
  await b.sendKeys(target(sessionName), text, { literal: true })
}

async function _sendEnter(sessionName: string): Promise<void> {
  assertSafeSessionName(sessionName)
  await (await backend()).sendKeys(target(sessionName), 'Enter', { asKeyName: true })
}

async function _sendEscape(sessionName: string): Promise<void> {
  assertSafeSessionName(sessionName)
  await (await backend()).sendKeys(target(sessionName), 'Escape', { asKeyName: true })
}

async function _sendKey(sessionName: string, keyName: string): Promise<void> {
  assertSafeSessionName(sessionName)
  // Only tmux key names (Enter, Up, C-c, M-x, F1, one letter …)
  assertSafeKeyName(keyName)
  await (await backend()).sendKeys(target(sessionName), keyName, { asKeyName: true })
}

// ─── Input primitives (event-logged; see eventLog.ts) ─────────────────────────

/**
 * Send text + Enter to session (bracketed paste, then Enter).
 * tmux: load-buffer → `paste-buffer -p -b B -d -t =<name>:` → `send-keys -t =<name>: Enter`
 * Event log: event 'send', len/sha12 of text, keys ['Enter'].
 */
export function sendKeys(
  sessionName: string,
  text: string,
  options?: { postPasteDelay?: number }
): Promise<void> {
  return _primitive('send', sessionName, (r) => { r.addText(text); r.addKeys('Enter') },
    () => _sendKeys(sessionName, text, options))
}

/**
 * Send text without Enter (bracketed paste). Event log: event 'send', len/sha12.
 * tmux: load-buffer → `paste-buffer -p -b B -d -t =<name>:`
 */
export function sendText(sessionName: string, text: string): Promise<void> {
  return _primitive('send', sessionName, (r) => r.addText(text), () => _sendText(sessionName, text))
}

/**
 * Type text LITERALLY (no key-name interpretation, no Enter): a token such as "Enter" or
 * "Escape" is typed as those letters. Event log: event 'send', len/sha12.
 * tmux: `send-keys -t =<name>: -l -- <text>` (argv, same as `imessenger key` literal text)
 */
export function sendLiteral(sessionName: string, text: string): Promise<void> {
  return _primitive('send', sessionName, (r) => r.addText(text), () => _sendLiteral(sessionName, text))
}

/** Send only Enter key. Event log: event 'key', keys ['Enter']. tmux: `send-keys -t =<name>: Enter` */
export function sendEnter(sessionName: string): Promise<void> {
  return _primitive('key', sessionName, (r) => r.addKeys('Enter'), () => _sendEnter(sessionName))
}

/** Send Escape key (to interrupt Claude Code). Event log: event 'key', keys ['Escape']. */
export function sendEscape(sessionName: string): Promise<void> {
  return _primitive('key', sessionName, (r) => r.addKeys('Escape'), () => _sendEscape(sessionName))
}

/**
 * Send a single named key WITHOUT Enter (e.g. 'Escape', 'Enter', 'Up', 'C-c', 'y').
 * Interpreted as a KEY NAME, so 'Escape' presses Escape rather than typing the word.
 * Event log: event 'key', keys [keyName]. tmux: `send-keys -t =<name>: <keyName>`
 */
export function sendKey(sessionName: string, keyName: string): Promise<void> {
  return _primitive('key', sessionName, (r) => r.addKeys(keyName), () => _sendKey(sessionName, keyName))
}

// ─── Output ──────────────────────────────────────────────────────────────────

/**
 * Capture current pane content. tmux: `capture-pane -t =<name>: -p`
 * REJECTS on any tmux failure, as 0.4.1 did (no session / no server → TerminalSessionNotFoundError
 * or TerminalCommandError, timeout → TerminalTimeoutError): the backend's `throwOnError`. Without
 * it the backend would return '' and a dead session would look like an empty screen.
 */
export async function capturePane(sessionName: string): Promise<string> {
  assertSafeSessionName(sessionName)
  if (!isWin32()) {
    return (await (await backend()).capture(target(sessionName), { throwOnError: true })).content
  }
  // ConPTY (M10): with throwOnError every error AFTER the connect is typed; an untyped error is
  // the connect itself (supervisor not reachable, never started by a read) → session not found.
  const tb = await import('@ist/terminal-backend')
  try {
    return (await (await readBackend()).capture(target(sessionName), { throwOnError: true })).content
  } catch (err) {
    dropReadBackend()
    if (err instanceof tb.TerminalSessionNotFoundError || err instanceof tb.TerminalCommandError
      || err instanceof tb.TerminalTimeoutError) throw err
    throw new tb.TerminalSessionNotFoundError('ConPTY supervisor', CONPTY_SESSION_NAMESPACE + toUserSessionName(sessionName, 'conpty'))
  }
}

/**
 * List all sessions. tmux: `list-sessions -F "#{session_name}"`
 * Errors SWALLOWED → [] (as 0.4.1's try/catch caught every failure: no server, tmux missing, any
 * tmux error, timeout). Deliberately NOT `throwOnError` (that would reject on failures 0.4.1 hid).
 */
export async function listSessions(): Promise<string[]> {
  if (!isWin32()) return (await (await backend()).listSessions()).map((s) => s.name)
  // ConPTY (M10): supervisor not reachable / any failure → [] (same contract as tmux).
  // Names come back as user names (`ist--m1` → `m1`).
  try {
    const b = await readBackend()
    return (await b.listSessions()).map((s) => toUserSessionName(s.name, b.type))
  } catch {
    dropReadBackend()
    return []
  }
}

/**
 * Current session name, or null outside a session. **Async since 0.5.0.**
 * Errors SWALLOWED → null (as 0.4.1's try/catch around execSync), incl. a timeout.
 * Delegated to the backend: the IST_SESSION_NAME marker if set, else (inside tmux, $TMUX)
 * tmux `display-message -p "#S"`; on Windows the supervisor-injected marker.
 */
export async function getCurrentSession(): Promise<string | null> {
  // readBackend: ConPTY reads only the env marker (no supervisor connect). The marker holds the
  // backend name (`ist--m1`) → returned as the user name (`m1`).
  const b = await readBackend()
  const name = await b.getCurrentSession()
  return name === null ? null : toUserSessionName(name, b.type)
}

// Internal helper
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
