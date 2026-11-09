/**
 * Tmux Command Executor
 *
 * T3.4 (PLAN-windows-native-conpty.md, M3): the byte-identical-mappable surfaces
 * (tmuxSessionExists → backend.hasSession, setTmuxOption → backend.setOption) are DELEGATED to
 * @ist/terminal-backend (pickBackend → TmuxBackend on Linux, ConPtyBackend on win32). On Linux
 * the emitted `tmux ...` strings are byte-identical (locked by tmux.golden.test.ts). set-option
 * is a tmux-only surface: ConPtyBackend declares it unsupported and its setOption() throws
 * TerminalFeatureUnsupportedError — surfaced LOUDLY here (PLAN §3, no silent no-op).
 *
 * execTmux() (generic shell-string exec) was REMOVED in 0.7.0: it was an arbitrary shell-string
 * execution path that bypassed @ist/terminal-backend (tmux-dip D10; no shell-string delegation).
 */

import { getBackend } from './backend-bridge'

/**
 * Set a tmux option for a session.
 *
 * Delegated to backend.setOption. On Linux TmuxBackend emits the byte-identical
 * `tmux set-option -t <session> <option> "<value>"`; on win32 ConPtyBackend throws
 * TerminalFeatureUnsupportedError (tmux-only surface — transparent gap, not a no-op).
 *
 * @param session - Target tmux session name (already fully-formed, e.g. `ist--foo`)
 * @param option - Option name
 * @param value - Option value
 * @param options - Execution options
 */
export async function setTmuxOption(
  session: string,
  option: string,
  value: string,
  options: { throwOnError?: boolean } = {}
): Promise<void> {
  const { throwOnError = true } = options
  try {
    const backend = await getBackend()
    if (typeof backend.setOption !== 'function') {
      // Explicit gap (PLAN §3): a backend without set-option must surface loudly, never no-op.
      throw new Error(
        `[${backend.displayName}] set-option is not supported by this backend`
      )
    }
    await backend.setOption({ session }, option, value)
  } catch (error) {
    if (throwOnError) {
      throw error
    }
  }
}

/**
 * Check if a tmux session exists.
 *
 * Delegated to backend.hasSession — byte-identical `tmux has-session -t <session> 2>/dev/null`.
 *
 * @param session - Session name to check
 * @returns true if session exists
 */
export async function tmuxSessionExists(session: string): Promise<boolean> {
  const backend = await getBackend()
  return backend.hasSession({ session })
}
