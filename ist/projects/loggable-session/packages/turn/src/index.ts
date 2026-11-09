/**
 * @ist/loggable-turn
 *
 * Query session conversation turns by number
 */

import { sessionExistsViaBackend } from '@ist/loggable-tail'
import { syncSession } from '@ist/loggable-sync'
import { parseJsonlFile, isLastTurnLive } from './jsonl-parser'
import { resolveSessionJsonlPath, sessionExists, getSessionMetadata } from './session-resolver'
import { Turn, GetTurnsOptions } from './types'

export { Turn, GetTurnsOptions } from './types'
export { getSessionMetadata, sessionExists } from './session-resolver'

/**
 * Get a specific turn by number
 *
 * @param sessionName - The session name
 * @param turnNumber - Turn number (positive = from start, negative = from end, -1 = last)
 * @returns The turn or null if not found
 *
 * Async since 0.2.0: liveness of the last turn is checked via @ist/terminal-backend.
 */
export async function getTurn(sessionName: string, turnNumber: number): Promise<Turn | null> {
  const turns = getAllTurns(sessionName)

  if (turns.length === 0) {
    return null
  }

  let index: number

  if (turnNumber > 0) {
    // Positive: 1-indexed from start
    index = turnNumber - 1
  } else if (turnNumber < 0) {
    // Negative: from end (-1 = last)
    index = turns.length + turnNumber
  } else {
    return null // 0 is invalid
  }

  if (index < 0 || index >= turns.length) {
    return null
  }

  const turn = turns[index]

  // Last turn: live content if the tmux session is active, otherwise it cannot be live
  if (index === turns.length - 1) {
    return (await tmuxSessionExists(sessionName)) ? enrichWithLiveContent(sessionName, turn) : notLive(turn)
  }

  return turn
}

/**
 * Get multiple turns with filtering options
 *
 * @param sessionName - The session name
 * @param options - Filter options
 * @returns Array of turns
 *
 * Async since 0.2.0: liveness of the last turn is checked via @ist/terminal-backend.
 */
export async function getTurns(sessionName: string, options?: GetTurnsOptions): Promise<Turn[]> {
  const turns = getAllTurns(sessionName)

  if (turns.length === 0) {
    return []
  }

  // Handle 'last' option
  if (options?.last !== undefined) {
    const count = Math.min(options.last, turns.length)
    const result = turns.slice(-count)

    // Last turn: enrich if the tmux session is active, otherwise it cannot be live
    if (result.length > 0) {
      const lastIdx = result.length - 1
      result[lastIdx] = (await tmuxSessionExists(sessionName))
        ? await enrichWithLiveContent(sessionName, result[lastIdx])
        : notLive(result[lastIdx])
    }

    return result
  }

  // Handle 'from' and 'to' options
  const from = options?.from ?? 1
  const to = options?.to ?? turns.length

  // Convert to 0-indexed
  const startIndex = Math.max(0, from - 1)
  const endIndex = Math.min(turns.length, to)

  const result = turns.slice(startIndex, endIndex)

  // Actual last turn: enrich if the tmux session is active, otherwise it cannot be live
  if (result.length > 0 && endIndex === turns.length) {
    const lastIdx = result.length - 1
    result[lastIdx] = (await tmuxSessionExists(sessionName))
      ? await enrichWithLiveContent(sessionName, result[lastIdx])
      : notLive(result[lastIdx])
  }

  return result
}

/**
 * Get total number of turns in a session
 *
 * @param sessionName - The session name
 * @returns Number of turns
 */
export function getTurnCount(sessionName: string): number {
  return getAllTurns(sessionName).length
}

/**
 * Get all turns from a session
 */
function getAllTurns(sessionName: string): Turn[] {
  const jsonlPath = resolveSessionJsonlPath(sessionName)

  if (!jsonlPath) {
    return []
  }

  return parseJsonlFile(jsonlPath)
}

/**
 * Whether the session's terminal is running. A backend failure counts as not running
 * (same as the legacy sync `sessionExists`, which returned false on error).
 */
async function tmuxSessionExists(sessionName: string): Promise<boolean> {
  try {
    return await sessionExistsViaBackend(sessionName)
  } catch {
    return false
  }
}

/**
 * The parser marks an unanswered last turn `isLive: true` from the JSONL alone. When the session
 * is no longer running that turn can never complete, so drop the flag (ended session ≠ LIVE).
 */
function notLive(turn: Turn): Turn {
  if (!turn.isLive) return turn
  const { isLive: _isLive, ...rest } = turn
  return rest
}

/**
 * Enrich a live turn with real-time content from tmux
 * Uses sync to extract only new content (not already in logs).
 * Callers have already confirmed the session is running.
 * `await` also accepts the async syncSession of @ist/loggable-sync 0.2.x.
 */
async function enrichWithLiveContent(sessionName: string, turn: Turn): Promise<Turn> {
  try {
    const syncResult = await syncSession(sessionName, { tailLines: 100 })

    // Only add new content if we found a match and there's new content
    if (syncResult.matched && syncResult.newContent.trim()) {
      return {
        ...turn,
        assistantMessage: turn.assistantMessage
          ? `${turn.assistantMessage}\n\n--- Live Output ---\n${syncResult.newContent}`
          : `--- Live Output ---\n${syncResult.newContent}`,
        isLive: true,
      }
    }

    // No new content or couldn't match - return as-is but mark as live
    return {
      ...turn,
      isLive: true,
    }
  } catch {
    return turn
  }
}
