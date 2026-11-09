import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock child_process so we can prove the shell is never started for unsafe names.
// No real tmux is invoked.
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()), // execFileSync for the legacyArgv oracle
  exec: vi.fn((_cmd: string, cb: (e: unknown, r: { stdout: string; stderr: string }) => void) =>
    cb(null, { stdout: '', stderr: '' })
  ),
}))

import { exec } from 'child_process'
import * as tmux from '../src/tmux.js'
import { UnsafeTmuxArgError, isSafeSessionName } from '../src/index.js'
import { legacyArgv } from './legacyArgv.js'

// executor seam (backend 0.4.0): tmux calls go through CommandExecutor.runArgv, not exec
// stdout '\n' = a blank but live pane (an empty capture would add the has-session re-check)
const runArgv = vi.fn(async (_file: string, _args: string[]) => ({ stdout: '\n', stderr: '' }))
tmux.__setTmuxExecutorForTests({ runArgv })

const execCalls = () => (exec as any).mock.calls.map((c: any[]) => c[0] as string)
const argvCalls = () => runArgv.mock.calls.map(([file, args]) => [file, ...args])

const BAD_NAMES = [
  'x;touch /tmp/pwn',
  '$(touch /tmp/pwn)',
  '`touch /tmp/pwn`',
  'a|b',
  'a&b',
  'a b',
  'a"b',
  "a'b",
  'a\nb',
  'a\\b',
  'a>b',
  'a*',
  '',
]

const GOOD_NAMES = ['ist--msg-mgr', 'ist--sbot-win-dev-backend-approver', 'logsession-foo_1', 'worker', 'a.b']

describe('isSafeSessionName', () => {
  it.each(GOOD_NAMES)('%j is accepted', (n) => expect(isSafeSessionName(n)).toBe(true))
  it.each(BAD_NAMES)('%j is rejected', (n) => expect(isSafeSessionName(n)).toBe(false))
})

describe('unsafe session names never reach the shell', () => {
  beforeEach(() => vi.clearAllMocks())

  const throwing: Array<[string, (s: string) => Promise<unknown>]> = [
    ['hasSession', (s) => tmux.hasSession(s)],
    ['capturePane', (s) => tmux.capturePane(s)],
    ['capturePane(lines, escapes)', (s) => tmux.capturePane(s, 50, true)],
    ['pasteText', (s) => tmux.pasteText(s, 'hi')],
    ['pasteTextBracketed', (s) => tmux.pasteTextBracketed(s, 'hi')],
    ['sendEnter', (s) => tmux.sendEnter(s)],
    ['sendEscape', (s) => tmux.sendEscape(s)],
  ]

  for (const [fn, call] of throwing) {
    it.each(BAD_NAMES)(`${fn}(%j) throws UnsafeTmuxArgError, no exec`, async (name) => {
      await expect(call(name)).rejects.toBeInstanceOf(UnsafeTmuxArgError)
      expect(exec).not.toHaveBeenCalled()
      expect(runArgv).not.toHaveBeenCalled()
    })
  }

  it.each(BAD_NAMES)('paneInfo(%j) keeps "never throws": nulls, no exec', async (name) => {
    expect(await tmux.paneInfo(name)).toEqual({ sessionCreatedMs: null, paneCommand: null })
    expect(exec).not.toHaveBeenCalled()
    expect(runArgv).not.toHaveBeenCalled()
  })

  it('capturePane rejects a non-integer lines value, no exec', async () => {
    await expect(tmux.capturePane('worker', '5;id' as unknown as number)).rejects.toThrow(TypeError)
    expect(exec).not.toHaveBeenCalled()
    expect(runArgv).not.toHaveBeenCalled()
  })

  it('the error is clear about what is allowed', async () => {
    await expect(tmux.hasSession('x;id')).rejects.toThrow(/Invalid session name "x;id".*letters, digits/)
  })

  it('valid names still emit the same commands', async () => {
    expect(await tmux.hasSession('ist--msg-mgr')).toBe(true)
    await tmux.capturePane('ist--msg-mgr', 50, true)
    await tmux.capturePane('ist--msg-mgr')
    await tmux.sendEnter('ist--msg-mgr')
    await tmux.sendEscape('ist--msg-mgr')
    await tmux.paneInfo('ist--msg-mgr')
    expect(argvCalls()).toEqual([
      'tmux has-session -t =ist--msg-mgr',
      'tmux capture-pane -t =ist--msg-mgr: -p -e -S -50',
      'tmux capture-pane -t =ist--msg-mgr: -p',
      'tmux send-keys -t =ist--msg-mgr: Enter',
      'tmux send-keys -t =ist--msg-mgr: Escape',
      // paneInfo → backend getSessionInfo (owner-approved argv change: 4 fields instead of 2)
      "tmux display-message -p -t =ist--msg-mgr: '#{session_name}\t#{session_created}\t#{pane_pid}\t#{pane_current_command}'",
    ].map(legacyArgv))
    expect(execCalls()).toEqual([]) // no direct shell exec left
  })
})
