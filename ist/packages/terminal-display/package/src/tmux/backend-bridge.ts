/**
 * CommonJS → ESM bridge for @ist/terminal-backend (T3.4).
 *
 * @ist/terminal-backend is ESM-only, but this package compiles with `module: commonjs`, under
 * which TypeScript would downlevel `import()` to `require()` and fail on an ESM-only package. We
 * therefore load it through a native dynamic import kept opaque to the TS transform (the
 * `new Function('return import(...)')` seam). Types come from a type-only static import (erased).
 *
 * Backend convention (byte-identical to the legacy terminal-display tmux surface):
 *   prefix '' · NO exact-match `=` · UNQUOTED target · has-session `2>/dev/null`
 * The session names terminal-display passes are already fully-formed (e.g. `ist--foo`), so no
 * prefixing/anchoring/quoting is applied — see tmux.golden.test.ts.
 */

import type { ITerminalBackend } from '@ist/terminal-backend'

// Native dynamic import that survives `module: commonjs` downleveling (would otherwise become
// require() and throw on the ESM-only package).
const nativeImport = new Function('spec', 'return import(spec)') as (
  spec: string
) => Promise<typeof import('@ist/terminal-backend')>

let _backend: ITerminalBackend | undefined
let _override: ITerminalBackend | undefined

/** @internal test seam — golden tests inject a recording TmuxBackend. Do not use in prod. */
export function __setBackend(b: ITerminalBackend | undefined): void {
  _override = b
  _backend = undefined
}

/** Lazily-created, cached backend (OS switch decided once). */
export async function getBackend(): Promise<ITerminalBackend> {
  if (_override) return _override
  if (_backend) return _backend
  const mod = await nativeImport('@ist/terminal-backend')
  _backend = mod.pickBackend({
    // Reproduce the legacy terminal-display tmux surface exactly.
    tmux: { prefix: '', exactMatch: false, quoteTarget: false },
    conpty: { prefix: '' },
  })
  return _backend
}
