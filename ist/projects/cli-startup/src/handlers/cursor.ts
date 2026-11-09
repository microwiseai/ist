import { StartupPromptHandler } from '../types'

/**
 * Cursor Agent CLI startup prompt handlers
 *
 * Cursor Agent has interactive prompts during startup:
 * 1. Trust prompt - when entering a new/untrusted directory
 */
export const cursorHandlers: StartupPromptHandler[] = [
  {
    pattern: /Workspace Trust Required[\s\S]*\[a\]\s*Trust this workspace/,
    response: 'a',  // Trust workspace
    description: 'Trust workspace prompt',
    delayAfter: 2000
  }
]
