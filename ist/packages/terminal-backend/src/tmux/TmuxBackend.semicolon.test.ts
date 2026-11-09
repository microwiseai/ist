/**
 * Task 14 (0.4.0-beta.8): tmux treats an argv element ENDING in ';' as a command separator, so
 * `send-keys -l -- 'hello;'` typed "hello" and `-l -- ';'` typed nothing. sendKeys{literal} now
 * sends the body with -l and the trailing ';' run as hex (`send-keys -t T -H 3b …`), same as v1.
 * Golden argv (pure) + REAL tmux on the per-worker isolated server.
 */
import { describe, it, expect } from 'vitest'
import { execFileSync, execSync } from 'child_process'
import { TmuxBackend } from './TmuxBackend.js'
import type { CommandExecutor } from '../exec.js'

let hasTmuxServer = false
try {
  execSync('which tmux', { stdio: 'ignore' })
  hasTmuxServer = !process.env.TMUX && !!process.env.TMUX_TMPDIR // isolation guard
} catch {
  hasTmuxServer = false
}

function rec() {
  const calls: string[][] = []
  const exec: CommandExecutor = { runArgv: async (f, a) => (calls.push([f, ...a]), { stdout: '', stderr: '' }) }
  return { exec, calls }
}

describe('sendKeys{literal} trailing ";" — golden argv', () => {
  const T = ['-t', '=ist--w:']
  const cases: Array<[string, string[][]]> = [
    ['hello', [['send-keys', ...T, '-l', '--', 'hello']]], // unchanged
    ['a;b', [['send-keys', ...T, '-l', '--', 'a;b']]], // inner ';' is safe — unchanged
    ['hello;', [['send-keys', ...T, '-l', '--', 'hello'], ['send-keys', ...T, '-H', '3b']]],
    [';', [['send-keys', ...T, '-H', '3b']]],
    [';;', [['send-keys', ...T, '-H', '3b', '3b']]],
    ['q;;', [['send-keys', ...T, '-l', '--', 'q'], ['send-keys', ...T, '-H', '3b', '3b']]],
    ['a\\;', [['send-keys', ...T, '-l', '--', 'a\\'], ['send-keys', ...T, '-H', '3b']]],
  ]
  for (const [text, want] of cases) {
    it(JSON.stringify(text), async () => {
      const { exec, calls } = rec()
      await new TmuxBackend({ exec, bareLocationTarget: false }).sendKeys({ session: 'w' }, text, { literal: true })
      expect(calls.map((c) => c.slice(1))).toEqual(want)
    })
  }
  it('enter still follows as a separate Enter', async () => {
    const { exec, calls } = rec()
    await new TmuxBackend({ exec }).sendKeys({ session: 'w' }, 'x;', { literal: true, enter: true })
    expect(calls.map((c) => c.slice(1))).toEqual([
      ['send-keys', ...T, '-l', '--', 'x'],
      ['send-keys', ...T, '-H', '3b'],
      ['send-keys', ...T, 'Enter'],
    ])
  })
  it('empty text sends nothing extra (unchanged: one -l call)', async () => {
    const { exec, calls } = rec()
    await new TmuxBackend({ exec }).sendKeys({ session: 'w' }, '', { literal: true })
    expect(calls.map((c) => c.slice(1))).toEqual([['send-keys', ...T, '-l', '--', '']])
  })
})

describe.skipIf(!hasTmuxServer)('sendKeys{literal} trailing ";" — REAL tmux (isolated server)', () => {
  it('every text reaches the pane verbatim', async () => {
    const S = 'tbsemi'
    const b = new TmuxBackend({ prefix: '' })
    await b.createSession(S, { command: 'bash', args: ['--norc', '--noprofile', '-c', '"stty -echo; cat"'] })
    try {
      const texts = ['hello;', ';', ';;', 'a;b', 'a\\;', 'q;;', 'plain']
      for (const [i, s] of texts.entries()) {
        await b.sendKeys({ session: S }, `[${i}]`, { literal: true })
        await b.sendKeys({ session: S }, s, { literal: true, enter: true })
      }
      let screen = ''
      const until = Date.now() + 15000
      while (Date.now() < until) {
        screen = execFileSync('tmux', ['capture-pane', '-p', '-t', `=${S}:`], { encoding: 'utf8' })
        if (screen.includes(`[${texts.length - 1}]`)) break
        await new Promise((r) => setTimeout(r, 50))
      }
      const lines = screen.split('\n').filter(Boolean)
      for (const [i, s] of texts.entries()) expect(lines, s).toContain(`[${i}]${s}`)
    } finally {
      await b.killSession({ session: S })
    }
  })
})
