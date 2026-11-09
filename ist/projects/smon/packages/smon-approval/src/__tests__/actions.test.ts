import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { execSync } from 'child_process'

// Mock child_process
vi.mock('child_process', () => ({
  execSync: vi.fn(),
  execFileSync: vi.fn(),
}))

// Import after mocking
import { execFileSync } from 'child_process'
import {
  approveSession, approveWithKey, rejectSession, cancelSession, sendToSession,
  setMessengerFrom, getMessengerFrom, messengerEnv,
} from '../actions.js'
import { KeySender } from '../keySender.js'

function exitError(status: number, stderr = ''): Error {
  return Object.assign(new Error(`exit ${status}`), { status, stderr })
}

describe('actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('approveSession (imessenger key)', () => {
    it('presses the digit only (no Enter) with --expect <label>', () => {
      vi.mocked(execFileSync).mockReturnValueOnce('')
      expect(approveSession('test-session', 1, 'Yes')).toBe(true)
      expect(execFileSync).toHaveBeenCalledWith(
        'imessenger', ['key', 'test-session', '1', '--expect', 'Yes'],
        expect.objectContaining({ encoding: 'utf-8', stdio: 'pipe' })
      )
    })

    it('strips the ist-- prefix and omits --expect when no label', () => {
      vi.mocked(execFileSync).mockReturnValueOnce('')
      approveSession('ist--my-session-123', 2)
      expect(execFileSync).toHaveBeenCalledWith('imessenger', ['key', 'my-session-123', '2'], expect.any(Object))
    })

    it('caps a long label (substring check) and collapses whitespace', () => {
      vi.mocked(execFileSync).mockReturnValueOnce('')
      approveSession('s', 1, 'Yes,   and ' + 'x'.repeat(100))
      const args = vi.mocked(execFileSync).mock.calls[0][1] as string[]
      expect(args[3]).toBe('--expect')
      expect(args[4].length).toBeLessThanOrEqual(60)
      expect(args[4].startsWith('Yes, and x')).toBe(true)
    })

    it('no option index → refused, nothing sent (no blind 1)', () => {
      const r = approveSession('test-session', undefined)
      expect(r).toMatchObject({ refused: 'no-option' })
      expect(execFileSync).not.toHaveBeenCalled()
      expect(execSync).not.toHaveBeenCalled()
    })

    it('exit 7 → no-dialog refusal', () => {
      vi.mocked(execFileSync).mockImplementationOnce(() => { throw exitError(7, 'no dialog') })
      expect(approveSession('s', 1, 'Yes')).toMatchObject({ refused: 'no-dialog' })
    })

    it('exit 8 → expect-mismatch refusal (detail carries stderr)', () => {
      vi.mocked(execFileSync).mockImplementationOnce(() => { throw exitError(8, 'focused: 1. Allow') })
      const r = approveSession('s', 1, 'Yes')
      expect(r).toMatchObject({ refused: 'expect-mismatch' })
      expect((r as any).detail).toContain('focused: 1. Allow')
    })

    it('other failure → false (transient)', () => {
      vi.mocked(execFileSync).mockImplementationOnce(() => { throw exitError(1, 'boom') })
      expect(approveSession('s', 1, 'Yes')).toBe(false)
    })
  })

  describe('approveWithKey (imessenger key)', () => {
    it('codex raw y: literal, no Enter', () => {
      vi.mocked(execFileSync).mockReturnValueOnce('')
      expect(approveWithKey('cx', { keys: 'y', sendEnter: false, named: false })).toBe(true)
      expect(execFileSync).toHaveBeenCalledWith('imessenger', ['key', 'cx', 'y'], expect.any(Object))
    })

    it('sendEnter appends an Enter key; expect is passed through', () => {
      vi.mocked(execFileSync).mockReturnValueOnce('')
      approveWithKey('cx', { keys: '1', sendEnter: true, named: false, expect: 'Yes, proceed' })
      expect(execFileSync).toHaveBeenCalledWith('imessenger', ['key', 'cx', '1', 'Enter', '--expect', 'Yes, proceed'], expect.any(Object))
    })

    it('named tmux key is passed as a key name', () => {
      vi.mocked(execFileSync).mockReturnValueOnce('')
      approveWithKey('cx', { keys: 'Enter', sendEnter: false, named: true })
      expect(execFileSync).toHaveBeenCalledWith('imessenger', ['key', 'cx', 'Enter'], expect.any(Object))
    })

    it('refuses ambiguous keys (named non-key / literal that reads as a key name)', () => {
      expect(approveWithKey('cx', { keys: 'yes', sendEnter: false, named: true })).toBe(false)
      expect(approveWithKey('cx', { keys: 'Enter', sendEnter: false, named: false })).toBe(false)
      expect(execFileSync).not.toHaveBeenCalled()
    })

    it('exit 7 → no-dialog refusal', () => {
      vi.mocked(execFileSync).mockImplementationOnce(() => { throw exitError(7) })
      expect(approveWithKey('cx', { keys: 'y', sendEnter: false, named: false })).toMatchObject({ refused: 'no-dialog' })
    })
  })

  describe('rejectSession (imessenger key Escape)', () => {
    it('presses Escape via imessenger key, no tmux', () => {
      vi.mocked(execFileSync).mockReturnValueOnce('')
      expect(rejectSession('ist--test-session')).toBe(true)
      expect(execFileSync).toHaveBeenCalledWith(
        'imessenger', ['key', 'test-session', 'Escape'],
        expect.objectContaining({ encoding: 'utf-8', stdio: 'pipe' })
      )
      expect(execSync).not.toHaveBeenCalled()
    })

    it('exit 7 (dialog already gone) → false, NO tmux fallback', () => {
      vi.mocked(execFileSync).mockImplementationOnce(() => { throw exitError(7, 'no dialog') })
      expect(rejectSession('s')).toBe(false)
      expect(execSync).not.toHaveBeenCalled()
    })

    it('other imessenger error → false, NO tmux fallback', () => {
      vi.mocked(execFileSync).mockImplementationOnce(() => { throw exitError(1, 'boom') })
      expect(rejectSession('s')).toBe(false)
      expect(execSync).not.toHaveBeenCalled()
    })

    it('imessenger not installed (ENOENT) → legacy tmux Escape (exact target)', () => {
      vi.mocked(execFileSync).mockImplementationOnce(() => { throw Object.assign(new Error('spawn imessenger ENOENT'), { code: 'ENOENT' }) })
      vi.mocked(execSync).mockReturnValueOnce('')
      expect(rejectSession('worker-1')).toBe(true)
      // '='-anchored and ':'-terminated (fix f8a8e3a): exact window match.
      expect(execSync).toHaveBeenCalledWith('tmux send-keys -t "=ist--worker-1:" Escape', { encoding: 'utf-8', stdio: 'pipe' })
    })

    it('ENOENT and tmux fails → false', () => {
      vi.mocked(execFileSync).mockImplementationOnce(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) })
      vi.mocked(execSync).mockImplementationOnce(() => { throw new Error('tmux error') })
      expect(rejectSession('s')).toBe(false)
    })
  })

  describe('sender attribution (env only, never a --from flag)', () => {
    afterEach(() => setMessengerFrom(undefined))

    function call(i = 0): { args: string[]; env: NodeJS.ProcessEnv } {
      const c = vi.mocked(execFileSync).mock.calls[i]
      return { args: c[1] as string[], env: (c[2] as { env: NodeJS.ProcessEnv }).env }
    }

    const ops: Array<[string, (from?: string) => unknown]> = [
      ['key (approveSession)', (f) => approveSession('ist--w', 1, 'Yes', f)],
      ['key (approveWithKey)', (f) => approveWithKey('w', { keys: 'y', sendEnter: false, named: false }, f)],
      ['key Escape (rejectSession)', (f) => rejectSession('w', f)],
      ['cancel (cancelSession)', () => cancelSession('w')],
      ['send --into-prompt (sendToSession)', () => sendToSession('w', 'hi', true)],
      ['send (sendToSession message)', () => sendToSession('w', 'hi', true, 'message')],
    ]

    it.each(ops)('%s: no --from in argv; IST_MESSENGER_FROM/CALLER in env (default smon)', (_n, run) => {
      vi.mocked(execFileSync).mockReturnValue('')
      run()
      const { args, env } = call()
      expect(args.some((a) => a.startsWith('--from'))).toBe(false)
      expect(env.IST_MESSENGER_FROM).toBe('smon')
      expect(env.IST_MESSENGER_CALLER).toBe('smon-approval')
      expect(env.PATH).toBe(process.env.PATH) // rest of the env inherited
    })

    it.each(ops)('%s: process default from setMessengerFrom', (_n, run) => {
      vi.mocked(execFileSync).mockReturnValue('')
      setMessengerFrom('smon:mgr')
      run()
      expect(call().env.IST_MESSENGER_FROM).toBe('smon:mgr')
      expect(call().args).not.toContain('--from')
    })

    it.each(ops.slice(0, 3))('%s: per-call sender wins over the process default', (_n, run) => {
      vi.mocked(execFileSync).mockReturnValue('')
      setMessengerFrom('smon:mgr')
      run('smon:watch-a')
      expect(call().env.IST_MESSENGER_FROM).toBe('smon:watch-a')
      expect(call().args).not.toContain('--from')
    })

    it('overrides an inherited IST_MESSENGER_FROM (daemon env from the manager)', () => {
      const prev = process.env.IST_MESSENGER_FROM
      process.env.IST_MESSENGER_FROM = 'manager-session'
      try {
        vi.mocked(execFileSync).mockReturnValue('')
        approveSession('w', 1, undefined, 'smon:w')
        expect(call().env.IST_MESSENGER_FROM).toBe('smon:w')
      } finally {
        if (prev === undefined) delete process.env.IST_MESSENGER_FROM
        else process.env.IST_MESSENGER_FROM = prev
      }
    })

    it('messengerEnv / getMessengerFrom: blank resets to smon', () => {
      setMessengerFrom('  ')
      expect(getMessengerFrom()).toBe('smon')
      expect(messengerEnv('').IST_MESSENGER_FROM).toBe('smon')
    })
  })

  describe('KeySender forwards messengerFrom to every keystroke', () => {
    it('approve / approveKey / reject → env carries the KeySender sender, argv no --from', () => {
      vi.mocked(execFileSync).mockReturnValue('')
      const ks = new KeySender({ messengerFrom: 'smon:watch-b' })
      ks.approve('w', 2, 'Yes')
      ks.approveKey('w', { keys: 'y', sendEnter: false, named: false })
      ks.reject('w')
      const calls = vi.mocked(execFileSync).mock.calls
      expect(calls.map((c) => (c[1] as string[])[0])).toEqual(['key', 'key', 'key'])
      for (const c of calls) {
        expect(c[1] as string[]).not.toContain('--from')
        expect((c[2] as any).env.IST_MESSENGER_FROM).toBe('smon:watch-b')
        expect((c[2] as any).env.IST_MESSENGER_CALLER).toBe('smon-approval')
      }
    })

    it('injected actions receive the sender as the trailing arg (only when set)', () => {
      const actions = { approveSession: vi.fn(() => true as const), approveWithKey: vi.fn(() => true as const), rejectSession: vi.fn(() => true) }
      new KeySender({ actions, messengerFrom: 'smon:m' }).reject('w')
      expect(actions.rejectSession).toHaveBeenCalledWith('w', 'smon:m')
      new KeySender({ actions }).reject('w')
      expect(actions.rejectSession).toHaveBeenLastCalledWith('w')
    })
  })
})
