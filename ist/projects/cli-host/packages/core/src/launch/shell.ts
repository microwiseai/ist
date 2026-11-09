import type { BuildCommandOptions } from './types'

/**
 * Escape a string for use inside a POSIX single-quoted shell word.
 * (`'` → `'\''`). Caller supplies the surrounding quotes.
 */
export function escapeForShell(str: string): string {
  return str.replace(/'/g, "'\\''")
}

/**
 * Replace launch placeholders (currently `{{SESSION_NAME}}`) in profile content.
 */
export function replacePlaceholders(content: string, options: BuildCommandOptions): string {
  let result = content
  if (options.sessionName) {
    result = result.replace(/\{\{SESSION_NAME\}\}/g, options.sessionName)
  }
  return result
}
