/**
 * Tmux Status Bar Management
 *
 * Functions for generating and applying tmux status bar content
 */

import { getDisplayConfig } from '../config'
import { StatusBarIdentity } from '../types'
import { setTmuxOption } from './executor'

/** Separator between profile and role in the identity segment */
const IDENTITY_SEPARATOR = ' · '

/**
 * status-right-length applied alongside status-right. tmux's default (40) truncates the
 * identity segment + label + clock, so it is raised explicitly.
 */
export const STATUS_RIGHT_LENGTH = '80'

/**
 * Make an externally-sourced value (profile name / role) safe to embed in a tmux format string
 * that is passed as a double-quoted shell argument:
 * - control chars and shell-active chars inside double quotes (`"` `$` `` ` `` `\`) are dropped
 * - `#` is escaped to `##` so tmux renders it literally instead of as a format directive
 * - surrounding whitespace is trimmed
 */
function sanitizeStatusSegment(value: string | undefined): string {
  if (!value) return ''
  return value
    .replace(/[\u0000-\u001f\u007f"$`\\]/g, '')
    .trim()
    .replace(/#/g, '##')
}

/**
 * Build the identity segment text ("<profile> · <role>", or whichever part is present).
 * Returns '' when neither value is present.
 */
export function formatStatusIdentity(identity: StatusBarIdentity = {}): string {
  return [sanitizeStatusSegment(identity.profile), sanitizeStatusSegment(identity.role)]
    .filter(part => part.length > 0)
    .join(IDENTITY_SEPARATOR)
}

/**
 * Get tmux status bar left content string
 *
 * @param sessionName - Name of the session
 * @param cliType - CLI type (claude, cursor, etc.)
 * @returns Formatted status bar left string
 *
 * @example
 * ```typescript
 * getTmuxStatusLeft('my-project', 'claude')
 * // Returns: '#[bg=blue,fg=white,bold] ✽ my-project #[default] '
 * ```
 */
export function getTmuxStatusLeft(sessionName: string, cliType: string = 'claude'): string {
  const config = getDisplayConfig(cliType)
  return `#[bg=${config.statusBarColor},fg=white,bold] ${config.icon} ${sessionName} #[default] `
}

/**
 * Get tmux status bar right content string
 *
 * When a profile and/or role is given, an identity segment is prepended:
 * `#[fg=cyan,bold]<profile> · <role>#[default] | ` — absent/empty parts are omitted, and with
 * neither present the output is byte-identical to the legacy (identity-less) string.
 *
 * @param cliType - CLI type (claude, cursor, etc.)
 * @param identity - Optional profile / role (role = profile's `sessionRole`, verbatim)
 * @returns Formatted status bar right string
 *
 * @example
 * ```typescript
 * getTmuxStatusRight('claude')
 * // Returns: '#[fg=yellow]Claude Code Session#[default] | %H:%M %d-%b'
 *
 * getTmuxStatusRight('claude', { profile: 'demo-worker', role: 'worker' })
 * // Returns: '#[fg=cyan,bold]demo-worker · worker#[default] | #[fg=yellow]Claude Code Session#[default] | %H:%M %d-%b'
 * ```
 */
export function getTmuxStatusRight(
  cliType: string = 'claude',
  identity: StatusBarIdentity = {}
): string {
  const config = getDisplayConfig(cliType)
  const base = `#[fg=yellow]${config.statusBarLabel} Session#[default] | %H:%M %d-%b`
  const identityText = formatStatusIdentity(identity)
  return identityText ? `#[fg=cyan,bold]${identityText}#[default] | ${base}` : base
}

/**
 * Apply tmux status bar settings to a session
 *
 * Sets:
 * - status-left-length
 * - status-left
 * - status-right-length
 * - status-right
 *
 * @param tmuxSession - Target tmux session name
 * @param sessionName - Display name for the session
 * @param cliType - CLI type (claude, cursor, etc.)
 * @param identity - Optional profile / role shown on the right side
 *
 * @example
 * ```typescript
 * await applyTmuxStatusBar('ist--my-project', 'my-project', 'claude')
 * ```
 */
export async function applyTmuxStatusBar(
  tmuxSession: string,
  sessionName: string,
  cliType: string = 'claude',
  identity: StatusBarIdentity = {}
): Promise<void> {
  const statusLeft = getTmuxStatusLeft(sessionName, cliType)
  const statusRight = getTmuxStatusRight(cliType, identity)

  // Set status bar length to accommodate longer session names
  await setTmuxOption(tmuxSession, 'status-left-length', '40')

  // Set status bar content
  await setTmuxOption(tmuxSession, 'status-left', statusLeft)
  await setTmuxOption(tmuxSession, 'status-right-length', STATUS_RIGHT_LENGTH)
  await setTmuxOption(tmuxSession, 'status-right', statusRight)
}
