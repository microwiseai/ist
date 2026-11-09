/**
 * Session Display - Unified Display Application
 *
 * Single function to apply all display settings consistently
 */

import { SessionDisplayOptions, DisplayApplyResult } from '../types'
import { getDisplayConfig } from '../config'
import { setProcessTitle } from '../process'
import { setTerminalTabTitle } from '../process/ansi'
import { applyTmuxStatusBar } from '../tmux/status-bar'
import { setTmuxWindowName } from '../tmux/window'
import { setTitles, WINDOW_FOCUSED_STRING } from '../tmux/set-titles'

/**
 * Apply all session display settings at once
 *
 * This is the recommended function for setting up session display.
 * Ensures consistent formatting across start and attach operations.
 *
 * Applies:
 * 1. process.title (Node.js level)
 * 2. Terminal tab title (ANSI escape, if TTY)
 * 3. Tmux status bar (if tmuxSession provided) — incl. optional profile · role segment
 * 4. Tmux window name (if tmuxSession provided)
 *
 * @param options - Display options
 * @returns Result indicating what was applied
 *
 * @example
 * ```typescript
 * // On session start
 * await applySessionDisplay({
 *   sessionName: 'my-project',
 *   cliType: 'claude',
 *   tmuxSession: 'ist--my-project',
 *   profile: 'demo-worker',  // optional
 *   role: 'worker',          // optional — the profile's sessionRole, verbatim
 * })
 *
 * // On session attach (same call, ensures consistency!)
 * await applySessionDisplay({
 *   sessionName: 'my-project',
 *   cliType: 'claude'
 *   // No tmuxSession - only process title is set
 * })
 * ```
 */
export async function applySessionDisplay(
  options: SessionDisplayOptions
): Promise<DisplayApplyResult> {
  const { sessionName, cliType = 'claude', tmuxSession, profile, role } = options
  const config = getDisplayConfig(cliType)

  // 1. Set process title (always)
  const processTitle = setProcessTitle(sessionName, cliType)

  // 2. Terminal tab title is set by setProcessTitle, but track if it worked
  const terminalTab = process.stdout.isTTY ?? false

  // 3 & 4. Tmux settings (only if tmuxSession provided)
  let tmuxStatusBar: boolean | undefined
  let tmuxWindowName: boolean | undefined
  let tmuxSetTitles: boolean | undefined

  if (tmuxSession) {
    try {
      await applyTmuxStatusBar(tmuxSession, sessionName, cliType, { profile, role })
      tmuxStatusBar = true
    } catch {
      tmuxStatusBar = false
    }

    try {
      await setTmuxWindowName(tmuxSession, sessionName, cliType)
      tmuxWindowName = true
    } catch {
      tmuxWindowName = false
    }

    // ADDITIVE (fixes the 'node' tab bug on macOS Node14+/detach): ask tmux itself to push
    // the OSC-0 title to the OUTER terminal via set-titles. This does NOT replace the
    // process.title / ANSI-OSC path above — it runs *in addition* so terminals where the
    // legacy path is a no-op (macOS, non-TTY writer) still show the window's friendly name
    // instead of 'node'. Fully self-guarded (try/catch + internal no-op) — never throws on a
    // non-tmux host or tmux failure. Emits the byte-identical PoC commands:
    //   tmux set-option -g set-titles on
    //   tmux set-option -g set-titles-string "#W"
    // #W = tmux window name (this system's '✽ <name>' friendly name), so the OUTER terminal
    // tab shows the friendly name instead of the ist--<name> session id (#S).
    try {
      tmuxSetTitles = await setTitles({ enabled: true, titleString: WINDOW_FOCUSED_STRING })
    } catch {
      tmuxSetTitles = false
    }
  }

  return {
    processTitle,
    terminalTab,
    tmuxStatusBar,
    tmuxWindowName,
    tmuxSetTitles,
  }
}

/**
 * Apply display settings for attach operation
 *
 * Convenience wrapper that only sets process title (no tmux changes).
 * Use this when attaching to an existing session. The tmux status bar (incl. profile · role)
 * is a per-session tmux option set once by applySessionDisplay at start, so it persists across
 * attach/detach and is intentionally not re-applied here.
 *
 * @param sessionName - Name of the session
 * @param cliType - CLI type (claude, cursor, etc.)
 * @returns The process title that was set
 */
export function applyAttachDisplay(sessionName: string, cliType: string = 'claude'): string {
  return setProcessTitle(sessionName, cliType)
}
