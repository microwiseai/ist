/**
 * Internal bridge: loggable-tail (CommonJS) → @ist/terminal-backend (ESM-only).
 *
 * IMPORTANT: this module is NOT re-exported from the package entrypoint (index.ts). Keeping the
 * @ist/terminal-backend type references OFF the public `dist/index.d.ts` means downstream sync
 * consumers (loggable-cli / -sync / -sync2 / -turn) do not need @ist/terminal-backend resolvable
 * at type-check time — only the public async `*ViaBackend` helpers (plain return types) are used.
 * Mirrors loggable-core's internal terminal-backend-bridge.
 *
 * tail is compiled to CommonJS; `tsc` down-levels the `import()` below to
 * `Promise.resolve().then(() => require('@ist/terminal-backend'))`. On Node 22.12+ (runtime is
 * Node 22.19) `require()` of a synchronous ESM module is supported and returns the namespace.
 */
import type { ITerminalBackend, TmuxBackendOptions } from '@ist/terminal-backend'

/**
 * loggable-tail tmux convention — byte-identical to the legacy tail commands:
 *   - prefix 'ist--'      : tail passes the bare name; backend re-prefixes → `ist--<name>`.
 *   - exactMatch false    : bare target, no `=` anchor (legacy tail used no anchor).
 *   - quoteTarget false   : unquoted target (legacy tail used no quotes).
 *   - hasSessionRedirect  : append ` 2>/dev/null` to has-session (legacy tail behavior).
 *
 * Locked by index.test.ts. Two behavior-preserving deltas the interface imposes (and that cannot
 * be removed without editing terminal-backend, out of scope): capture appends the pane location
 * suffix `:` (`ist--<name>:`, same active pane), and list-sessions omits the shell `2>/dev/null`
 * redirect (errors swallowed in JS instead). Both are functionally identical.
 */
export const TAIL_TMUX_OPTIONS: TmuxBackendOptions = {
  prefix: 'ist--',
  exactMatch: false,
  quoteTarget: false,
  hasSessionRedirect: true,
}

/**
 * captureScreen convention — byte-identical to smon-cli `prompt` (src/cli/prompt.ts), the
 * consumer captureScreen replaces: `tmux capture-pane -t ist--<name> -p -S -<lines>`, i.e. the
 * tail convention but with a BARE session target (no `:` location suffix).
 */
export const SCREEN_TMUX_OPTIONS: TmuxBackendOptions = {
  ...TAIL_TMUX_OPTIONS,
  bareLocationTarget: true,
}

let _backendPromise: Promise<ITerminalBackend> | undefined
let _screenBackendPromise: Promise<ITerminalBackend> | undefined

/** Cached, lazily-loaded terminal backend configured for the tail convention. */
export function getBackend(): Promise<ITerminalBackend> {
  if (!_backendPromise) {
    _backendPromise = import('@ist/terminal-backend').then((mod) =>
      mod.pickBackend({ tmux: TAIL_TMUX_OPTIONS }),
    )
  }
  return _backendPromise
}

/** Cached, lazily-loaded terminal backend configured for the captureScreen convention. */
export function getScreenBackend(): Promise<ITerminalBackend> {
  if (!_screenBackendPromise) {
    _screenBackendPromise = import('@ist/terminal-backend').then((mod) =>
      mod.pickBackend({ tmux: SCREEN_TMUX_OPTIONS }),
    )
  }
  return _screenBackendPromise
}

/** Test seam: reset the cached backends (used by the golden test). */
export function __resetBackend(): void {
  _backendPromise = undefined
  _screenBackendPromise = undefined
}

/** Test seam: inject the captureScreen backend (golden test records its argv). */
export function __setScreenBackend(backend: ITerminalBackend): void {
  _screenBackendPromise = Promise.resolve(backend)
}
