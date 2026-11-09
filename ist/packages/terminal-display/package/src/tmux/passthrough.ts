/**
 * tmux allow-passthrough + OSC escape passthrough  (PORTED from PoC, Mac-validated)
 *
 * Source of truth: projects/experimental/tmux-title-poc/src/passthrough.ts
 *
 * Lets an application push an OSC-0 (set-title) through tmux to the OUTER terminal.
 * tmux 3.3+ (`allow-passthrough` option). Two mechanisms:
 *   1. DCS passthrough:  ESC P tmux ; ESC <OSC> ESC \        (works without allow-passthrough)
 *   2. direct OSC 0:     ESC ] 0 ; TITLE BEL                 (requires allow-passthrough on)
 *
 * ADDITIVE ONLY — a parallel path. Existing paths are untouched.
 *
 * Escape sequences below are BYTE-IDENTICAL to the PoC. Do not alter. The tmux set-option /
 * show-option go through @ist/terminal-backend (0.7.0, tmux-dip D10) with byte-identical argv.
 *
 * SECURITY NOTE (from PoC): allow-passthrough can be abused (a program spoofing the terminal
 * title). Enable deliberately; `on` restricts to the current pane's program, `all` is broader.
 */
import { getBackend } from './backend-bridge'

export interface PassthroughOptions {
  /** allow-passthrough setting: on | off | all */
  mode: 'on' | 'off' | 'all'
}


/**
 * Set allow-passthrough (tmux 3.3+).
 * NON-TMUX / FAILURE → false silently. Never throws (async since 0.7.0).
 *
 * Delegated to backend.setGlobalOption. tmux argv (byte-identical to the legacy shell string
 * `tmux set-option -g allow-passthrough <mode>`): ['set-option','-g','allow-passthrough',<mode>].
 * ConPtyBackend throws Unsupported('global-option') → false.
 */
export async function setAllowPassthrough(options: PassthroughOptions): Promise<boolean> {
  try {
    const backend = await getBackend()
    if (typeof backend.setGlobalOption !== 'function') return false
    await backend.setGlobalOption('allow-passthrough', options.mode)
    return true
  } catch {
    return false
  }
}

/**
 * Send an OSC-0 title to the outer terminal via DCS passthrough.
 * Format (byte-identical to PoC): ESC P tmux ; ESC ESC ] 0 ; title BEL ESC \
 *
 * FAILURE → false silently. Never throws.
 */
export function sendTitleViaDCS(title: string): boolean {
  try {
    // DCS passthrough: \x1bPtmux;\x1b\x1b]0;<title>\x07\x1b\\
    const seq = `\x1bPtmux;\x1b\x1b]0;${title}\x07\x1b\\`
    process.stdout.write(seq)
    return true
  } catch {
    return false
  }
}

/**
 * Send a direct OSC-0 title (requires allow-passthrough on).
 * Format (byte-identical to PoC): ESC ] 0 ; title BEL
 *
 * FAILURE → false silently. Never throws.
 */
export function sendTitleViaOSC(title: string): boolean {
  try {
    const seq = `\x1b]0;${title}\x07`
    process.stdout.write(seq)
    return true
  } catch {
    return false
  }
}

/**
 * Read current allow-passthrough setting (best-effort; empty string on failure). Async since 0.7.0.
 *
 * Delegated to backend.getGlobalOption → ['show-option','-g','-v','allow-passthrough'].
 */
export async function getPassthroughConfig(): Promise<string> {
  try {
    const backend = await getBackend()
    if (typeof backend.getGlobalOption !== 'function') return ''
    return await backend.getGlobalOption('allow-passthrough')
  } catch {
    return ''
  }
}
