/**
 * Bridge from loggable-core (CommonJS) to @ist/terminal-backend (ESM-only).
 *
 * loggable-core is compiled to CommonJS (`module: commonjs`). `tsc` down-levels the `import()`
 * below to `Promise.resolve().then(() => require('@ist/terminal-backend'))`. On Node 22.12+
 * (this project targets @types/node 22; runtime is Node 22.19) `require()` of a synchronous
 * ESM module (no top-level await — terminal-backend qualifies) is supported and returns the
 * module namespace. In the vitest/esbuild transform the same `import()` stays a native dynamic
 * import. So a plain `import()` works in BOTH paths. Types come via type-only `import type`.
 *
 * (A `new Function('return import(x)')` trick was rejected: it throws "dynamic import callback
 * was not specified" inside the vitest worker VM.)
 *
 * pickBackend() does the pure OS switch (win32 → ConPtyBackend, else → TmuxBackend). On Linux the
 * TmuxBackend is configured with the LOGGABLE convention so its emitted `tmux ...` strings are
 * byte-identical to loggable's legacy commands (locked by the lifecycle/real-tmux golden tests).
 */

import type { ITerminalBackend, TmuxBackendOptions } from '@ist/terminal-backend'

/**
 * loggable tmux convention (byte-identical to legacy loggable commands):
 *   - prefix '' — loggable pre-resolves names (e.g. `ist-demo`), backend must not re-prefix.
 *   - has-session uses the exact-match `=` anchor + `2>/dev/null` redirect.
 *   - lifecycle ops (new-session/kill/set-environment/rename) address the BARE name (no `=`).
 *   - set-option value is UNQUOTED.
 *   - quoteCommand:false — loggable builds the fully double-shell-escaped command argument itself
 *     (session-launch.linuxCreateInput → shell-escape.tmuxCommandArg), so the backend must append
 *     it verbatim rather than wrap it in double quotes.
 */
/**
 * D2 cold-start env-leak deny policy (security-mgr SSOT, DESIGN.md §D2 / THREAT-MODEL T2).
 *
 * On a tmux COLD START the first `new-session` promotes the launcher shell's env into the server
 * GLOBAL environment, which then propagates to every later session on that server. These keys
 * must never be promoted: the IST session token, the identity-api JWT secret, and any credential
 * following the `*_TOKEN` / `*_SECRET` / `*_KEY` naming convention (e.g. CLAUDE_CODE_OAUTH_TOKEN,
 * GEMINI_CLI_IDE_AUTH_TOKEN, AWS_SECRET_ACCESS_KEY). Suffix match is case-insensitive; sessions
 * that legitimately need a var still receive it via mechanism-A create-time env (`--env-var`),
 * which is session-local and unaffected by this guard.
 */
export const COLD_START_ENV_DENY: (string | RegExp)[] = [
  'IST_SESSION_TOKEN',
  'JWT_SECRET',
  /_(TOKEN|SECRET|KEY)$/i,
]

export const LOGGABLE_TMUX_OPTIONS: TmuxBackendOptions = {
  prefix: '',
  quoteTarget: false,
  exactMatch: true,
  hasSessionRedirect: true,
  lifecycleAnchor: false,
  quoteCommand: false,
  quoteOptionValue: false,
  // D2: sanitize the cold-start server-boot env so sensitive vars never reach the server global.
  coldStartEnvDeny: COLD_START_ENV_DENY,
}

let _backendPromise: Promise<ITerminalBackend> | undefined

/** Cached, lazily-loaded terminal backend configured for the loggable convention. */
export function getBackend(): Promise<ITerminalBackend> {
  if (!_backendPromise) {
    _backendPromise = import('@ist/terminal-backend').then((mod) =>
      // conpty:{prefix:''} mirrors the tmux prefix '' — loggable pre-resolves names (e.g.
      // `ist-demo`), so on win32 the ConPtyBackend must NOT re-apply its default 'ist--' prefix
      // (which would double-prefix to `ist--ist-demo`, desyncing the stream processor's registry
      // key). Linux is unaffected (conpty options are only read on win32).
      mod.pickBackend({ tmux: LOGGABLE_TMUX_OPTIONS, conpty: { prefix: '' } }),
    )
  }
  return _backendPromise
}

/** Test seam: reset the cached backend (used by real-tmux tests that inject a spy). */
export function __resetBackend(): void {
  _backendPromise = undefined
}

/**
 * Minimal slice of @ist/terminal-backend/v1's TerminalBackend used for startup-prompt input.
 * Declared structurally so tests can inject a fake without the real module.
 */
export interface StartupInputBackend {
  capture(name: string, opts?: { history?: number; onError?: 'empty' }): Promise<{ text: string }>
  typeText(name: string, text: string): Promise<void>
  pressKeys(name: string, keys: readonly string[]): Promise<void>
}

/** The slice of `@ist/terminal-backend/v1` used here. */
interface V1Module {
  createTerminalBackend(opts: {
    tmux?: { namespace?: string }
    conpty?: { namespace?: string }
  }): Promise<StartupInputBackend>
}

let _v1Promise: Promise<StartupInputBackend> | undefined

/**
 * Cached terminal-backend v1 instance (A / C5: @ist/cli-startup 0.3 io). Namespace '' on both
 * OSes — loggable passes the already-resolved session name (e.g. `ist--demo`), exactly as the
 * legacy backend does with prefix ''. Same tmux server / same ConPTY supervisor sessions.
 * No capability is required up front: on a ConPTY supervisor without `input.keyNames`,
 * pressKeys rejects and the (non-fatal) startup handling reports it.
 */
export function getV1Backend(): Promise<StartupInputBackend> {
  if (!_v1Promise) {
    // Subpath export: this package compiles with moduleResolution node10, which cannot see
    // `exports` subpaths for types — hence a non-literal specifier + a local structural type.
    // At runtime Node's require()/import() resolve `./v1` through `exports` normally.
    const V1_SPECIFIER = '@ist/terminal-backend/v1'
    _v1Promise = (import(V1_SPECIFIER) as Promise<V1Module>).then((v1) =>
      v1.createTerminalBackend({ tmux: { namespace: '' }, conpty: { namespace: '' } }),
    )
    // A failed load must not be cached forever.
    _v1Promise.catch(() => { _v1Promise = undefined })
  }
  return _v1Promise
}

/** Test seam: inject (or clear) the v1 backend used for startup input. */
export function __setV1Backend(b: StartupInputBackend | undefined): void {
  _v1Promise = b ? Promise.resolve(b) : undefined
}

/** @ist/cli-startup 0.3 io contract ({ capture, typeText, pressKeys }). */
export interface StartupIO {
  capture(): Promise<string>
  typeText(text: string): Promise<void>
  pressKeys(keys: string[]): Promise<void>
}

/**
 * cli-startup io over the v1 backend — 1:1 per the cli-startup README: plain `.text` capture with
 * 50 lines of history and `onError:'empty'` (a dead/missing pane reads as an empty screen);
 * typeText / pressKeys errors propagate.
 */
export function startupIO(b: StartupInputBackend, session: string): StartupIO {
  return {
    capture: async () => (await b.capture(session, { history: 50, onError: 'empty' })).text,
    typeText: (t) => b.typeText(session, t),
    pressKeys: (k) => b.pressKeys(session, k),
  }
}
