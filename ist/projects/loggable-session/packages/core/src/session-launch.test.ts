/**
 * session-launch (T-b2) — OS-branch createSession input builder.
 * Linux path is fully exercised; win32 path is asserted via forced platform (the FS/PATHEXT
 * command resolution itself is validated by the Windows devkit E2E).
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execSync } from 'child_process'
import {
  linuxCreateInput,
  win32CreateInput,
  buildSessionCreateInput,
  resolveSessionSize,
} from './session-launch'
import { shellQuote } from './shell-escape'
import { isolateTmux, killTestSession } from './test-support/test-cleanup'

// Real-tmux tests run on an ISOLATED server only (README "real-tmux 시험 주의").
const iso = isolateTmux()
afterAll(() => iso.teardown())

let hasTmux = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmux = true
} catch {
  hasTmux = false
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const ARGV = ['claude', '--session-id', 'sid-1', '--system-prompt', 'hi $USER']

describe('session-launch — Linux', () => {
  it('produces a single escaped command string (quoteCommand:false pairing)', () => {
    const input = linuxCreateInput(ARGV)
    expect(input.args).toBeUndefined()
    // whole pane command wrapped once for the outer sh -c; values stay literal
    expect(input.command).toBe(
      `''\\''claude'\\'' '\\''--session-id'\\'' '\\''sid-1'\\'' '\\''--system-prompt'\\'' '\\''hi $USER'\\'''`,
    )
  })

  it('buildSessionCreateInput routes non-win32 to the Linux builder', () => {
    expect(buildSessionCreateInput(ARGV, { platform: 'linux' }).args).toBeUndefined()
  })

  it('mechanism-A: env is carried through to the create input (→ new-session -e)', () => {
    const input = linuxCreateInput(ARGV, { CLAUDE_CODE_FOO: '1', CLAUDE_CODE_BAR: '2' })
    expect(input.env).toEqual({ CLAUDE_CODE_FOO: '1', CLAUDE_CODE_BAR: '2' })
    // command unchanged from the no-env case (env is additive, not part of the command string)
    expect(input.command).toBe(linuxCreateInput(ARGV).command)
  })

  it('no env → byte-identical prior shape (env omitted, golden-locked)', () => {
    expect(linuxCreateInput(ARGV).env).toBeUndefined()
    expect(linuxCreateInput(ARGV, {}).env).toBeUndefined() // empty map is not emitted
  })

  it('buildSessionCreateInput forwards env on the Linux branch', () => {
    const input = buildSessionCreateInput(ARGV, { platform: 'linux', env: { CLAUDE_CODE_X: '9' } })
    expect(input.env).toEqual({ CLAUDE_CODE_X: '9' })
  })
})

describe('session-launch — cwd + size placement (C2/C4)', () => {
  it('Linux: cwd is single-quoted (one raw shell word for quoteTarget:false); cols/rows pass through', () => {
    const inp = buildSessionCreateInput(['claude'], { platform: 'linux', cwd: "/w/my dir's", cols: 120, rows: 40 })
    expect(inp.cwd).toBe(shellQuote("/w/my dir's"))
    expect(inp.cols).toBe(120)
    expect(inp.rows).toBe(40)
  })

  it('win32: cwd verbatim (direct spawn, no shell); cols/rows pass through', () => {
    const inp = buildSessionCreateInput(['claude'], { platform: 'win32', cwd: 'C:\\w\\my dir', cols: 100, rows: 30 })
    expect(inp).toMatchObject({ command: 'claude', cwd: 'C:\\w\\my dir', cols: 100, rows: 30 })
  })

  it('omitted placement → no cwd/cols/rows keys (backend defaults)', () => {
    const inp = buildSessionCreateInput(['claude'], { platform: 'linux' })
    expect(Object.keys(inp)).toEqual(['command'])
  })

  it('resolveSessionSize: explicit wins, else TTY size, else undefined', () => {
    const tty = { isTTY: true, columns: 200, rows: 50 }
    expect(resolveSessionSize({}, tty)).toEqual({ cols: 200, rows: 50 })
    expect(resolveSessionSize({ cols: 80 }, tty)).toEqual({ cols: 80, rows: 50 })
    expect(resolveSessionSize({}, { isTTY: false, columns: 200, rows: 50 })).toEqual({})
    expect(resolveSessionSize({}, { isTTY: true })).toEqual({})
  })

  it('resolveSessionSize: invalid explicit values throw', () => {
    expect(() => resolveSessionSize({ cols: 0 }, {})).toThrow(/Invalid cols/)
    expect(() => resolveSessionSize({ rows: 1.5 }, {})).toThrow(/Invalid rows/)
  })
})

describe('session-launch — win32', () => {
  it('splits clean argv + create-time env, no shell quoting', () => {
    const env = { IST_CLI_TYPE: 'claude', CHOOK_SESSION: 'demo' }
    const input = win32CreateInput(ARGV, env)
    expect(input.command).toBe('claude') // default resolver = identity (real resolver injected at wiring)
    expect(input.args).toEqual(['--session-id', 'sid-1', '--system-prompt', 'hi $USER']) // raw, unsplit
    expect(input.env).toBe(env)
  })

  it('applies an injected win32 command resolver (.cmd → cmd.exe /c shape)', () => {
    const input = win32CreateInput(ARGV, {}, (logical) => ({
      command: 'C:\\Windows\\System32\\cmd.exe',
      prefixArgs: ['/c', `C:\\Users\\me\\AppData\\npm\\${logical}.cmd`],
    }))
    expect(input.command).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(input.args).toEqual([
      '/c',
      'C:\\Users\\me\\AppData\\npm\\claude.cmd',
      '--session-id',
      'sid-1',
      '--system-prompt',
      'hi $USER',
    ])
  })

  it('buildSessionCreateInput routes win32 to the win32 builder', () => {
    const input = buildSessionCreateInput(ARGV, { platform: 'win32', env: { A: 'b' } })
    expect(input.args?.[0]).toBe('--session-id')
    expect(input.env).toEqual({ A: 'b' })
  })
})

describe.skipIf(!hasTmux)('session-launch — Linux END-TO-END on real tmux (production helper)', () => {
  const NAME = `sl e2e $USER-${process.pid}` // special chars in the session name
  const OUT = `/tmp/sl-e2e-${process.pid}.txt`
  afterAll(async () => {
    await killTestSession(NAME) // backend.killSession (README cleanup rule)
    try {
      execSync(`rm -f ${shellQuote(OUT)}`, { stdio: 'ignore' })
    } catch {
      /* ignore */
    }
  })

  it('linuxCreateInput(argv).command runs a special-char CLI arg safely (no injection)', async () => {
    // This is exactly what LoggableSession.launchTmuxSession emits on Linux:
    //   tmux new-session -d -s <name> <linuxCreateInput(argv).command>   (quoteCommand:false)
    const trickyVal = `val $HOME "dq" 'sq' \`bt\` ; $(id)`
    const argv = [
      'bash',
      '-lc',
      `printf '%s\\n' "$@" > ${shellQuote(OUT)}; sleep 5`,
      'bash',
      '--flag',
      trickyVal,
    ]
    const { command } = linuxCreateInput(argv)
    expect(command).toBeDefined()
    execSync(`tmux new-session -d -s ${shellQuote(NAME)} ${command}`)
    await sleep(1000)
    const received = execSync(`cat ${shellQuote(OUT)}`).toString()
    expect(received).toContain(trickyVal) // arg byte-intact, not expanded/split
    expect(received).not.toContain('uid=') // $(id) NOT executed → injection closed
  }, 30_000) // real tmux + process spawns: the 5s default flakes under load (see commit)
})
