import { StartupPromptHandler } from '../types'

/**
 * Codex CLI startup prompt handlers
 *
 * Codex has interactive prompts during startup (order seen on 0.166: daemon → update → trust):
 * 1. Background-server (app-server daemon) settings mismatch — CLI and the shared daemon
 *    disagree on feature defaults. Answer `1. Run without daemon this time`. NEVER `2`
 *    ("Restart with these settings") — it changes the shared daemon for every other client.
 * 2. Update prompt — default selection is `1. Update now`, so a stray Enter updates globally.
 * 3. Trust prompt — 0.166 `Trust this folder? … 1. Trust and continue`; older
 *    `Do you trust the contents … 1. Yes`.
 *
 * Codex ≥0.166 selects AND commits on a single digit, so every response is the digit alone
 * (no Enter): an Enter after it would land on the next screen (e.g. the update window's
 * `Update now`). Older codex needs Enter after the digit → `confirmIfStillShown: ['Enter']`
 * presses it only while the same prompt is still the bottom prompt and no other prompt has
 * appeared after it.
 */
export const codexHandlers: StartupPromptHandler[] = [
  {
    pattern: /Background server has incompatible feature settings[\s\S]*1\.\s*Run without daemon/,
    response: { text: '1' },  // Run without daemon this time (never 2: changes shared daemon)
    confirmIfStillShown: ['Enter'],
    description: 'Run Codex without the incompatible background server',
    delayAfter: 1000
  },
  {
    pattern: /Update available[\s\S]*1\.\s*Update now/,
    response: { text: '2' },  // Skip update
    confirmIfStillShown: ['Enter'],
    description: 'Skip Codex update prompt',
    delayAfter: 1000
  },
  {
    pattern: /(?:Trust this folder\?[\s\S]*1\.\s*Trust and continue|Do you trust the contents[\s\S]*1\.\s*Yes)/,
    response: { text: '1' },  // Trust
    confirmIfStillShown: ['Enter'],
    description: 'Trust directory prompt',
    delayAfter: 500
  }
]
