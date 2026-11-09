/**
 * Tmux Window Name Management
 *
 * Functions for generating and setting tmux window names
 */

import { getDisplayConfig } from '../config'
import { getBackend } from './backend-bridge'

/**
 * Get tmux window name string
 *
 * @param sessionName - Name of the session
 * @param cliType - CLI type (claude, cursor, etc.)
 * @returns Formatted window name
 *
 * @example
 * ```typescript
 * getTmuxWindowName('my-project', 'claude')
 * // Returns: '✽ my-project'
 * ```
 */
export function getTmuxWindowName(sessionName: string, cliType: string = 'claude'): string {
  const config = getDisplayConfig(cliType)
  return `${config.icon} ${sessionName}`
}

/**
 * Set tmux window name for a session
 *
 * @param tmuxSession - Target tmux session name
 * @param sessionName - Display name for the session
 * @param cliType - CLI type (claude, cursor, etc.)
 *
 * @example
 * ```typescript
 * await setTmuxWindowName('ist--my-project', 'my-project', 'claude')
 * // Window name is now '✽ my-project'
 * ```
 */
export async function setTmuxWindowName(
  tmuxSession: string,
  sessionName: string,
  cliType: string = 'claude'
): Promise<void> {
  const windowName = getTmuxWindowName(sessionName, cliType)

  // Escape double quotes in window name (legacy behavior; the backend quotes the name verbatim,
  // so the emitted `rename-window -t <session> "<name>"` is byte-identical).
  const escapedName = windowName.replace(/"/g, '\\"')

  const backend = await getBackend()
  if (typeof backend.renameWindow !== 'function') {
    // Explicit gap (PLAN §3): a backend without rename-window must surface loudly, never no-op.
    throw new Error(
      `[${backend.displayName}] rename-window is not supported by this backend`
    )
  }
  // tmux-only surface: ConPtyBackend.renameWindow throws TerminalFeatureUnsupportedError (gate).
  await backend.renameWindow({ session: tmuxSession }, escapedName)

  // Keep the friendly window name pinned. tmux `automatic-rename` is ON by default, so it would
  // otherwise revert #W to the foreground process name (e.g. 'node') the moment the CLI runs —
  // and set-titles-string="#W" then pushes that process name to the OUTER terminal (the macOS
  // 'node' tab bug). Disabling automatic-rename makes '✽ <name>' persist. Best-effort and fully
  // guarded: backends without setOption (or non-tmux) no-op, and a failure here must never undo
  // the successful rename above or break session start.
  try {
    await backend.setOption?.({ session: tmuxSession }, 'automatic-rename', 'off')
  } catch {
    // enhancement only — swallow (window was already renamed)
  }
}
