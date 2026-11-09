/**
 * GOLDEN / CHARACTERIZATION TEST — @ist/detector-agent tmux command strings
 *
 * Purpose (PLAN-windows-native-conpty.md §6-a, M1 safety net):
 * Lock the EXACT byte string of every `tmux ...` command this wrapper causes to be run, so the
 * @ist/terminal-backend delegation refactor (T1.3a) is provably byte-identical on Linux.
 *
 * HARNESS: we mock the Node builtin `child_process` (both this wrapper AND the backend shell out
 * through `promisify(exec)` from it). The mock records every command string. Because the mock
 * intercepts child_process for the whole module graph, this SAME file passes UNCHANGED before and
 * after migration — that identical pass IS the byte-identity proof.
 *
 * ist-detector CONVENTION (differs from session-guard/sbot default): NO `ist--` prefix,
 * NON-exact-match target (no `=`), UNQUOTED `-t`, has-session redirected to /dev/null.
 *
 * DO NOT relax a command-string assertion to make a refactor pass.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ calls: [] as string[], stdout: [] as string[] }))

vi.mock('child_process', () => {
  // util.promisify(exec) reads this well-known symbol to get the promise-returning form.
  const custom = Symbol.for('nodejs.util.promisify.custom')
  const exec: any = () => {
    throw new Error('callback-form exec should not be called in golden test')
  }
  exec[custom] = (command: string, _opts?: unknown) => {
    h.calls.push(command)
    return Promise.resolve({ stdout: h.stdout.length ? h.stdout.shift()! : '', stderr: '' })
  }
  return { exec }
})

import {
  isTmuxAvailable,
  sessionExists,
  listSessions,
  capturePane,
  captureWithAnsi,
} from './tmux.js'

beforeEach(() => {
  h.calls.length = 0
  h.stdout.length = 0
})

describe('detector-agent tmux golden commands', () => {
  it('isTmuxAvailable -> which tmux', async () => {
    await isTmuxAvailable()
    expect(h.calls).toEqual(['which tmux'])
  })

  it('sessionExists -> has-session, NO prefix, NO =, unquoted, 2>/dev/null', async () => {
    await sessionExists('foo')
    expect(h.calls).toEqual(['tmux has-session -t foo 2>/dev/null'])
  })

  it('listSessions -> list-sessions -F "#{session_name}"', async () => {
    h.stdout = ['alpha\nbeta\n']
    const out = await listSessions()
    expect(h.calls).toEqual(['tmux list-sessions -F "#{session_name}"'])
    expect(out).toEqual(['alpha', 'beta'])
  })

  it('capturePane defaults (pane=0, tailLines=100) -> capture-pane -p -e -S -100', async () => {
    h.stdout = ['pane text']
    const res = await capturePane('foo')
    expect(h.calls).toEqual(['tmux capture-pane -t foo:0 -p -e -S -100'])
    expect(res.content).toBe('pane text')
  })

  it('capturePane with explicit pane + tailLines', async () => {
    await capturePane('foo', { tailLines: 50, pane: '2' })
    expect(h.calls).toEqual(['tmux capture-pane -t foo:2 -p -e -S -50'])
  })

  it('capturePane strips ANSI by default and trims trailing newlines', async () => {
    h.stdout = ['\x1b[32mgreen\x1b[0m\n\n']
    const res = await capturePane('foo')
    expect(res.content).toBe('green')
    expect(res.lineCount).toBe(1)
  })

  it('capturePane stripAnsi:false keeps raw ANSI', async () => {
    h.stdout = ['\x1b[32mgreen\x1b[0m']
    const res = await capturePane('foo', { stripAnsi: false })
    expect(res.content).toBe('\x1b[32mgreen\x1b[0m')
  })

  it('captureWithAnsi emits the capture command twice (same string), stripped+raw', async () => {
    h.stdout = ['\x1b[31mred\x1b[0m', '\x1b[31mred\x1b[0m']
    const { stripped, ansi } = await captureWithAnsi('foo')
    expect(h.calls).toEqual([
      'tmux capture-pane -t foo:0 -p -e -S -100',
      'tmux capture-pane -t foo:0 -p -e -S -100',
    ])
    expect(stripped.content).toBe('red')
    expect(ansi.content).toBe('\x1b[31mred\x1b[0m')
  })
})
