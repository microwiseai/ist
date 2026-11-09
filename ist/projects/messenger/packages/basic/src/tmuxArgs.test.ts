import { describe, it, expect, beforeEach, afterAll } from 'vitest'

// Executor seam (0.5.0): every tmux call goes through the backend's runArgv, recorded here, so we
// can prove nothing runs for unsafe input. No real tmux is invoked.
import * as tmux from './tmux.js'
import { SessionResolver } from './resolver.js'
import { BasicSender } from './sender.js'
import { UnsafeTmuxArgError, isSafeSessionName, isSafeKeyName } from './tmuxArgs.js'
import { fakeExecutor, legacyArgv } from './legacyArgv.testutil.js'

const ex = fakeExecutor((args) => (args[0] === 'capture-pane' ? 'screen\n' : ''))
tmux._setExecutorForTests(ex)
afterAll(() => tmux._setExecutorForTests(undefined))

const execCalls = () => ex.argvs()
const exec = { get calls() { return ex.calls.length } }

const BAD_NAMES = [
  'x;touch /tmp/pwn',
  '$(touch /tmp/pwn)',
  '`touch /tmp/pwn`',
  'a|b',
  'a&b',
  'a&&b',
  'a b',
  'a"b',
  "a'b",
  'a\nb',
  'a\\b',
  'a>b',
  'a*',
  '',
]

const GOOD_NAMES = [
  'ist--msg-mgr',
  'ist--msg-mgr-tbinv',
  'ist--sbot-win-dev-backend-approver',
  'logsession-foo_1',
  'worker',
  'a.b',
  'adapter-mgr-host-w1',
]

// Keys the CLI and smon actually send (approve-key --named, imessenger key, codex/claude keymaps)
const GOOD_KEYS = [
  'Enter', 'Escape', 'Up', 'Down', 'Left', 'Right', 'Tab', 'BTab', 'BSpace', 'Space',
  'Home', 'End', 'PageUp', 'PageDown', 'PgUp', 'PgDn', 'PPage', 'NPage', 'Insert', 'IC', 'Delete', 'DC',
  'F1', 'F9', 'F12', 'KPEnter', 'KP0', 'KP9',
  'C-c', 'C-d', 'C-m', 'C-j', 'M-x', 'S-Up', 'C-M-x', 'S-Tab', 'C-Left',
  'y', 'n', 'p', 'a', '1', '2', '9', 'Y',
  'escape', 'enter', // tmux key names are case-insensitive
]

const BAD_KEYS = [
  'Escape;touch /tmp/pwn',
  '$(touch /tmp/pwn)',
  '`id`',
  ';',
  '|',
  '&',
  'Enter Escape',
  ' ',
  '"',
  "'",
  '\n',
  'C-$(id)',
  'C-;',
  '*',
  '?',
  'yes', // multi-char literal text is not a key name
  'F13',
  '',
]

describe('isSafeSessionName / isSafeKeyName', () => {
  it.each(GOOD_NAMES)('session name %j is accepted', (n) => expect(isSafeSessionName(n)).toBe(true))
  it.each(BAD_NAMES)('session name %j is rejected', (n) => expect(isSafeSessionName(n)).toBe(false))
  it.each(GOOD_KEYS)('key %j is accepted', (k) => expect(isSafeKeyName(k)).toBe(true))
  it.each(BAD_KEYS)('key %j is rejected', (k) => expect(isSafeKeyName(k)).toBe(false))
})

describe('unsafe session names never reach the shell', () => {
  beforeEach(() => ex.reset())

  const calls: Array<[string, (s: string) => Promise<unknown>]> = [
    ['hasSession', (s) => tmux.hasSession(s)],
    ['sendKeys', (s) => tmux.sendKeys(s, 'hi', { postPasteDelay: 0 })],
    ['sendText', (s) => tmux.sendText(s, 'hi')],
    ['sendEnter', (s) => tmux.sendEnter(s)],
    ['sendEscape', (s) => tmux.sendEscape(s)],
    ['sendKey', (s) => tmux.sendKey(s, 'Enter')],
    ['capturePane', (s) => tmux.capturePane(s)],
  ]

  for (const [fn, call] of calls) {
    it.each(BAD_NAMES)(`${fn}(%j) throws UnsafeTmuxArgError, no exec`, async (name) => {
      await expect(call(name)).rejects.toBeInstanceOf(UnsafeTmuxArgError)
      expect(exec.calls).toBe(0)
    })
  }

  it('the error is clear about what is allowed', async () => {
    await expect(tmux.hasSession('x;id')).rejects.toThrow(/Invalid session name "x;id".*letters, digits/)
  })

  it('valid names still emit the same commands', async () => {
    expect(await tmux.hasSession('ist--msg-mgr')).toBe(true)
    await tmux.sendEnter('ist--msg-mgr')
    await tmux.sendEscape('ist--msg-mgr')
    await tmux.capturePane('ist--msg-mgr')
    expect(execCalls()).toEqual([
      'tmux has-session -t =ist--msg-mgr',
      'tmux send-keys -t =ist--msg-mgr: Enter',
      'tmux send-keys -t =ist--msg-mgr: Escape',
      'tmux capture-pane -t =ist--msg-mgr: -p',
    ].map(legacyArgv))
  })
})

describe('sendKey: unsafe key names never reach the shell', () => {
  beforeEach(() => ex.reset())

  it.each(BAD_KEYS)('sendKey(worker, %j) throws, no exec', async (key) => {
    await expect(tmux.sendKey('worker', key)).rejects.toMatchObject({ name: 'UnsafeTmuxArgError', kind: 'key' })
    expect(exec.calls).toBe(0)
  })

  it.each(GOOD_KEYS)('sendKey(worker, %j) sends the key unchanged', async (key) => {
    await tmux.sendKey('worker', key)
    expect(execCalls()).toEqual([legacyArgv(`tmux send-keys -t =worker: ${key}`)])
  })
})

describe('resolver / sender with an unsafe target', () => {
  beforeEach(() => ex.reset())

  it('SessionResolver.resolve rejects before any shell', async () => {
    await expect(new SessionResolver().resolve('$(touch /tmp/pwn)')).rejects.toBeInstanceOf(UnsafeTmuxArgError)
    expect(exec.calls).toBe(0)
  })

  it('BasicSender.send returns a clear error, no shell', async () => {
    const r = await new BasicSender().send('x;touch /tmp/pwn', 'hi')
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/Invalid session name/)
    expect(exec.calls).toBe(0)
  })
})
