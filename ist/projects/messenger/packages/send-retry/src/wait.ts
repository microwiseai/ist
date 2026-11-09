/**
 * Wait utilities for session state detection
 */

import { capturePane, sleep } from './tmux.js'

export interface WaitOptions {
  /** Polling interval in ms (default: 500) */
  pollInterval?: number
  /** Maximum wait time in ms (default: 30000) */
  timeout?: number
  /** Number of stable checks required (default: 2) */
  stableChecks?: number
}

export interface WaitResult {
  idle: boolean
  elapsed: number
  lastContent?: string
  timedOut?: boolean
}

/**
 * Wait for session to become idle (no content changes)
 * Detects idle by comparing consecutive pane captures
 */
export async function waitForIdle(
  sessionName: string,
  options: WaitOptions = {}
): Promise<WaitResult> {
  const {
    pollInterval = 500,
    timeout = 30000,
    stableChecks = 2
  } = options

  const startTime = Date.now()
  let lastContent = ''
  let stableCount = 0

  while (Date.now() - startTime < timeout) {
    const content = await capturePane(sessionName)

    if (content === lastContent) {
      stableCount++
      if (stableCount >= stableChecks) {
        return {
          idle: true,
          elapsed: Date.now() - startTime,
          lastContent: content
        }
      }
    } else {
      stableCount = 0
      lastContent = content
    }

    await sleep(pollInterval)
  }

  return {
    idle: false,
    elapsed: Date.now() - startTime,
    lastContent,
    timedOut: true
  }
}

/**
 * Wait for a specific pattern to appear in pane
 */
export async function waitForPattern(
  sessionName: string,
  pattern: string | RegExp,
  options: WaitOptions = {}
): Promise<WaitResult & { matched: boolean }> {
  const {
    pollInterval = 500,
    timeout = 30000
  } = options

  const startTime = Date.now()

  while (Date.now() - startTime < timeout) {
    const content = await capturePane(sessionName)

    const matched = typeof pattern === 'string'
      ? content.includes(pattern)
      : pattern.test(content)

    if (matched) {
      return {
        idle: true,
        matched: true,
        elapsed: Date.now() - startTime,
        lastContent: content
      }
    }

    await sleep(pollInterval)
  }

  return {
    idle: false,
    matched: false,
    elapsed: Date.now() - startTime,
    timedOut: true
  }
}

/**
 * Wait for prompt indicator (e.g., ">" at line start)
 */
export async function waitForPrompt(
  sessionName: string,
  promptPattern: string = '>',
  options: WaitOptions = {}
): Promise<WaitResult> {
  const {
    pollInterval = 500,
    timeout = 30000,
    stableChecks = 2
  } = options

  const startTime = Date.now()
  let stableCount = 0
  let lastContent = ''

  while (Date.now() - startTime < timeout) {
    const content = await capturePane(sessionName)
    const lines = content.trim().split('\n')
    const lastLine = lines[lines.length - 1] || ''

    // Check if last line starts with prompt or contains prompt indicator
    const hasPrompt = lastLine.startsWith(promptPattern) ||
                     lastLine.includes(promptPattern + ' ')

    if (hasPrompt && content === lastContent) {
      stableCount++
      if (stableCount >= stableChecks) {
        return {
          idle: true,
          elapsed: Date.now() - startTime,
          lastContent: content
        }
      }
    } else {
      stableCount = hasPrompt ? 1 : 0
      lastContent = content
    }

    await sleep(pollInterval)
  }

  return {
    idle: false,
    elapsed: Date.now() - startTime,
    lastContent,
    timedOut: true
  }
}
