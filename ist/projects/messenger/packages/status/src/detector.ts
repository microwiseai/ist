/**
 * @ist/messenger-status - Status detector
 *
 * REFACTORED v0.3.0: Now uses @ist/detector-client (detection server)
 * instead of direct tmux capture via @ist/session-detector.
 *
 * Benefits:
 * - Centralized status from detection server
 * - No direct tmux dependency
 * - Real-time status updates via WebSocket
 */

import { DetectionClient } from '@ist/detector-client'
import type { SessionStatus } from '@ist/detector-client'
import { WaitingState, ReadyState, SubmissionState } from './types'

/** Hint for a blocked send while a permission/selection prompt is open (shared with waiting.ts) */
export const permissionHint = (session: string): string =>
  `Session is waiting on a dialog; nothing was sent. Read the dialog (imessenger pending ${session} --full). If it is yours to decide, answer it (key / send --no-enter), then send again. If not, report it to your manager.`

// Singleton client instance
let client: DetectionClient | null = null
let connectPromise: Promise<void> | null = null

/**
 * Get or create the detection client singleton
 */
function getClient(): DetectionClient {
  if (!client) {
    client = new DetectionClient({
      autoReconnect: true,
      reconnectIntervalMs: 2000,
      maxReconnectAttempts: 5
    })
  }
  return client
}

/**
 * Ensure client is connected
 */
async function ensureConnected(): Promise<DetectionClient> {
  const c = getClient()

  if (c.isConnected) {
    return c
  }

  // Avoid multiple concurrent connection attempts
  if (!connectPromise) {
    connectPromise = c.connect().finally(() => {
      connectPromise = null
    })
  }

  await connectPromise
  return c
}

/**
 * Check if session is waiting for user input
 * (permission prompt or question)
 *
 * Uses detection server for status.
 * Only 'waiting' (permission/question) blocks message delivery!
 * 'active' and 'idle' can receive messages.
 */
export async function isSessionWaiting(sessionName: string): Promise<WaitingState> {
  try {
    const c = await ensureConnected()
    const status = c.getStatus(sessionName)

    if (!status) {
      // Session not known to server - assume not waiting
      // This might happen if imonitor isn't running for this session
      return { waiting: false }
    }

    // Map server status to messenger WaitingState
    // IMPORTANT: Only 'waiting' (permission/question) should block message delivery!
    // 'active' state can receive messages - they queue in tmux buffer
    if (status.primary === 'waiting') {
      return {
        waiting: true,
        detail: 'permission',
        hint: getHintForWaitingDetail(sessionName, 'permission'),
      }
    }

    // Both 'idle' AND 'active' can receive messages
    // - idle: immediate processing
    // - active: queued in tmux buffer, processed when idle
    return { waiting: false }
  } catch {
    // If we can't connect to server, assume not waiting
    // This allows messages to be sent even when server is down
    return { waiting: false }
  }
}

/**
 * Check if Claude Code is ready to accept input
 */
export async function isClaudeReady(sessionName: string): Promise<ReadyState> {
  try {
    const c = await ensureConnected()
    const status = c.getStatus(sessionName)

    if (!status) {
      return { ready: false, detail: 'Session not found in detection server' }
    }

    // Ready states: idle, or active (can still receive input)
    if (status.primary === 'idle') {
      return { ready: true }
    }

    if (status.primary === 'active') {
      return { ready: true, detail: 'active but can accept input' }
    }

    return {
      ready: false,
      detail: status.primary,
    }
  } catch (e) {
    return { ready: false, detail: 'Failed to connect to detection server' }
  }
}

/**
 * Wait for Claude Code to be ready
 */
export async function waitForClaudeReady(
  sessionName: string,
  timeout: number = 10000,
  interval: number = 200
): Promise<boolean> {
  const startTime = Date.now()

  while (Date.now() - startTime < timeout) {
    const state = await isClaudeReady(sessionName)
    if (state.ready) {
      return true
    }
    await sleep(interval)
  }

  return false
}

/**
 * Check if a prompt was successfully submitted
 */
export async function isPromptSubmitted(
  sessionName: string,
  _promptText: string
): Promise<SubmissionState> {
  try {
    const c = await ensureConnected()
    const status = c.getStatus(sessionName)

    if (!status) {
      return { submitted: false }
    }

    // If Claude is active (thinking/using tools), prompt was submitted
    if (status.primary === 'active') {
      return { submitted: true }
    }

    // If waiting for permission, prompt was submitted but needs approval
    if (status.primary === 'waiting') {
      return { submitted: true }
    }

    return { submitted: false }
  } catch {
    return { submitted: false }
  }
}

/**
 * Reset detector state for a session
 * (No-op for server-based detection - server manages state)
 */
export function resetDetector(_sessionName: string): void {
  // No-op - server manages session state
}

/**
 * Clear all detector instances and disconnect
 */
export function clearDetectors(): void {
  if (client) {
    client.disconnect()
    client = null
  }
  connectPromise = null
}

// Helpers
function getHintForWaitingDetail(sessionName: string, detail?: 'permission' | 'question'): string {
  switch (detail) {
    case 'permission':
      return permissionHint(sessionName)
    case 'question':
      return 'Session is waiting for user input (question prompt)'
    default:
      return 'Session is waiting for user input'
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Connected detection client (or null when unavailable).
 * Used by waiting.ts; a connection failure rejects.
 */
export async function getConnectedClient(): Promise<any> {
  return ensureConnected()
}
