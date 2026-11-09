/**
 * shell-escape (T-b2) — unit + REAL-tmux injection/robustness verification.
 *
 * The real-tmux test is the load-bearing proof: a session whose NAME and whose CLI arg VALUE
 * contain shell metacharacters must (a) launch, (b) deliver the value BYTE-INTACT to the
 * program, and (c) NOT execute an embedded `$(...)` — i.e. the adapter injection hole is shut.
 * No mocks: a real tmux pane runs a real bash that records the argv it received.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { execSync } from 'child_process'
import { shellQuote, buildPaneCommand, tmuxCommandArg } from './shell-escape'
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

describe('shell-escape (pure)', () => {
  it('shellQuote wraps plain words', () => {
    expect(shellQuote('claude')).toBe(`'claude'`)
  })

  it('shellQuote makes metacharacters literal', () => {
    expect(shellQuote('a $b `c` "d" | ; &')).toBe(`'a $b \`c\` "d" | ; &'`)
  })

  it('shellQuote escapes embedded single quotes via the backslash idiom', () => {
    expect(shellQuote(`it's`)).toBe(`'it'\\''s'`)
  })

  it('buildPaneCommand single-quotes every argv element', () => {
    expect(buildPaneCommand(['claude', '--system-prompt', 'hi there'])).toBe(
      `'claude' '--system-prompt' 'hi there'`,
    )
  })

  it('tmuxCommandArg double-wraps for the L1 outer shell', () => {
    // outer wrap of the pane command; inner single quotes get the '\'' treatment
    expect(tmuxCommandArg(['echo', 'x y'])).toBe(`''\\''echo'\\'' '\\''x y'\\'''`)
  })
})

describe.skipIf(!hasTmux)('shell-escape — REAL tmux injection/robustness proof', () => {
  const NAME = `esc test $USER '"x"'-${process.pid}` // metachars in the session NAME too
  const OUT = `/tmp/loggable-esc-${process.pid}.txt`
  afterAll(async () => {
    await killTestSession(NAME) // backend.killSession (README cleanup rule)
    try {
      execSync(`rm -f ${shellQuote(OUT)}`, { stdio: 'ignore' })
    } catch {
      /* ignore */
    }
  })

  it('metachar name launches; tricky arg value arrives byte-intact; $(id) is NOT executed', async () => {
    const trickyVal = `hello world $HOME 'sq' "dq" \`bt\` | ; & $(id)`
    // A real "CLI": bash that records the argv it actually received, then idles.
    const argv = [
      'bash',
      '-lc',
      `printf '%s\\n' "$@" > ${shellQuote(OUT)}; sleep 5`,
      'bash', // $0 for -lc
      '--prompt',
      trickyVal,
    ]

    // This is exactly what T-b2 will emit for Linux: new-session -d -s <name> <cmdArg>,
    // with quoteCommand:false (loggable owns the quoting via tmuxCommandArg).
    const cmd = `tmux new-session -d -s ${shellQuote(NAME)} ${tmuxCommandArg(argv)}`
    execSync(cmd)
    await sleep(1000)

    const received = execSync(`cat ${shellQuote(OUT)}`).toString()
    // The tricky value is present verbatim (no expansion of $HOME / no word-splitting).
    expect(received).toContain(trickyVal)
    // Injection closed: the embedded $(id) was NOT run.
    expect(received).not.toContain('uid=')
  }, 30_000) // real tmux + process spawns: the 5s default flakes under load (see commit)
})
