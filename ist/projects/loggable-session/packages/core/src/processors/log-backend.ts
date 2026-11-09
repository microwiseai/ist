/**
 * Terminal-backend access for the log processors (tmux-dip campaign, D10).
 *
 * The Linux log processors (PipePaneProcessor / OptimizedCaptureProcessor) used to shell out to
 * `tmux pipe-pane` / `tmux capture-pane` directly — both in the parent and inside the detached
 * `node -e` streamer they spawn. They now go through @ist/terminal-backend only; the detached
 * streamer `require()`s this compiled module by absolute path (same pattern as TerminalEmulator).
 *
 * Processor tmux convention (byte-identical to the legacy processor commands):
 *   legacy: `tmux capture-pane -t <s> -p -S -N`, `tmux pipe-pane -t <s> 'cat >> <raw>'`,
 *           `tmux pipe-pane -t <s> ''`
 *   → bare target: no `=` anchor (exactMatch:false), no `:` location (bareLocationTarget:true),
 *     unquoted (quoteTarget:false), no prefix (names are pre-resolved by LoggableSession).
 *   maxBuffer is per call site, as legacy: PipePane initial capture 10MB (its execSync option),
 *   OptimizedCapture 1MB (node exec default) — an oversize capture rejects, as legacy did.
 *
 * Error semantics (tmux-dip gate 5, locked by processor-errors.real.test.ts + log-backend.golden):
 * every legacy call here REJECTED on a tmux failure (no session / no server / command error /
 * oversize) and the callers catch. The backend capture swallows to '' by default, so the capture
 * call site opts in to `throwOnError: true` (typed rejection) → identical outcome. No call site
 * had a timeout in legacy (plain exec/execSync) → no timeoutMs (backend default: none).
 */

import type { ITerminalBackend, TmuxBackendOptions } from '@ist/terminal-backend'

export const PIPE_PANE_CAPTURE_MAX_BUFFER = 10 * 1024 * 1024
export const OPTIMIZED_CAPTURE_MAX_BUFFER = 1024 * 1024

export const LOG_PROCESSOR_TMUX_OPTIONS: TmuxBackendOptions = {
  prefix: '',
  exactMatch: false,
  quoteTarget: false,
  bareLocationTarget: true,
  maxBuffer: PIPE_PANE_CAPTURE_MAX_BUFFER,
}

const _backends = new Map<number, Promise<ITerminalBackend>>()
let _override: Promise<ITerminalBackend> | undefined

export function getLogBackend(maxBuffer: number = PIPE_PANE_CAPTURE_MAX_BUFFER): Promise<ITerminalBackend> {
  if (_override) return _override
  let p = _backends.get(maxBuffer)
  if (!p) {
    p = import('@ist/terminal-backend').then((mod) =>
      mod.pickBackend({ tmux: { ...LOG_PROCESSOR_TMUX_OPTIONS, maxBuffer }, conpty: { prefix: '' } }),
    )
    _backends.set(maxBuffer, p)
  }
  return p
}

/** Test seam: inject a backend (e.g. a TmuxBackend with a recording runArgv executor). */
export function __setLogBackend(backend: ITerminalBackend | undefined): void {
  _override = backend ? Promise.resolve(backend) : undefined
}

/**
 * Plain capture of the last `lines` lines of scrollback (`capture-pane -t <s> -p -S -<lines>`).
 * REJECTS on any failure (legacy exec semantics): throwOnError is explicit at this call site.
 */
export async function captureForLog(
  session: string,
  lines: number,
  maxBuffer: number = PIPE_PANE_CAPTURE_MAX_BUFFER,
): Promise<string> {
  const backend = await getLogBackend(maxBuffer)
  const { content } = await backend.capture({ session }, { lines, throwOnError: true })
  return content
}

/** Server-owned raw tee: `pipe-pane -t <s> 'cat >> <file>'`. Throws on failure. */
export async function startRawLog(session: string, file: string): Promise<void> {
  const backend = await getLogBackend()
  await backend.startOutputLog!({ session }, file, { format: 'raw' })
}

/** Close the pane pipe: `pipe-pane -t <s> ''`. Throws on failure (callers ignore). */
export async function stopRawLog(session: string): Promise<void> {
  const backend = await getLogBackend()
  await backend.stopOutputLog!({ session }, { format: 'raw' })
}
