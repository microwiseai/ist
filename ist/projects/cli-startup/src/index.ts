/**
 * @ist/cli-startup
 *
 * CLI startup prompt handler for IST
 * Automatically handles interactive prompts during CLI startup
 *
 * @example
 * ```typescript
 * import { handleStartup, hasHandlers } from '@ist/cli-startup'
 *
 * // Check if handlers exist for this CLI
 * if (hasHandlers('codex')) {
 *   const result = await handleStartup('ist--my-session', 'codex', {
 *     debug: true,
 *     io: {
 *       capture: async () => (await b.capture(name, { history: 50, onError: 'empty' })).text,
 *       typeText: (t) => b.typeText(name, t),
 *       pressKeys: (k) => b.pressKeys(name, k)
 *     }
 *   })
 *   if (result.handled) {
 *     console.log(`Handled: ${result.description}`)
 *   }
 * }
 * ```
 */

// Main exports
export { processStartupPrompts, handleStartup, hasHandlers, planResponse, toBackendKey, promptStillShown, CONFIRM_TAIL_LINES } from './StartupHandler'
export { SELECTION_LINE, hasNumberedSelection, normalizeScreen } from './screen'

// Types
export type {
  StartupPromptHandler,
  StartupHandlerOptions,
  StartupHandlerResult,
  StartupIO,
  StartupResponse
} from './types'

// Handler registry
export {
  getHandlers,
  registerHandlers,
  codexHandlers
} from './handlers'
