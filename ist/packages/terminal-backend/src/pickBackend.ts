/**
 * Backend selection — a PURE OS SWITCH. No fallback, no runtime capability negotiation.
 *
 *   process.platform === 'win32'  →  ConPtyBackend  (constructed only on win32)
 *   otherwise                     →  TmuxBackend    (ships everywhere, no native dep)
 *
 * Thin packaging (D7, D14): the native chain — ConPtyBackend → @ist/conpty-supervisor →
 * node-pty + @xterm/headless — is only USED on win32. Since D14 the supervisor (pure JS on import)
 * and conpty-attach are regular dependencies installed everywhere, and node-pty ships as a
 * vendored win32 runtime inside the supervisor (no install/build on any OS; the GitLab registry
 * drops optionalDependencies). The guarantee "Linux/mac NEVER load conpty-supervisor/node-pty"
 * is enforced at the ConPtyBackend module boundary, NOT here: ConPtyBackend.ts carries ZERO
 * static import of node-pty / @ist/conpty-supervisor — it loads the supervisor via a variable-
 * specifier `await import(spec)` INSIDE its methods (the "node-pty is injected, not imported"
 * seam). So importing the ConPtyBackend *class* statically is cheap (only pulls interface.js),
 * and on Linux `pickBackend` never constructs it, so those `await import()` calls never fire and
 * the native chain is never resolved. `pickBackend()` therefore stays synchronous (non-breaking).
 *
 * (A pickBackend-layer lazy `require()` of ConPtyBackend was evaluated but reverted: it works in
 * prod ESM yet regresses the vitest suite — vitest does not intercept Node's createRequire for
 * `.js`→`.ts` — and the module-boundary deferral above already delivers the D7 guarantee, proven
 * by pickBackend.test.ts. Non-destructive principle wins.)
 *
 * Source of truth: PLAN-windows-native-conpty.md §5 · decisions-D1-D8.md D7.
 */

import type { ITerminalBackend } from './interface.js'
import { TmuxBackend, TMUX_BACKEND_KEYS, type TmuxBackendOptions } from './tmux/TmuxBackend.js'
import { ConPtyBackend, CONPTY_BACKEND_KEYS, type ConPtyBackendOptions } from './conpty/ConPtyBackend.js'
import { checkOptions } from './options.js'

export interface PickBackendOptions {
  /** Options forwarded to TmuxBackend when the tmux backend is selected. */
  tmux?: TmuxBackendOptions
  /** Options forwarded to ConPtyBackend when the conpty backend is selected. */
  conpty?: ConPtyBackendOptions
  /** Force a platform (testing only). Defaults to process.platform. */
  platform?: NodeJS.Platform
}

const PICK_BACKEND_KEYS: Readonly<Record<keyof Required<PickBackendOptions>, true>> = { tmux: true, conpty: true, platform: true }

export function pickBackend(options: PickBackendOptions = {}): ITerminalBackend {
  // R-CAP: validate BOTH backends' option bags, not only the one constructed — a typo in the
  // win32 options must not pass silently on Linux (and vice versa).
  checkOptions('pickBackend', 'pickBackend', options, PICK_BACKEND_KEYS)
  checkOptions('tmux', 'pickBackend.tmux', options.tmux, TMUX_BACKEND_KEYS)
  checkOptions('conpty', 'pickBackend.conpty', options.conpty, CONPTY_BACKEND_KEYS)
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    // win32 only: constructs ConPtyBackend. node-pty / @ist/conpty-supervisor are resolved
    // lazily *inside* ConPtyBackend methods (await import), never at construction — so this
    // path stays free of the native chain until a session op actually runs on Windows.
    return new ConPtyBackend(options.conpty)
  }
  return new TmuxBackend(options.tmux)
}
