/**
 * captureScreen options (ansi / joinWrapped / visibleOnly / trim) + ended-session helpers
 * (describeSession / tailFromLogFile / formatEndedHeader) — 0.2.0-beta.2.
 */
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { TmuxBackend } from '@ist/terminal-backend'
import { SCREEN_TMUX_OPTIONS, __setScreenBackend, __resetBackend } from './backend.js'
import { captureScreen, describeSession, tailFromLogFile, formatEndedHeader } from './index.js'

function legacyArgv(command: string): string[] {
  const out = execFileSync('bash', ['-c', `printf '%s\\0' ${command}`], { encoding: 'utf-8' })
  const parts = out.split('\0')
  parts.pop()
  return parts
}

function inject(stdout: string, calls: string[][]) {
  __setScreenBackend(
    new TmuxBackend({
      ...SCREEN_TMUX_OPTIONS,
      exec: {
        runArgv: async (file: string, args: string[]) => {
          calls.push([file, ...args])
          return { stdout, stderr: '' }
        },
      },
    }),
  )
}

describe('captureScreen options', () => {
  beforeEach(() => __resetBackend())

  it('ansi → `-e` and returns the raw (escape-preserving) capture', async () => {
    const calls: string[][] = []
    inject('\x1b[32mgreen\x1b[0m\n\n', calls)
    const out = await captureScreen('demo', { ansi: true })
    expect(calls).toEqual([legacyArgv('tmux capture-pane -t ist--demo -p -e -S -50')])
    expect(out).toBe('\x1b[32mgreen\x1b[0m')
  })

  it('joinWrapped → `-J`', async () => {
    const calls: string[][] = []
    inject('x', calls)
    await captureScreen('demo', { joinWrapped: true, lines: 10 })
    expect(calls).toEqual([legacyArgv('tmux capture-pane -t ist--demo -p -J -S -10')])
  })

  it('visibleOnly → no `-S` (lines ignored)', async () => {
    const calls: string[][] = []
    inject('x', calls)
    await captureScreen('demo', { visibleOnly: true, lines: 99 })
    expect(calls).toEqual([legacyArgv('tmux capture-pane -t ist--demo -p')])
  })

  it('trim:false keeps trailing blank rows; all-whitespace is still null', async () => {
    const calls: string[][] = []
    inject('top\n\n\n', calls)
    expect(await captureScreen('demo', { trim: false })).toBe('top\n\n\n')
    inject('  \n\n', calls)
    expect(await captureScreen('demo', { trim: false })).toBeNull()
  })
})

describe('session logs: describeSession / tailFromLogFile / formatEndedHeader', () => {
  let logsDir: string

  beforeEach(() => {
    logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loggable-tail-test-'))
  })
  afterEach(() => {
    fs.rmSync(logsDir, { recursive: true, force: true })
  })

  function writeRun(name: string, file: string, content: string, mtime?: Date) {
    const dir = path.join(logsDir, name)
    fs.mkdirSync(dir, { recursive: true })
    const p = path.join(dir, file)
    fs.writeFileSync(p, content)
    if (mtime) fs.utimesSync(p, mtime, mtime)
  }

  const live = async () => true
  const dead = async () => false

  it('unknown: no live session and no logs', async () => {
    const d = await describeSession('nope', { logsDir, isRunning: dead })
    expect(d).toEqual({ state: 'unknown', runs: 0 })
  })

  it('unknown: log dir exists but has no run logs', async () => {
    fs.mkdirSync(path.join(logsDir, 'empty'))
    expect((await describeSession('empty', { logsDir, isRunning: dead })).state).toBe('unknown')
  })

  it('ended: picks the latest run; startedAt from metadata.json, lastOutputAt = mtime', async () => {
    const last = new Date(2026, 9, 6, 21, 4, 27)
    writeRun('s', '2026-10-05_10-00-00.txt', 'old')
    writeRun('s', '2026-10-06_21-03-29.txt', 'trust prompt\n\n', last)
    fs.writeFileSync(
      path.join(logsDir, 's', 'metadata.json'),
      JSON.stringify({ log_files: [{ file: '2026-10-06_21-03-29.txt', started_at: '2026-10-06T12:03:29.653Z' }] }),
    )
    const d = await describeSession('s', { logsDir, isRunning: dead })
    expect(d.state).toBe('ended')
    expect(d.runs).toBe(2)
    expect(d.logFile).toBe(path.join(logsDir, 's', '2026-10-06_21-03-29.txt'))
    expect(d.startedAt?.toISOString()).toBe('2026-10-06T12:03:29.653Z')
    expect(d.lastOutputAt?.getTime()).toBe(last.getTime())
  })

  it('startedAt falls back to the log file name (local time) without metadata', async () => {
    writeRun('s', '2026-10-06_21-03-29.txt', 'x')
    const d = await describeSession('s', { logsDir, isRunning: dead })
    expect(d.startedAt?.getTime()).toBe(new Date(2026, 9, 6, 21, 3, 29).getTime())
  })

  it('running wins over logs; ist-- prefix accepted; liveness error → not running', async () => {
    writeRun('s', '2026-10-06_21-03-29.txt', 'x')
    expect((await describeSession('ist--s', { logsDir, isRunning: live })).state).toBe('running')
    const boom = async () => {
      throw new Error('tmux down')
    }
    expect((await describeSession('s', { logsDir, isRunning: boom })).state).toBe('ended')
  })

  it('tailFromLogFile: last N lines of the chosen run, trailing blank lines trimmed by default', async () => {
    writeRun('s', '2026-10-05_10-00-00.txt', 'p1\np2\np3\n')
    writeRun('s', '2026-10-06_21-03-29.txt', 'a\nb\nc\nd\n\n\n')
    expect(tailFromLogFile('s', 1, 2, { logsDir })).toBe('c\nd')
    expect(tailFromLogFile('s', 2, 5, { logsDir })).toBe('p1\np2\np3')
    expect(tailFromLogFile('s', 1, 2, { logsDir, trim: false })).toBe('\n')
  })

  it('tailFromLogFile errors keep the legacy cli messages', () => {
    expect(() => tailFromLogFile('nope', 1, 5, { logsDir })).toThrow("Session 'nope' not found")
    fs.mkdirSync(path.join(logsDir, 'empty'))
    expect(() => tailFromLogFile('empty', 1, 5, { logsDir })).toThrow("No log files found for session 'empty'")
    writeRun('s', '2026-10-06_21-03-29.txt', 'x')
    expect(() => tailFromLogFile('s', 3, 5, { logsDir })).toThrow('Run 3 not found. Session has 1 run(s).')
  })

  it('formatEndedHeader: HH:MM today, MM-DD HH:MM otherwise, run pluralization', () => {
    const now = new Date(2026, 9, 30, 18, 0, 0)
    expect(
      formatEndedHeader(
        's',
        { state: 'ended', runs: 1, startedAt: new Date(2026, 9, 30, 9, 5), lastOutputAt: new Date(2026, 9, 30, 9, 7) },
        now,
      ),
    ).toBe("Session 's' ended (started 09:05, last output 09:07, 1 run).")
    expect(
      formatEndedHeader(
        'ist--s',
        { state: 'ended', runs: 4, startedAt: new Date(2026, 9, 6, 21, 3), lastOutputAt: undefined },
        now,
      ),
    ).toBe("Session 's' ended (started 10-06 21:03, last output ?, 4 runs).")
  })
})
