/**
 * screen command + ended-session view (tail / tail -r / screen / turn / turns) — v0.2.0.
 *
 * @ist/loggable-tail and @ist/loggable-turn are mocked: these tests lock the CLI wiring
 * (options → captureScreen opts, exit codes, header/stdout split), not tmux.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const tail = vi.hoisted(() => ({
  tailSessionViaBackend: vi.fn(),
  listSessionsViaBackend: vi.fn(async () => [] as string[]),
  captureScreen: vi.fn(),
  describeSession: vi.fn(),
  tailFromLogFile: vi.fn(),
  formatEndedHeader: vi.fn((name: string) => `Session '${name}' ended (started 21:03, last output 21:04, 2 runs).`),
  trimTrailing: (t: string) => t.replace(/\s+$/, ''),
}))
vi.mock('@ist/loggable-tail', () => tail)

const turn = vi.hoisted(() => ({
  getTurn: vi.fn(async () => null),
  getTurns: vi.fn(async () => []),
  getTurnCount: vi.fn(() => 0),
  sessionExists: vi.fn(() => true),
}))
vi.mock('@ist/loggable-turn', () => turn)

const ENDED = { state: 'ended', runs: 2 }
const RUNNING = { state: 'running', runs: 1 }
const UNKNOWN = { state: 'unknown', runs: 0 }

describe('screen / ended-session CLI', () => {
  let out: string
  let errs: string[]
  let exits: number[]
  const orig = { exit: process.exit, log: console.log, error: console.error, write: process.stdout.write }

  beforeEach(() => {
    out = ''
    errs = []
    exits = []
    console.log = vi.fn((...a: unknown[]) => {
      out += a.map(String).join(' ') + '\n'
    })
    console.error = vi.fn((...a: unknown[]) => {
      errs.push(a.map(String).join(' '))
    })
    process.stdout.write = vi.fn((chunk: unknown) => {
      out += String(chunk)
      return true
    }) as never
    // main() catches the throw and re-exits with 1 — the FIRST exit code is the real one.
    process.exit = vi.fn((code?: number) => {
      exits.push(code ?? 0)
      throw new Error(`process.exit(${code})`)
    }) as never
    for (const f of Object.values(tail)) if (vi.isMockFunction(f)) f.mockClear()
    turn.getTurnCount.mockReturnValue(0)
    turn.getTurn.mockResolvedValue(null)
  })

  afterEach(() => {
    process.exit = orig.exit
    console.log = orig.log
    console.error = orig.error
    process.stdout.write = orig.write
  })

  async function run(...args: string[]) {
    const { cli } = await import('./index')
    try {
      await cli.run(args)
    } catch {
      // process.exit throws
    }
  }

  describe('screen', () => {
    it('defaults = smon prompt parity: lines 50, trimmed, newline-terminated', async () => {
      tail.captureScreen.mockResolvedValue('box\n ❯ 1. Yes')
      await run('screen', 'w1')
      expect(tail.captureScreen).toHaveBeenCalledWith('w1', {
        lines: 50, visibleOnly: false, ansi: false, joinWrapped: false, trim: true,
      })
      expect(out).toBe('box\n ❯ 1. Yes\n')
      expect(exits).toEqual([])
    })

    it('maps -S/--visible/--ansi/--join/--no-trim to captureScreen options', async () => {
      tail.captureScreen.mockResolvedValue('raw\n\n')
      await run('screen', 'w1', '-S', '200', '--visible', '--ansi', '--join', '--no-trim')
      expect(tail.captureScreen).toHaveBeenCalledWith('w1', {
        lines: 200, visibleOnly: true, ansi: true, joinWrapped: true, trim: false,
      })
      expect(out).toBe('raw\n\n')
    })

    it('accepts -n and --lines like smon prompt', async () => {
      tail.captureScreen.mockResolvedValue('x')
      await run('screen', 'w1', '-n', '7')
      await run('screen', 'w1', '--lines', '9')
      expect(tail.captureScreen.mock.calls.map((c) => c[1].lines)).toEqual([7, 9])
    })

    it('ended session → header on stderr, last log lines on stdout, rc=3', async () => {
      tail.captureScreen.mockResolvedValue(null)
      tail.describeSession.mockResolvedValue(ENDED)
      tail.tailFromLogFile.mockReturnValue('Do you want to proceed?\n ❯ No, exit')
      await run('screen', 'gone', '-n', '20')
      expect(errs[0]).toBe("Session 'gone' ended (started 21:03, last output 21:04, 2 runs). Last screen (log):")
      expect(tail.tailFromLogFile).toHaveBeenCalledWith('gone', 1, 20, { trim: true })
      expect(out).toBe('Do you want to proceed?\n ❯ No, exit\n')
      expect(exits[0]).toBe(3)
    })

    it('unknown session → legacy not-found message, rc=1', async () => {
      tail.captureScreen.mockResolvedValue(null)
      tail.describeSession.mockResolvedValue(UNKNOWN)
      await run('screen', 'never')
      expect(errs[0]).toBe("Session 'never' not found (tmux session: ist--never)")
      expect(exits[0]).toBe(1)
    })

    it('running but empty capture → rc=1 with an explicit message', async () => {
      tail.captureScreen.mockResolvedValue(null)
      tail.describeSession.mockResolvedValue(RUNNING)
      await run('screen', 'blank')
      expect(errs[0]).toContain('No screen for session: blank')
      expect(exits[0]).toBe(1)
    })

    it('missing name / unknown option → rc=1', async () => {
      await run('screen')
      expect(exits[0]).toBe(1)
      exits = []
      await run('screen', 'w1', '--bogus')
      expect(errs.join('\n')).toContain('Unknown option: --bogus')
      expect(exits[0]).toBe(1)
    })

    it('--help lists the options', async () => {
      await run('screen', '--help')
      for (const o of ['--lines', '-S', '--visible', '--ansi', '--join', '--no-trim', 'smon prompt']) {
        expect(out).toContain(o)
      }
    })
  })

  describe('tail', () => {
    it('trims trailing blank rows by default; --no-trim keeps the raw capture', async () => {
      tail.tailSessionViaBackend.mockResolvedValue('top\nprompt\n\n\n\n')
      await run('tail', 'w1', '-n', '5')
      expect(tail.tailSessionViaBackend).toHaveBeenCalledWith('w1', { lines: 5 })
      expect(out).toBe('top\nprompt\n')
      out = ''
      await run('tail', 'w1', '--no-trim')
      expect(out).toBe('top\nprompt\n\n\n\n')
    })

    it('ended session (tmux gone, logs exist) → header + last log lines, rc=3', async () => {
      tail.tailSessionViaBackend.mockRejectedValue(new Error("Session 'gone' not found (tmux session: ist--gone)"))
      tail.describeSession.mockResolvedValue(ENDED)
      tail.tailFromLogFile.mockReturnValue('last line')
      await run('tail', 'gone', '-n', '10')
      expect(errs[0]).toContain("Session 'gone' ended")
      expect(errs[0]).toContain('Last screen (log):')
      expect(tail.tailFromLogFile).toHaveBeenCalledWith('gone', 1, 10, { trim: true })
      expect(out).toBe('last line\n')
      expect(exits[0]).toBe(3)
    })

    it('never-existed session → legacy not-found, rc=1', async () => {
      tail.tailSessionViaBackend.mockRejectedValue(new Error('x'))
      tail.describeSession.mockResolvedValue(UNKNOWN)
      await run('tail', 'never')
      expect(errs[0]).toBe("Session 'never' not found (tmux session: ist--never)")
      expect(exits[0]).toBe(1)
    })

    it('tail -r 2 on an ended session → header + that run, rc=3', async () => {
      tail.describeSession.mockResolvedValue(ENDED)
      tail.tailFromLogFile.mockReturnValue('older run')
      await run('tail', 'gone', '-r', '2')
      expect(tail.tailFromLogFile).toHaveBeenCalledWith('gone', 2, 50, { trim: true })
      expect(out).toBe('older run\n')
      expect(exits[0]).toBe(3)
    })

    it('tail -r 2 on a running session → previous run log, rc=0 (unchanged)', async () => {
      tail.describeSession.mockResolvedValue(RUNNING)
      tail.tailFromLogFile.mockReturnValue('older run')
      await run('tail', 'w1', '-r', '2', '-n', '3')
      expect(tail.tailFromLogFile).toHaveBeenCalledWith('w1', 2, 3, { trim: true })
      expect(out).toBe('older run\n')
      expect(exits).toEqual([])
    })

    it('tail -r N with a missing run → error rc=1', async () => {
      tail.describeSession.mockResolvedValue(RUNNING)
      tail.tailFromLogFile.mockImplementation(() => {
        throw new Error('Run 9 not found. Session has 1 run(s).')
      })
      await run('tail', 'w1', '-r', '9')
      expect(errs[0]).toBe('Run 9 not found. Session has 1 run(s).')
      expect(exits[0]).toBe(1)
    })

    it('help explains "scrollback N + visible screen" and --no-trim', async () => {
      await run('tail', '--help')
      expect(out).toContain('scrollback lines + the visible screen')
      expect(out).toContain('--no-trim')
    })
  })

  describe('turn / turns', () => {
    it('turn on an ended session with 0 turns → error + ended header, rc=3', async () => {
      tail.describeSession.mockResolvedValue(ENDED)
      await run('turn', 'gone', '-1')
      expect(errs[0]).toBe('Error: Turn -1 not found (session has 0 turns)')
      expect(errs[1]).toBe("Session 'gone' ended (started 21:03, last output 21:04, 2 runs).")
      expect(exits[0]).toBe(3)
    })

    it('turn on a running session with 0 turns → rc=1 (unchanged)', async () => {
      tail.describeSession.mockResolvedValue(RUNNING)
      await run('turn', 'w1', '-1')
      expect(errs[0]).toBe('Error: Turn -1 not found (session has 0 turns)')
      expect(errs.join('\n')).not.toContain('ended')
      expect(exits[0]).toBe(1)
    })

    it('turns on an ended session with 0 turns → message + ended header, rc=3', async () => {
      tail.describeSession.mockResolvedValue(ENDED)
      await run('turns', 'gone')
      expect(out).toContain('No turns found in session')
      expect(errs[0]).toContain("Session 'gone' ended")
      expect(exits[0]).toBe(3)
    })

    const liveTurn = {
      number: 2, userMessage: 'run touch x', assistantMessage: '', timestamp: 't2', isLive: true,
    }

    it('turn on an ended session WITH turns → ended header, no [LIVE], rc=0', async () => {
      tail.describeSession.mockResolvedValue(ENDED)
      turn.getTurn.mockResolvedValue(liveTurn as never)
      await run('turn', 'gone', '-1')
      expect(errs[0]).toBe("Session 'gone' ended (started 21:03, last output 21:04, 2 runs).")
      expect(out).toContain('=== Turn 2 ===')
      expect(out).not.toContain('[LIVE]')
      expect(out).toContain('(no response — session ended)')
      expect(exits).toEqual([])
    })

    it('turns on an ended session WITH turns → header once, no [LIVE], rc=0', async () => {
      tail.describeSession.mockResolvedValue(ENDED)
      turn.getTurnCount.mockReturnValue(2)
      turn.getTurns.mockResolvedValue([
        { number: 1, userMessage: 'hi', assistantMessage: 'hello', timestamp: 't1' },
        liveTurn,
      ] as never)
      await run('turns', 'gone')
      expect(errs).toEqual(["Session 'gone' ended (started 21:03, last output 21:04, 2 runs)."])
      expect(out).toContain('Session: gone (2 turns total)')
      expect(out).not.toContain('[LIVE]')
      expect(exits).toEqual([])
    })

    it('running session WITH a live turn → [LIVE] kept, no header (unchanged)', async () => {
      tail.describeSession.mockResolvedValue(RUNNING)
      turn.getTurn.mockResolvedValue(liveTurn as never)
      await run('turn', 'w1', '-1')
      expect(errs).toEqual([])
      expect(out).toContain('=== Turn 2 [LIVE] ===')
      expect(out).toContain('(no response yet)')
      expect(exits).toEqual([])
    })

    it('turns on a running session with 0 turns → rc=0 (unchanged)', async () => {
      tail.describeSession.mockResolvedValue(RUNNING)
      await run('turns', 'w1')
      expect(out).toContain('No turns found in session')
      expect(exits).toEqual([])
    })
  })
})
