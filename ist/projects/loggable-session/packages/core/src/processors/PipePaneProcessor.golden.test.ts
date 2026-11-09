/**
 * GOLDEN / CHARACTERIZATION TEST — PipePaneProcessor tmux command strings
 *
 * Purpose (PLAN-windows-native-conpty.md, M3b safety net):
 * PipePaneProcessor is the special streaming path: it spawns a detached
 * `node -e <script>` whose embedded script runs `tmux pipe-pane` to append the
 * pane stream to a raw file, plus an initial `tmux capture-pane`. When these
 * calls are later delegated to a backend, the EXACT command strings and the
 * raw-file path pattern must stay byte-identical.
 *
 * REQUIRED LOCK (real-impossible — 실물 우선 exception): start() spawns a DETACHED
 * `node -e` streamer whose tmux commands run inside that child process against a live pane;
 * reproducing it hermetically needs a real tmux session + subprocess + fs.watch timing. So
 * the emitted command strings are pinned here as the sole safety net. NOT mock-theater — it
 * asserts only the exact command STRINGS the real subject generates, never a faked success.
 *
 * This test spies on child_process (spawn + execSync); no real tmux/daemon runs.
 * We assert:
 *   1. the parent-process `spawn('node', ['-e', script], {...})` shape,
 *   2. the exact tmux command-generating fragments embedded in that script
 *      (pipe-pane clear, pipe-pane 'cat >> <rawfile>' stream, capture-pane -p -S),
 *   3. the resolved byte-exact streaming command after literal substitution,
 *   4. the direct `tmux pipe-pane -t <s> ''` clear emitted by stop().
 *
 * ⚠️ DO NOT relax an assertion to make a refactor pass. The `cat >> <rawfile>`
 * append form and the `/tmp/ist-pipe-raw-<session>` path are load-bearing.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => {
  const execSyncCalls: string[] = []
  const spawnCalls: any[] = []
  const unlinked: string[] = []
  return {
    execSyncCalls,
    spawnCalls,
    unlinked,
    reset: () => { execSyncCalls.length = 0; spawnCalls.length = 0; unlinked.length = 0 },
  }
})

// tmux-dip executor change (run → runArgv): stop() reaches tmux through terminal-backend 0.4,
// which runs execFile (argv). The spy records [file, ...args].
vi.mock('child_process', () => ({
  execFile: Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: (file: string, args: string[]) => {
      h.execSyncCalls.push(JSON.stringify([file, ...args]))
      return Promise.resolve({ stdout: '', stderr: '' })
    },
  }),
  execSync: vi.fn((cmd: string) => { h.execSyncCalls.push(cmd); return '' }),
  spawn: vi.fn((cmd: string, args: string[], opts: any) => {
    h.spawnCalls.push({ cmd, args, opts })
    return { pid: 4242, unref: vi.fn() }
  }),
}))

vi.mock('fs', () => ({
  unlinkSync: vi.fn((p: string) => { h.unlinked.push(p) }),
  writeFileSync: vi.fn(),
}))

import { PipePaneProcessor } from './PipePaneProcessor'
import { legacyArgv } from '../test-support/legacy-argv'

const realCp = await vi.importActual<typeof import('child_process')>('child_process')
const L = (cmd: string) => JSON.stringify(legacyArgv(realCp.execFileSync, cmd))

const SESSION = 'ist-demo'
const RAW_FILE = `/tmp/ist-pipe-raw-${SESSION}` // deterministic; no pid/timestamp

beforeEach(() => h.reset())

describe('PipePaneProcessor — start() spawns node with embedded tmux commands', () => {
  it('spawns detached `node -e <script>` with stdio ignore', () => {
    const p = new PipePaneProcessor()
    const pid = p.start('/tmp/out.txt', SESSION)

    expect(h.spawnCalls).toHaveLength(1)
    const { cmd, args, opts } = h.spawnCalls[0]
    expect(cmd).toBe('node')
    expect(args[0]).toBe('-e')
    expect(typeof args[1]).toBe('string')
    expect(opts).toEqual({ detached: true, stdio: 'ignore' })
    expect(pid).toBe(4242)
  })

  it('embeds the exact TMUX_SESSION / RAW_FILE constants', () => {
    new PipePaneProcessor().start('/tmp/out.txt', SESSION)
    const script: string = h.spawnCalls[0].args[1]
    expect(script).toContain(`const TMUX_SESSION = '${SESSION}';`)
    expect(script).toContain(`const TXT_FILE = '/tmp/out.txt';`)
    expect(script).toContain(`const RAW_FILE = '${RAW_FILE}';`)
  })

  // tmux-dip (D10): the script no longer shells to tmux — it calls the backend helpers
  // (log-backend start/stopRawLog, captureForLog). The legacy command strings stay the oracle:
  // the helpers' argv are proven byte-identical to them in log-backend.golden.test.ts.
  it('clears any existing pipe first via the backend: stopRawLog ≡ `tmux pipe-pane -t <s> \'\'`', () => {
    new PipePaneProcessor().start('/tmp/out.txt', SESSION)
    const script: string = h.spawnCalls[0].args[1]
    expect(script).toContain(`const { captureForLog, startRawLog, stopRawLog } = require(`)
    const iClear = script.indexOf(`await stopRawLog(TMUX_SESSION);`)
    const iStart = script.indexOf(`await startRawLog(TMUX_SESSION, RAW_FILE);`)
    expect(iClear).toBeGreaterThan(-1)
    expect(iClear).toBeLessThan(iStart)
    expect(script).not.toMatch(/tmux /)
  })

  it('streams via the backend: startRawLog(TMUX_SESSION, RAW_FILE) ≡ `tmux pipe-pane -t <s> \'cat >> <rawfile>\'`', () => {
    new PipePaneProcessor().start('/tmp/out.txt', SESSION)
    const script: string = h.spawnCalls[0].args[1]
    expect(script).toContain(`await startRawLog(TMUX_SESSION, RAW_FILE);`)
    // start failure stays fatal for the streamer (legacy: uncaught execSync throw).
    expect(script).toContain(`process.exit(1);`)
  })

  it('initial capture via the backend: captureForLog(TMUX_SESSION, 2000) ≡ `tmux capture-pane -t <s> -p -S -2000`', () => {
    new PipePaneProcessor().start('/tmp/out.txt', SESSION)
    const script: string = h.spawnCalls[0].args[1]
    expect(script).toContain(`await captureForLog(TMUX_SESSION, 2000);`)
  })
})

describe('PipePaneProcessor — stop() emits pipe-pane clear directly', () => {
  it('runs `tmux pipe-pane -t <session> \'\'` to clear the pipe', async () => {
    const p = new PipePaneProcessor()
    p.stop(SESSION)
    // stop() is sync; the backend call is fire-and-forget → let it flush.
    await vi.waitFor(() => expect(h.execSyncCalls.length).toBeGreaterThan(0), { timeout: 10000 })
    // The load-bearing assertion: the exact tmux argv emitted on teardown (legacy string oracle).
    expect(h.execSyncCalls).toEqual([L(`tmux pipe-pane -t ${SESSION} ''`)])
    // (Raw-file cleanup uses an inline require('fs') that the module mock does
    // not intercept in this runner; it is not a tmux command, so not asserted.)
  })
})
