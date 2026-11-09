/**
 * Delivery verification utilities
 *
 * Uses diff-based verification: compares pane content before and after
 * Enter key to detect that the message was processed, independent of
 * prompt characters (>, ❯, etc.).
 */

import { capturePane } from './tmux.js'

export interface VerifyOptions {
  /** Number of characters from message start to check (default: 30) */
  checkLength?: number
}

export interface VerifyResult {
  verified: boolean
  reason?: string
}

/**
 * Verify message delivery using diff-based comparison.
 *
 * Verification passes if either condition is met:
 * - midContent !== afterContent (pane changed after Enter → message was processed)
 * - afterContent includes checkText (message text visible in pane)
 */
export function verifyDelivery(
  midContent: string,
  afterContent: string,
  checkText: string
): VerifyResult {
  const paneChanged = midContent !== afterContent
  const textVisible = afterContent.includes(checkText)

  if (paneChanged) {
    return { verified: true, reason: 'pane_changed' }
  }

  if (textVisible) {
    return { verified: true, reason: 'text_visible' }
  }

  return { verified: false }
}

/**
 * Check if message pattern exists in pane
 */
export async function hasMessagePattern(
  sessionName: string,
  pattern: string,
  captureLines?: number
): Promise<boolean> {
  const paneContent = await capturePane(sessionName, captureLines)
  return paneContent.includes(pattern)
}
