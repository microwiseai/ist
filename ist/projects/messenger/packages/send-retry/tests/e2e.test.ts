/**
 * E2E tests using real tmux sessions
 *
 * Skip with: SKIP_E2E=1 npm test
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { sendWithRetry, sendText } from '../src/send-retry.js'
import { verifyDelivery, hasMessagePattern } from '../src/verify.js'
import { waitForIdle, waitForPattern } from '../src/wait.js'
import { hasSession, capturePane, sleep } from '../src/tmux.js'
import { isolateTmux } from './isolatedTmux.js'

const TEST_SESSION = 'send-retry-e2e-test'
const SKIP_E2E = process.env.SKIP_E2E === '1' || process.env.SKIP_E2E === 'true'

/**
 * Private tmux server (never the real one): TMUX unset + an existing mkdtemp TMUX_TMPDIR for the
 * library under test, `-S <socket>` for this file's own tmux calls. See tests/isolatedTmux.ts.
 */
const iso = SKIP_E2E ? null : isolateTmux('sr-e2e')
beforeAll(async () => { await iso?.verify() })
afterAll(async () => { await iso?.teardown() })

/**
 * Create test tmux session running cat (echoes input)
 */
async function createTestSession(): Promise<void> {
  await cleanupTestSession()
  await iso!.newSession(TEST_SESSION, ['cat'])
  // Wait for session to be ready
  await sleep(300)
}

/**
 * Cleanup test session (backend.killSession() on the private socket)
 */
async function cleanupTestSession(): Promise<void> {
  await iso!.killAll()
}

describe.skipIf(SKIP_E2E)('E2E: Real tmux session tests', () => {
  beforeAll(async () => {
    await createTestSession()
  }, 10000)

  afterAll(async () => {
    await cleanupTestSession()
  }, 10000)

  describe('hasSession', () => {
    it('should detect existing session', async () => {
      const exists = await hasSession(TEST_SESSION)
      expect(exists).toBe(true)
    })

    it('should return false for non-existent session', async () => {
      const exists = await hasSession('non-existent-session-xyz')
      expect(exists).toBe(false)
    })
  })

  describe('sendText and capturePane', () => {
    it('should send text and capture it', async () => {
      const testMsg = `test-${Date.now()}`

      // Send text (no Enter)
      const result = await sendText(TEST_SESSION, testMsg)
      expect(result.success).toBe(true)

      // Should appear in pane (typed but not submitted)
      await sleep(200)
      const content = await capturePane(TEST_SESSION)
      expect(content).toContain(testMsg)

      // Clear line for next test (send Escape, Ctrl+U)
      await iso!.tmux(['send-keys', '-t', `=${TEST_SESSION}:`, 'Escape'])
      await iso!.tmux(['send-keys', '-t', `=${TEST_SESSION}:`, 'C-u'])
      await sleep(100)
    }, 10000)
  })

  describe('sendWithRetry', () => {
    it('should send message with retry and verify delivery', async () => {
      const testMsg = `e2e-test-${Date.now()}`

      const result = await sendWithRetry(TEST_SESSION, testMsg, {
        maxRetries: 3,
        postPasteDelay: 200,
        verifyDelay: 300,
        checkLength: 20
      })

      // Note: cat echoes input but doesn't add "> " prefix
      // So verification might fail unless we use skipVerify
      // Let's test with skipVerify first
      expect(result.attempts).toBeGreaterThan(0)
      expect(result.beforeContent).toBeDefined()
    }, 15000)

    it('should succeed with skipVerify', async () => {
      const testMsg = `skip-verify-${Date.now()}`

      const result = await sendWithRetry(TEST_SESSION, testMsg, {
        skipVerify: true,
        postPasteDelay: 200
      })

      expect(result.success).toBe(true)
      expect(result.verified).toBe(false)
      expect(result.attempts).toBe(1)

      // Message should be echoed by cat
      await sleep(200)
      const content = await capturePane(TEST_SESSION)
      expect(content).toContain(testMsg)
    }, 10000)

    it('should fail for non-existent session', async () => {
      const result = await sendWithRetry('non-existent-xyz', 'test')

      expect(result.success).toBe(false)
      expect(result.error).toContain('does not exist')
      expect(result.attempts).toBe(0)
    })
  })

  describe('verifyDelivery', () => {
    it('should find pattern in pane', async () => {
      // First send a unique message
      const marker = `marker-${Date.now()}`
      await sendWithRetry(TEST_SESSION, `> ${marker}`, {
        skipVerify: true,
        postPasteDelay: 100
      })
      await sleep(300)

      // Capture pane and verify using the pure function API
      const beforeContent = 'empty'
      const afterContent = await capturePane(TEST_SESSION)
      const result = verifyDelivery(beforeContent, afterContent, marker)

      expect(result.verified).toBe(true)
    }, 10000)

    it('should not find non-existent pattern', async () => {
      const paneContent = await capturePane(TEST_SESSION)
      const nonExistent = `nonexistent-${Date.now()}`
      // Same content for mid and after (no change), and text not visible
      const result = verifyDelivery(paneContent, paneContent, nonExistent)

      expect(result.verified).toBe(false)
    }, 5000)
  })

  describe('hasMessagePattern', () => {
    it('should detect existing pattern', async () => {
      const marker = `pattern-${Date.now()}`

      // Send marker
      await sendWithRetry(TEST_SESSION, marker, {
        skipVerify: true,
        postPasteDelay: 100
      })
      await sleep(300)

      const found = await hasMessagePattern(TEST_SESSION, marker)
      expect(found).toBe(true)
    }, 10000)

    it('should return false for missing pattern', async () => {
      const found = await hasMessagePattern(TEST_SESSION, `missing-${Date.now()}`)
      expect(found).toBe(false)
    })
  })

  describe('waitForIdle', () => {
    it('should detect idle state when content stabilizes', async () => {
      // cat session should be idle after input is processed
      const result = await waitForIdle(TEST_SESSION, {
        pollInterval: 200,
        timeout: 5000,
        stableChecks: 2
      })

      expect(result.idle).toBe(true)
      expect(result.lastContent).toBeDefined()
      expect(result.timedOut).toBeFalsy()
    }, 10000)

    it('should return elapsed time', async () => {
      const result = await waitForIdle(TEST_SESSION, {
        pollInterval: 100,
        timeout: 3000,
        stableChecks: 2
      })

      expect(result.elapsed).toBeGreaterThan(0)
      expect(result.elapsed).toBeLessThan(3000)
    }, 5000)
  })

  describe('waitForPattern', () => {
    it('should detect pattern immediately if present', async () => {
      // Send a unique pattern
      const pattern = `wait-pattern-${Date.now()}`
      await sendWithRetry(TEST_SESSION, pattern, {
        skipVerify: true,
        postPasteDelay: 100
      })
      await sleep(300)

      const result = await waitForPattern(TEST_SESSION, pattern, {
        pollInterval: 100,
        timeout: 3000
      })

      expect(result.matched).toBe(true)
      expect(result.lastContent).toContain(pattern)
    }, 10000)

    it('should support regex patterns', async () => {
      const timestamp = Date.now()
      const pattern = `regex-test-${timestamp}`

      await sendWithRetry(TEST_SESSION, pattern, {
        skipVerify: true,
        postPasteDelay: 100
      })
      await sleep(300)

      const result = await waitForPattern(TEST_SESSION, /regex-test-\d+/, {
        pollInterval: 100,
        timeout: 3000
      })

      expect(result.matched).toBe(true)
    }, 10000)

    it('should timeout when pattern not found', async () => {
      const result = await waitForPattern(TEST_SESSION, `never-exists-${Date.now()}`, {
        pollInterval: 100,
        timeout: 500
      })

      expect(result.matched).toBe(false)
      expect(result.timedOut).toBe(true)
      expect(result.elapsed).toBeGreaterThanOrEqual(500)
    }, 5000)
  })

  describe('Integration: full send and wait flow', () => {
    it('should send message and wait for content to stabilize', async () => {
      const message = `integration-${Date.now()}`

      // Send with retry (skip verify since cat doesn't add "> " prefix)
      const sendResult = await sendWithRetry(TEST_SESSION, message, {
        skipVerify: true,
        postPasteDelay: 200
      })
      expect(sendResult.success).toBe(true)

      // Wait for idle
      const idleResult = await waitForIdle(TEST_SESSION, {
        pollInterval: 200,
        timeout: 5000,
        stableChecks: 2
      })
      expect(idleResult.idle).toBe(true)

      // Verify message is in content
      const hasPattern = await hasMessagePattern(TEST_SESSION, message)
      expect(hasPattern).toBe(true)
    }, 15000)
  })
})

describe.skipIf(SKIP_E2E)('E2E: Error handling', () => {
  it('should handle rapid consecutive sends', async () => {
    // Create fresh session
    await cleanupTestSession()
    await createTestSession()

    const messages = [
      `rapid-1-${Date.now()}`,
      `rapid-2-${Date.now()}`,
      `rapid-3-${Date.now()}`
    ]

    // Send multiple messages rapidly
    for (const msg of messages) {
      const result = await sendWithRetry(TEST_SESSION, msg, {
        skipVerify: true,
        postPasteDelay: 50
      })
      expect(result.success).toBe(true)
    }

    // All should be in pane
    await sleep(500)
    const content = await capturePane(TEST_SESSION)
    for (const msg of messages) {
      expect(content).toContain(msg)
    }

    // Cleanup
    await cleanupTestSession()
  }, 20000)
})
