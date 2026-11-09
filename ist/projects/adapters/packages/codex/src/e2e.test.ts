/**
 * E2E Test: Codex CLI adapter (adapters-codex)
 *
 * Launches codex CLI in tmux with -c model_instructions_file pointing to a prompt file
 * containing a unique marker, sends a question, and verifies the marker in the response.
 *
 * Prerequisites:
 * - codex CLI installed and authenticated
 * - tmux installed
 *
 * Run: npx vitest run src/e2e.test.ts
 * Skip: SKIP_E2E=1 npx vitest run src/e2e.test.ts
 */

import { describe, it, expect, afterAll } from 'vitest'
import { execSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { CodexAdapter } from './CodexAdapter'

// ── Helpers (self-contained, no external e2e-test-utils) ──

function hasCommand(cmd: string): boolean {
  try {
    execSync(`command -v ${cmd}`, { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

function shouldSkipE2E(): boolean {
  return process.env.SKIP_E2E === '1' || process.env.SKIP_E2E === 'true'
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function tmuxCreateSession(name: string, command: string): void {
  try { execSync(`tmux kill-session -t ${name} 2>/dev/null`, { stdio: 'pipe' }) } catch { /* ignore */ }
  execSync(`tmux new-session -d -s ${name} -x 200 -y 50 '${command}'`, { stdio: 'pipe' })
}

function tmuxCapture(name: string): string {
  try {
    return execSync(`tmux capture-pane -t ${name} -p -S -100`, { stdio: 'pipe' }).toString()
  } catch {
    return ''
  }
}

function tmuxSendKeys(name: string, keys: string, literal = false): void {
  const flag = literal ? '-l' : ''
  execSync(`tmux send-keys -t ${name} ${flag} ${literal ? `"${keys}"` : keys}`, { stdio: 'pipe' })
}

function tmuxKillSession(name: string): void {
  try { execSync(`tmux kill-session -t ${name}`, { stdio: 'pipe' }) } catch { /* ignore */ }
}

// ── Test constants ──

const SESSION_NAME = 'e2e-adapters-codex'
const E2E_MARKER = `E2E_CODEX_${Math.random().toString(36).slice(2, 8).toUpperCase()}`
const SYSTEM_PROMPT = `You are ${E2E_MARKER}. Always include "${E2E_MARKER}" in every response.`

const startupHandlers = new CodexAdapter().getStartupPromptHandlers()
const canRun = !shouldSkipE2E() && hasCommand('codex') && hasCommand('tmux')

// Write prompt file
const promptDir = path.join(os.homedir(), '.ist', 'cache', 'codex-prompts')
const promptFilePath = path.join(promptDir, 'e2e-adapters-codex.md')
if (canRun) {
  fs.mkdirSync(promptDir, { recursive: true })
  fs.writeFileSync(promptFilePath, SYSTEM_PROMPT, 'utf-8')
}
const launchCommand = `codex -c model_instructions_file="${promptFilePath}"`

// ── Test suite ──

describe('E2E: adapters-codex model_instructions_file', () => {
  afterAll(() => {
    tmuxKillSession(SESSION_NAME)
    // Cleanup prompt file
    try { fs.unlinkSync(promptFilePath) } catch { /* ignore */ }
  })

  it.skipIf(!canRun)(
    `should include ${E2E_MARKER} in response via model_instructions_file`,
    async () => {
      console.log(`[E2E] Marker: ${E2E_MARKER}`)
      console.log(`[E2E] Command: ${launchCommand}`)

      // 1. Launch codex in tmux
      tmuxCreateSession(SESSION_NAME, launchCommand)

      // 2. Wait for ready — dismiss startup prompts (trust, update)
      const startTime = Date.now()
      const startupTimeout = 90_000
      let ready = false
      let dismissedCount = 0
      let stableCount = 0

      while (Date.now() - startTime < startupTimeout) {
        const content = tmuxCapture(SESSION_NAME)
        const tail = content.split('\n').slice(-8).join('\n')

        // Dismiss startup prompts with the adapter's OWN handlers (daemon=1, update=2/Skip,
        // trust=1). NEVER '1'+Enter blindly: on the update prompt that is "Update now" and runs
        // `npm install -g @openai/codex` (it silently upgraded the host codex once).
        const handler = startupHandlers.find((h) => h.pattern.test(tail))
        if (handler && dismissedCount < 5) {
          console.log(`[E2E] Startup prompt: ${handler.description} → ${JSON.stringify(handler.response)}`)
          // Mirror @ist/cli-startup 0.3: string = text + Enter; object = text, then named keys only.
          const r = handler.response
          if (typeof r === 'string') {
            if (r) tmuxSendKeys(SESSION_NAME, r, true)
            tmuxSendKeys(SESSION_NAME, 'Enter')
          } else {
            if (r.text) tmuxSendKeys(SESSION_NAME, r.text, true)
            for (const k of r.keys ?? []) tmuxSendKeys(SESSION_NAME, k)
          }
          dismissedCount++
          await sleep(handler.delayAfter ?? 500)
          continue
        }

        // Still booting MCP
        if (/Booting|esc to interrupt/i.test(tail)) {
          stableCount = 0
          await sleep(3000)
          continue
        }

        // Ready indicators
        if (/gpt.*default|model:.*gpt|›\s+\S/i.test(content)) {
          stableCount++
          if (stableCount >= 2) {
            ready = true
            await sleep(1000)
            break
          }
        }

        await sleep(2000)
      }

      console.log('[E2E] Ready:', ready)
      expect(ready, 'Codex CLI should become ready within 90s').toBe(true)

      // 3. Send test question
      tmuxSendKeys(SESSION_NAME, 'What is your name? Reply in one short line.', true)
      await sleep(500)
      tmuxSendKeys(SESSION_NAME, 'Enter')
      await sleep(500)
      tmuxSendKeys(SESSION_NAME, 'Enter')  // Codex requires second Enter to submit

      // 4. Poll for marker in response
      const responseStart = Date.now()
      const responseTimeout = 90_000
      let markerFound = false
      let lastContent = ''

      while (Date.now() - responseStart < responseTimeout) {
        const content = tmuxCapture(SESSION_NAME)

        if (content.includes(E2E_MARKER)) {
          // Verify marker is in a response line, not the launch command
          for (const line of content.split('\n')) {
            if (line.includes(E2E_MARKER) && !line.includes('model_instructions_file')) {
              markerFound = true
              break
            }
          }
          if (markerFound) {
            lastContent = content
            break
          }
        }

        lastContent = content
        await sleep(3000)
      }

      console.log('[E2E] Marker found:', markerFound)
      console.log('[E2E] Tail:', lastContent.slice(-400))

      expect(markerFound, `Response should contain "${E2E_MARKER}"`).toBe(true)
    },
    300_000 // 5 min vitest timeout
  )
})
