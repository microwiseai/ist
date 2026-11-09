import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'child_process'
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionMonitor } from '../monitor.js'

/**
 * REAL-tmux regression tests for the tmux prefix-matching bug + the pane-target
 * exact-match syntax.
 *
 * Background:
 * - tmux, given `-t <name>`, falls back to *prefix* matching when no session
 *   matches <name> literally. A dead short-named session (ist--smzz-a) can then
 *   mis-match a live longer-named one (ist--smzz-along), making agentRunning()/
 *   tmuxExists() false-positive.
 * - Fix step 1 added the '=' exact-match prefix. But '=' behaves differently for
 *   SESSION targets vs PANE targets:
 *     has-session   (session target): '=name'  works.
 *     capture-pane  (pane target):    '=name'  -> "can't find pane"; needs '=name:'.
 *     display-message (pane target):  '=name'  -> empty pid;         needs '=name:'.
 *   Fix step 2 (this regression) appends ':' to the two pane targets.
 *
 * The previous mock-based test could NOT catch this because it stubbed execSync
 * and never exercised real tmux target resolution. These tests drive real tmux.
 *
 * Isolation: uses only throwaway `ist--smzz-*` sessions (never real ist--smon-*
 * sessions) and kills them in cleanup.
 */

const SHORT = 'smzz-a' // short base name (prefix of the long one)
const LONG = 'smzz-along' // long base name; SHORT is a strict prefix
const SHORT_FULL = `ist--${SHORT}`
const LONG_FULL = `ist--${LONG}`
const PANE_MARKER = 'SMZZ-DUMMY-PANE-CONTENT'

function tmuxAvailable(): boolean {
  try {
    execSync('tmux -V && command -v pstree', { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function killSmzz() {
  for (const s of [SHORT_FULL, LONG_FULL]) {
    try {
      execSync(`tmux kill-session -t "=${s}" 2>/dev/null`, { stdio: 'ignore' })
    } catch {
      /* not present — fine */
    }
  }
}

const HAS_TMUX = tmuxAvailable()

// A monitor instance; sessionNames are irrelevant to the private tmux helpers.
function makeMonitor(): any {
  return new SessionMonitor([SHORT, LONG], {
    notifySession: 'test-notify',
    dryRun: true,
  })
}

describe.skipIf(!HAS_TMUX)('tmux exact-match target (real tmux)', () => {
  let tmp: string
  let agentScript: string

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), 'smzz-'))
    // Executable named `codex` so agentRunning()'s pstree regex
    // (claude|codex|gemini|cursor) matches; it prints a marker so captureScreen
    // sees non-empty pane content, then sleeps to stay alive.
    agentScript = join(tmp, 'codex')
    writeFileSync(agentScript, `#!/bin/bash\necho "${PANE_MARKER}"\nsleep 300\n`)
    chmodSync(agentScript, 0o755)

    killSmzz() // clear any leftovers from a prior aborted run
    // Create both overlapping-prefix sessions, each running the dummy agent.
    execSync(`tmux new-session -d -s ${SHORT_FULL} '${agentScript}'`)
    execSync(`tmux new-session -d -s ${LONG_FULL} '${agentScript}'`)
    // Give the echo time to render and the sleep child to spawn.
    await new Promise((r) => setTimeout(r, 400))
  })

  afterAll(() => {
    killSmzz()
    if (tmp) rmSync(tmp, { recursive: true, force: true })
  })

  describe('(a) existing exact session resolves correctly', () => {
    it('tmuxExists is true for both exact session names', () => {
      const m = makeMonitor()
      expect(m.tmuxExists(SHORT_FULL)).toBe(true)
      expect(m.tmuxExists(LONG_FULL)).toBe(true)
    })

    it('captureScreen returns the pane content (pane target needs the colon)', () => {
      const m = makeMonitor()
      const content = m.captureScreen(SHORT) // captureScreen prepends ist--
      expect(content).not.toBeNull()
      expect(content).toContain(PANE_MARKER)
    })

    it('agentRunning is true for a live session (pid resolves via pane target)', async () => {
      const m = makeMonitor()
      expect(await m.agentRunning(SHORT_FULL)).toBe(true)
      expect(await m.agentRunning(LONG_FULL)).toBe(true)
    })
  })

  describe('(b) dead short prefix does NOT mis-match the live long session', () => {
    beforeAll(async () => {
      // Kill the SHORT session; keep LONG. Now `ist--smzz-a` is dead but is a
      // strict prefix of the still-live `ist--smzz-along`.
      execSync(`tmux kill-session -t "=${SHORT_FULL}" 2>/dev/null`)
      await new Promise((r) => setTimeout(r, 200))
    })

    it('tmuxExists is false for the dead short prefix', () => {
      const m = makeMonitor()
      expect(m.tmuxExists(SHORT_FULL)).toBe(false)
      // sanity: the live long session is still found
      expect(m.tmuxExists(LONG_FULL)).toBe(true)
    })

    it('captureScreen returns null for the dead short prefix', () => {
      const m = makeMonitor()
      expect(m.captureScreen(SHORT)).toBeNull()
      // sanity: long session still yields content
      expect(m.captureScreen(LONG)).toContain(PANE_MARKER)
    })

    it('agentRunning is false for the dead short prefix (no false-positive)', async () => {
      const m = makeMonitor()
      expect(await m.agentRunning(SHORT_FULL)).toBe(false)
      // sanity: long session still reads as running
      expect(await m.agentRunning(LONG_FULL)).toBe(true)
    })
  })
})
