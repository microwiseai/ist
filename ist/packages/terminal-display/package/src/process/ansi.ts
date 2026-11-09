/**
 * ANSI Escape Sequences for Terminal
 *
 * OSC (Operating System Command) sequences for terminal title setting
 */

/**
 * Set terminal tab/window title using ANSI escape sequence (OSC 0)
 *
 * This works with:
 * - VSCode terminal
 * - iTerm2
 * - Most modern terminal emulators
 *
 * @param title - Title to set
 * @returns true if title was set, false if not a TTY
 *
 * @example
 * ```typescript
 * setTerminalTabTitle('🤖my-project')
 * // Terminal tab now shows '🤖my-project'
 * ```
 */
export function setTerminalTabTitle(title: string): boolean {
  if (!process.stdout.isTTY) {
    return false
  }

  // OSC 0 - Set window title and icon name
  // Format: ESC ] 0 ; <title> BEL
  // ESC = \x1b, BEL = \x07
  process.stdout.write(`\x1b]0;${title}\x07`)
  return true
}

/**
 * Set terminal tab title using OSC 2 (title only, no icon)
 *
 * @param title - Title to set
 * @returns true if title was set, false if not a TTY
 */
export function setTerminalTitle(title: string): boolean {
  if (!process.stdout.isTTY) {
    return false
  }

  // OSC 2 - Set window title only
  process.stdout.write(`\x1b]2;${title}\x07`)
  return true
}

/**
 * Reset the terminal tab/window title back to the emulator's natural value.
 *
 * Emits an OSC 0 sequence with an EMPTY title (`ESC ] 0 ; BEL`). This clears
 * any title an inner program (e.g. an IST session) previously pushed, so that
 * terminals which derive the tab label from the last-seen escape sequence
 * (notably VSCode's `terminal.integrated.tabs.title = ${sequence}`) fall back
 * to their default — the process/shell name — once we detach or the session
 * exits.
 *
 * Why empty OSC 0 (and not the shell name): the outer shell (zsh/bash) re-emits
 * its own title on the next prompt via precmd/PROMPT_COMMAND, so an empty title
 * is the neutral hand-off — it stops advertising the session name without
 * guessing the shell. VSCode treats an empty `${sequence}` as "no title" and
 * falls back to the process name.
 *
 * @returns true if the reset was written, false if not a TTY
 *
 * @example
 * ```typescript
 * // After an interactive tmux attach returns (detach or exit):
 * resetTerminalTabTitle()
 * // Outer terminal tab returns to 'zsh' / process name instead of the session name
 * ```
 */
export function resetTerminalTabTitle(): boolean {
  if (!process.stdout.isTTY) {
    return false
  }

  // OSC 0 with empty title - Format: ESC ] 0 ; BEL
  // Clears both window title and icon name so ${sequence} consumers fall back.
  process.stdout.write(`\x1b]0;\x07`)
  return true
}

/**
 * Set terminal icon name using OSC 1
 *
 * @param name - Icon name to set
 * @returns true if set, false if not a TTY
 */
export function setTerminalIconName(name: string): boolean {
  if (!process.stdout.isTTY) {
    return false
  }

  // OSC 1 - Set icon name only
  process.stdout.write(`\x1b]1;${name}\x07`)
  return true
}
