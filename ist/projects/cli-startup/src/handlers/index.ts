import { StartupPromptHandler } from '../types'
import { codexHandlers } from './codex'
import { cursorHandlers } from './cursor'

/**
 * Registry of startup handlers by CLI type
 */
const handlerRegistry: Record<string, StartupPromptHandler[]> = {
  codex: codexHandlers,
  cursor: cursorHandlers
}

/**
 * Get startup handlers for a CLI type
 * @param cliType CLI type identifier (e.g., 'codex', 'claude')
 * @returns Array of handlers, empty if none defined
 */
export function getHandlers(cliType: string): StartupPromptHandler[] {
  return handlerRegistry[cliType] || []
}

/**
 * Register custom handlers for a CLI type
 * @param cliType CLI type identifier
 * @param handlers Array of handlers to register
 */
export function registerHandlers(cliType: string, handlers: StartupPromptHandler[]): void {
  handlerRegistry[cliType] = handlers
}

/**
 * Check if handlers exist for a CLI type
 */
export function hasHandlers(cliType: string): boolean {
  return cliType in handlerRegistry && handlerRegistry[cliType].length > 0
}

// Re-export individual handlers for direct access
export { codexHandlers, cursorHandlers }
