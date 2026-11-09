/**
 * ERROR-BEHAVIOR LOCK (tmux-dip gate 5) — log processors, REAL tmux, REAL detached streamers.
 *
 * Runs the BUILT processors (dist/, so the `node -e` streamer can require its compiled helpers)
 * against an ISOLATED tmux socket dir (TMUX_TMPDIR, $TMUX unset) and asserts the observable
 * outcome of each failure mode. Implementation-agnostic → the same file passes on the pre-migration
 * build (shell exec) and the migrated build (terminal-backend):
 *   PipePane, session missing / no tmux server  → streamer EXITS (pipe-pane start fails), no .txt
 *   OptimizedCapture, missing / no server       → streamer KEEPS POLLING (tick skipped), no .txt
 *   live session (control)                      → both write the .txt
 *   PipePane.stop() on a missing session        → does not throw
 * Legacy had no timeouts on these calls (plain exec/execSync) → no timeout semantics to preserve.
 *
 * Skips when tmux is absent or dist/ is not built (`npm run build`).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { killTestSession, rmOwnTempDir } from '../test-support/test-cleanup'

const DIST = path.resolve(__dirname, '../../dist/processors')
let hasTmux = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmux = true
} catch {
  hasTmux = false
}
const ready = hasTmux && fs.existsSync(path.join(DIST, 'PipePaneProcessor.js'))

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const kill = (pid: number) => {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    /* gone */
  }
}

describe.skipIf(!ready)('log processors — failure semantics on real tmux (gate 5)', () => {
  const tag = `lgerr${process.pid}`
  const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lgerr-srv-'))
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lgerr-nosrv-'))
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lgerr-out-'))
  const live = `${tag}-live`
  const pids: number[] = []
  const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { PipePaneProcessor } = ready ? require(path.join(DIST, 'PipePaneProcessor.js')) : ({} as any)
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { OptimizedCaptureProcessor } = ready ? require(path.join(DIST, 'OptimizedCaptureProcessor.js')) : ({} as any)

  // Isolation: $TMUX unset (it would override TMUX_TMPDIR and reach the real server) + an EXISTING
  // temp TMUX_TMPDIR → tmux uses <dir>/tmux-UID/default, a private server for this file only.
  const useServer = (dir: string) => {
    delete process.env.TMUX
    process.env.TMUX_TMPDIR = dir
  }

  beforeAll(async () => {
    useServer(serverDir)
    // Created and closed through the backend (README cleanup rule); the isolated server exits by
    // itself after its last session.
    const { pickBackend } = await import('@ist/terminal-backend')
    await pickBackend({ tmux: { prefix: '' } }).createSession(live, { command: 'bash --norc --noprofile' })
  })

  afterAll(async () => {
    pids.forEach(kill)
    useServer(serverDir)
    await killTestSession(live)
    if (saved.TMUX === undefined) delete process.env.TMUX
    else process.env.TMUX = saved.TMUX
    if (saved.TMUX_TMPDIR === undefined) delete process.env.TMUX_TMPDIR
    else process.env.TMUX_TMPDIR = saved.TMUX_TMPDIR
    // Own mkdtemp dirs only (path-checked); plus the two raw files the streamers created.
    rmOwnTempDir(serverDir, 'lgerr-srv-')
    rmOwnTempDir(emptyDir, 'lgerr-nosrv-')
    rmOwnTempDir(outDir, 'lgerr-out-')
    for (const s of [live, `${tag}-missing`]) {
      try {
        fs.unlinkSync(`/tmp/ist-pipe-raw-${s}`)
      } catch {
        /* absent */
      }
    }
  })

  for (const [label, dir, session] of [
    ['session missing', () => serverDir, `${tag}-missing`],
    ['no tmux server', () => emptyDir, `${tag}-missing`],
  ] as const) {
    it(`PipePane, ${label}: streamer exits, no .txt`, async () => {
      useServer(dir())
      const txt = path.join(outDir, `pp-${label.replace(/ /g, '_')}.txt`)
      const pid = new PipePaneProcessor().start(txt, session)
      pids.push(pid)
      await sleep(4000)
      expect(alive(pid)).toBe(false)
      expect(fs.existsSync(txt)).toBe(false)
    }, 20000)

    it(`OptimizedCapture, ${label}: streamer keeps polling, no .txt`, async () => {
      useServer(dir())
      const txt = path.join(outDir, `oc-${label.replace(/ /g, '_')}.txt`)
      const pid = new OptimizedCaptureProcessor().start(txt, session)
      pids.push(pid)
      await sleep(4000)
      expect(alive(pid)).toBe(true)
      expect(fs.existsSync(txt)).toBe(false)
      kill(pid)
    }, 20000)
  }

  it('PipePane.stop() on a missing session does not throw', async () => {
    useServer(serverDir)
    expect(() => new PipePaneProcessor().stop(`${tag}-missing`)).not.toThrow()
    await sleep(500)
  })

  it('control: live session → both streamers write the .txt', async () => {
    useServer(serverDir)
    const ppTxt = path.join(outDir, 'pp-live.txt')
    const ocTxt = path.join(outDir, 'oc-live.txt')
    const pp = new PipePaneProcessor().start(ppTxt, live)
    const oc = new OptimizedCaptureProcessor().start(ocTxt, live)
    pids.push(pp, oc)
    await sleep(4000)
    expect(alive(pp)).toBe(true)
    expect(fs.existsSync(ppTxt)).toBe(true)
    expect(fs.existsSync(ocTxt)).toBe(true)
  }, 20000)
})
