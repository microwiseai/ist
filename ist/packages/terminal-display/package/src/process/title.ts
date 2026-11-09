/**
 * Process Title Management
 *
 * Sets Node.js process.title for terminal display
 */

import { getDisplayConfig } from '../config'
import { setTerminalTabTitle } from './ansi'

/**
 * Set process title for terminal display
 *
 * This is the Single Source of Truth for process title formatting.
 * All tools should use this function for consistent display.
 *
 * Sets both:
 * - Node.js process.title (visible in `ps` command)
 * - Terminal tab title via ANSI escape (visible in terminal UI)
 *
 * @param sessionName - Name of the session
 * @param cliType - CLI type (claude, cursor, etc.) - defaults to 'claude'
 * @returns The title that was set
 *
 * @example
 * ```typescript
 * // In session start
 * setProcessTitle('my-project', 'claude')
 * // process.title = '✽my-project'
 * // Terminal tab shows '✽my-project'
 *
 * // In session attach (same format!)
 * setProcessTitle('my-project', 'claude')
 * // Consistent with start
 * ```
 */
export function setProcessTitle(sessionName: string, cliType: string = 'claude'): string {
  const config = getDisplayConfig(cliType)
  const title = `${config.icon}${sessionName}`

  // Set Node.js process title (visible in ps)
  process.title = title

  // Also set terminal tab title using ANSI escape sequence
  setTerminalTabTitle(title)

  return title
}

/**
 * Get formatted process title without setting it
 *
 * Useful for preview or logging purposes
 *
 * @param sessionName - Name of the session
 * @param cliType - CLI type (claude, cursor, etc.)
 * @returns Formatted title string
 */
export function getProcessTitle(sessionName: string, cliType: string = 'claude'): string {
  const config = getDisplayConfig(cliType)
  return `${config.icon}${sessionName}`
}
