/**
 * GOLDEN — log processors' tmux argv through @ist/terminal-backend (tmux-dip, D10).
 *
 * The legacy processor command strings (pinned in the pre-migration *Processor.golden tests)
 * are kept VERBATIM here as the oracle. A real TmuxBackend with the processor convention
 * (LOG_PROCESSOR_TMUX_OPTIONS) and a recording runArgv executor must emit exactly the argv a
 * real bash produced from each legacy string. A second block runs the helpers against a REAL
 * tmux session (skipped when tmux is absent).
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { execFileSync, execSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { TmuxBackend } from '@ist/terminal-backend'
import { LOG_PROCESSOR_TMUX_OPTIONS, __setLogBackend, captureForLog, startRawLog, stopRawLog } from './log-backend'
import { legacyArgv } from '../test-support/legacy-argv'
import { isolateTmux, killTestSession, rmOwnTempDir } from '../test-support/test-cleanup'

// Real-tmux tests run on an ISOLATED server only (README "real-tmux 시험 주의").
const iso = isolateTmux()
afterAll(() => iso.teardown())

const L = (cmd: string) => legacyArgv(execFileSync, cmd)
const SESSION = 'ist-demo'
const RAW_FILE = `/tmp/ist-pipe-raw-${SESSION}`

describe('log-backend — argv byte-identical to the legacy processor commands', () => {
  const calls: string[][] = []
  let stdout = 'x\n'
  let fail: Error | null = null
  beforeEach(() => {
    calls.length = 0
    stdout = 'x\n'
    fail = null
    __setLogBackend(
      new TmuxBackend({
        ...LOG_PROCESSOR_TMUX_OPTIONS,
        exec: {
          runArgv: async (file: string, args: string[]) => {
            calls.push([file, ...args])
            if (fail) throw fail
            return { stdout, stderr: '' }
          },
        },
      }),
    )
  })
  afterAll(() => __setLogBackend(undefined))

  it('captureForLog(s, 2000) ≡ OptimizedCapture main loop / PipePane initial capture', async () => {
    await captureForLog(SESSION, 2000)
    expect(calls).toEqual([L(`tmux capture-pane -t ${SESSION} -p -S -2000`)])
  })

  it('captureForLog(s, 100) ≡ OptimizedCapture restart check', async () => {
    await captureForLog(SESSION, 100)
    expect(calls).toEqual([L(`tmux capture-pane -t ${SESSION} -p -S -100`)])
  })

  it('startRawLog ≡ PipePane stream command', async () => {
    await startRawLog(SESSION, RAW_FILE)
    expect(calls).toEqual([L(`tmux pipe-pane -t ${SESSION} 'cat >> ${RAW_FILE}'`)])
  })

  it('stopRawLog ≡ PipePane clear command', async () => {
    await stopRawLog(SESSION)
    expect(calls).toEqual([L(`tmux pipe-pane -t ${SESSION} ''`)])
  })

  // gate 5: legacy exec REJECTED on a failed capture and accepted a successful empty stdout.
  it('captureForLog REJECTS when tmux fails (throwOnError), like the legacy exec', async () => {
    fail = Object.assign(new Error("can't find session: ist-demo"), { code: 1, stderr: "can't find session: ist-demo" })
    await expect(captureForLog(SESSION, 2000)).rejects.toThrow()
  })

  it('captureForLog returns a successful empty stdout as "" (not a failure), like the legacy exec', async () => {
    stdout = ''
    expect(await captureForLog(SESSION, 2000)).toBe('')
  })
})

let hasTmux = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmux = true
} catch {
  hasTmux = false
}

describe.skipIf(!hasTmux)('log-backend — real tmux', () => {
  const name = `lglog-${process.pid}`
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ist-lglog-'))
  const raw = path.join(rawDir, 'raw')
  afterAll(async () => {
    await killTestSession(name) // backend.killSession (README cleanup rule)
    __setLogBackend(undefined)
    rmOwnTempDir(rawDir, 'ist-lglog-')
  })

  it('pipe-pane tee captures output; capture returns the screen; stop closes the pipe', async () => {
    __setLogBackend(undefined)
    execSync(`tmux new-session -d -s "${name}" -x 80 -y 24 bash --norc --noprofile`)
    fs.writeFileSync(raw, '')
    await stopRawLog(name)
    await startRawLog(name, raw)
    execSync(`tmux send-keys -t "=${name}:" 'echo LGLOG_MARK' Enter`)
    await new Promise((r) => setTimeout(r, 800))
    expect(fs.readFileSync(raw, 'utf-8')).toContain('LGLOG_MARK')
    const screen = await captureForLog(name, 2000)
    expect(screen).toContain('LGLOG_MARK')
    await stopRawLog(name)
    // gate 5: session missing / oversize (> call-site maxBuffer) REJECT, as the legacy exec did
    await expect(captureForLog(`${name}-missing`, 10)).rejects.toThrow()
    await expect(captureForLog(name, 2000, 16)).rejects.toThrow()
  }, 30000)
})
