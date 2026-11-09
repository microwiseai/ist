/**
 * Regression gate (4): terminal-backend 0.4 intentionally changed unquoted caller syntax —
 * `;` `|` `&` `$(…)` and backticks THROW (ShellSyntaxError) instead of running, and `$VAR` is
 * passed literally (no expansion). This file checks:
 *   a) the backend, configured exactly as basic configures it (_TMUX_OPTIONS), behaves that way
 *      on the token positions basic leaves unquoted (target, key name) — layer 2;
 *   b) basic never reaches those paths: its own validation (0.4.1) rejects first — layer 1;
 *   c) everything basic legitimately sends passes the backend without a ShellSyntaxError.
 */
import { describe, it, expect, beforeEach, afterAll } from 'vitest'
import { TmuxBackend, ShellSyntaxError } from '@ist/terminal-backend'
import * as tmux from './tmux.js'
import { UnsafeTmuxArgError } from './tmuxArgs.js'
import { fakeExecutor } from './legacyArgv.testutil.js'

const ex = fakeExecutor((args) => (args[0] === 'capture-pane' ? 'x\n' : ''))
const backend = new TmuxBackend({ ..._opts(), exec: ex })
function _opts() { return { ...tmux._TMUX_OPTIONS } }

tmux._setExecutorForTests(ex)
afterAll(() => tmux._setExecutorForTests(undefined))
beforeEach(() => ex.reset())

const SHELL_SYNTAX = ['a;b', 'a|b', 'a&b', 'a&&b', '$(id)', '`id`', 'a>b', 'a<b', '(a)', '#c']
// In a target the name follows `=`, so `#` is mid-word (literal in bash too) — not a comment there.
const TARGET_SYNTAX = SHELL_SYNTAX.filter((v) => v !== '#c')

describe('a) backend with basic options: unquoted shell syntax throws, nothing runs', () => {
  it.each(SHELL_SYNTAX)('sendKeys(asKeyName) key %j → ShellSyntaxError', async (k) => {
    await expect(backend.sendKeys({ session: 'w' }, k, { asKeyName: true })).rejects.toBeInstanceOf(ShellSyntaxError)
    expect(ex.calls).toHaveLength(0)
  })

  it.each(TARGET_SYNTAX)('session %j in a located target (send-keys) → ShellSyntaxError', async (s) => {
    await expect(backend.sendKeys({ session: s }, 'Enter', { asKeyName: true })).rejects.toBeInstanceOf(ShellSyntaxError)
    expect(ex.calls).toHaveLength(0)
  })

  it.each(TARGET_SYNTAX)('hasSession(%j) → false, nothing runs (backend swallows)', async (s) => {
    expect(await backend.hasSession({ session: s })).toBe(false)
    expect(ex.calls).toHaveLength(0)
  })

  it('$VAR is NOT expanded: passed literally', async () => {
    process.env.BASIC_GATE4_VAR = 'EXPANDED'
    try {
      await backend.sendKeys({ session: 'w' }, '$BASIC_GATE4_VAR', { asKeyName: true })
      await backend.capture({ session: '$BASIC_GATE4_VAR' })
      expect(ex.argvs()).toEqual([
        ['send-keys', '-t', '=w:', '$BASIC_GATE4_VAR'],
        ['capture-pane', '-t', '=$BASIC_GATE4_VAR:', '-p'],
      ])
    } finally {
      delete process.env.BASIC_GATE4_VAR
    }
  })
})

describe('b) basic rejects the same inputs first (UnsafeTmuxArgError, nothing runs)', () => {
  const fns: [string, (v: string) => Promise<unknown>][] = [
    ['hasSession', (v) => tmux.hasSession(v)],
    ['capturePane', (v) => tmux.capturePane(v)],
    ['sendKeys', (v) => tmux.sendKeys(v, 'hi', { postPasteDelay: 0 })],
    ['sendText', (v) => tmux.sendText(v, 'hi')],
    ['sendLiteral', (v) => tmux.sendLiteral(v, 'hi')],
    ['sendEnter', (v) => tmux.sendEnter(v)],
    ['sendEscape', (v) => tmux.sendEscape(v)],
    ['sendKey(session)', (v) => tmux.sendKey(v, 'y')],
    ['sendKey(key)', (v) => tmux.sendKey('w', v)],
  ]
  for (const [name, fn] of fns) {
    it.each([...SHELL_SYNTAX, '$HOME'])(`${name}(%j)`, async (v) => {
      await expect(fn(v)).rejects.toBeInstanceOf(UnsafeTmuxArgError)
      expect(ex.calls).toHaveLength(0)
    })
  }
})

describe('c) legitimate input never hits a ShellSyntaxError', () => {
  it('text with shell syntax goes through the buffer file / literal argv, untouched', async () => {
    const text = 'a;b | $(id) `id` $HOME & "q" \'s\' # c'
    await tmux.sendText('w', text)
    await tmux.sendLiteral('w', text)
    const calls = ex.argvs()
    expect(calls.map((a) => a[0])).toEqual(['load-buffer', 'paste-buffer', 'send-keys'])
    expect(calls[2]).toEqual(['send-keys', '-t', '=w:', '-l', '--', text])
  })
})
