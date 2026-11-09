/**
 * @ist/loggable-sync
 *
 * Extract new content from tail output by matching with last logged response
 */

import { tailSessionViaBackend, sessionExistsViaBackend } from '@ist/loggable-tail'
import { SyncResult, SyncOptions } from './types'
import { extractAnchor, fuzzyFindAnchor, normalizeText } from './text-matcher'
import { getLastAssistantText, getSessionMetadata } from './jsonl-reader'

export { SyncResult, SyncOptions } from './types'
export { normalizeText, extractAnchor } from './text-matcher'
export { getLastAssistantText } from './jsonl-reader'

const DEFAULT_OPTIONS: Required<SyncOptions> = {
  tailLines: 100,
  minAnchorLength: 30,
  maxAnchorLength: 200
}

/**
 * Get new content from a session's tail output that isn't in the logs yet
 *
 * @param sessionName - The session name
 * @param options - Sync options
 * @returns Sync result with new content
 *
 * Async since 0.2.0: the terminal is read via @ist/terminal-backend.
 */
export async function syncSession(sessionName: string, options?: SyncOptions): Promise<SyncResult> {
  const opts = { ...DEFAULT_OPTIONS, ...options }

  // Check tmux session exists (a backend failure counts as not running, like the legacy sync check)
  if (!(await sessionExistsViaBackend(sessionName).catch(() => false))) {
    return {
      newContent: '',
      matched: false,
      anchorText: null,
      matchPosition: -1,
      tailLength: 0
    }
  }

  // Get tail output
  const tailOutput = await tailSessionViaBackend(sessionName, { lines: opts.tailLines })

  if (!tailOutput || tailOutput.trim() === '') {
    return {
      newContent: '',
      matched: false,
      anchorText: null,
      matchPosition: -1,
      tailLength: 0
    }
  }

  // Get last assistant text directly from JSONL (not enriched with live content)
  const metadata = getSessionMetadata(sessionName)
  if (!metadata?.claude_session_id) {
    return {
      newContent: tailOutput.trim(),
      matched: false,
      anchorText: null,
      matchPosition: -1,
      tailLength: tailOutput.length
    }
  }

  const lastAssistantText = getLastAssistantText(metadata.claude_session_id)

  if (!lastAssistantText) {
    // No logged assistant message, return all tail output as new
    return {
      newContent: tailOutput.trim(),
      matched: false,
      anchorText: null,
      matchPosition: -1,
      tailLength: tailOutput.length
    }
  }

  // Extract anchor from last assistant message
  const anchor = extractAnchor(
    lastAssistantText,
    opts.minAnchorLength,
    opts.maxAnchorLength
  )

  if (!anchor) {
    // Assistant message too short to create anchor
    return {
      newContent: tailOutput.trim(),
      matched: false,
      anchorText: null,
      matchPosition: -1,
      tailLength: tailOutput.length
    }
  }

  // Try to find anchor in tail output
  const matchResult = fuzzyFindAnchor(tailOutput, anchor, opts.minAnchorLength)

  if (!matchResult) {
    // Anchor not found - either scrolled off or mismatch
    // Return empty (no way to know what's new)
    return {
      newContent: '',
      matched: false,
      anchorText: anchor,
      matchPosition: -1,
      tailLength: tailOutput.length
    }
  }

  return {
    newContent: matchResult.content,
    matched: true,
    anchorText: anchor,
    matchPosition: matchResult.position,
    tailLength: tailOutput.length
  }
}

/**
 * Check if session has new content since last log
 */
export async function hasNewContent(sessionName: string, options?: SyncOptions): Promise<boolean> {
  const result = await syncSession(sessionName, options)
  return result.matched && result.newContent.trim() !== ''
}

/**
 * Get only the new content (convenience function)
 */
export async function getNewContent(sessionName: string, options?: SyncOptions): Promise<string> {
  return (await syncSession(sessionName, options)).newContent
}
