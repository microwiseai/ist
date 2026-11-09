/**
 * GOLDEN / CHARACTERIZATION TEST — OptimizedCaptureProcessor tmux command strings
 *
 * Purpose (PLAN-windows-native-conpty.md, M3b safety net):
 * The optimized-capture processor spawns a detached `node -e <script>` that
 * polls with `tmux capture-pane -p -S -2000` (main loop) and `-p -S -100`
 * (restart check). Lock those exact command strings before backend delegation.
 *
 * REQUIRED LOCK (real-impossible — 실물 우선 exception): start() spawns a DETACHED `node -e`
 * poller whose capture-pane commands run inside that child process; reproducing it
 * hermetically needs a real tmux session + subprocess + adaptive-poll timing. So the emitted
 * command strings are pinned here as the sole safety net. NOT mock-theater — it asserts only
 * the exact command STRINGS the real subject generates, never a faked success.
 *
 * Spies on child_process.spawn only; no real tmux/daemon runs.
 *
 * ⚠️ DO NOT relax an assertion to make a refactor pass.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => {
  const spawnCalls: any[] = []
  return { spawnCalls, reset: () => { spawnCalls.length = 0 } }
})

vi.mock('child_process', () => ({
  spawn: vi.fn((cmd: string, args: string[], opts: any) => {
    h.spawnCalls.push({ cmd, args, opts })
    return { pid: 5353, unref: vi.fn() }
  }),
  execSync: vi.fn(() => ''),
}))

import { OptimizedCaptureProcessor } from './OptimizedCaptureProcessor'

const SESSION = 'ist-demo'

beforeEach(() => h.reset())

describe('OptimizedCaptureProcessor — start() embeds capture-pane commands', () => {
  it('spawns detached `node -e <script>` with stdio ignore', () => {
    const pid = new OptimizedCaptureProcessor().start('/tmp/out.txt', SESSION)
    expect(h.spawnCalls).toHaveLength(1)
    const { cmd, args, opts } = h.spawnCalls[0]
    expect(cmd).toBe('node')
    expect(args[0]).toBe('-e')
    expect(opts).toEqual({ detached: true, stdio: 'ignore' })
    expect(pid).toBe(5353)
  })

  it('embeds TMUX_SESSION / TXT_FILE constants verbatim', () => {
    new OptimizedCaptureProcessor().start('/tmp/out.txt', SESSION)
    const script: string = h.spawnCalls[0].args[1]
    expect(script).toContain(`const TMUX_SESSION = '${SESSION}';`)
    expect(script).toContain(`const TXT_FILE = '/tmp/out.txt';`)
  })

  // tmux-dip (D10): the script no longer shells to tmux — it calls the backend helper
  // (log-backend.captureForLog). The legacy command strings stay the oracle: the helper's argv is
  // proven byte-identical to them in log-backend.golden.test.ts.
  it('main loop captures via the backend: captureForLog(TMUX_SESSION, 2000) ≡ `tmux capture-pane -t <s> -p -S -2000`', () => {
    new OptimizedCaptureProcessor().start('/tmp/out.txt', SESSION)
    const script: string = h.spawnCalls[0].args[1]
    expect(script).toContain(`const { captureForLog, OPTIMIZED_CAPTURE_MAX_BUFFER } = require(`)
    expect(script).toContain(`await captureForLog(TMUX_SESSION, 2000, OPTIMIZED_CAPTURE_MAX_BUFFER);`)
    expect(script).not.toMatch(/tmux /)
  })

  it('restart check captures via the backend: captureForLog(TMUX_SESSION, 100) ≡ `tmux capture-pane -t <s> -p -S -100`', () => {
    new OptimizedCaptureProcessor().start('/tmp/out.txt', SESSION)
    const script: string = h.spawnCalls[0].args[1]
    expect(script).toContain(`await captureForLog(TMUX_SESSION, 100, OPTIMIZED_CAPTURE_MAX_BUFFER);`)
  })
})
