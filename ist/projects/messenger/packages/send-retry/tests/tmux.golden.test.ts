/**
 * Byte-identity golden: the argv each tmux.ts function now emits through @ist/terminal-backend
 * must equal what bash produced from the PRE-MIGRATION exec strings (send-retry 0.4.1 / 059d36d).
 * The legacy strings below are copied verbatim from that tmux.ts; `legacyArgv` parses them with a
 * real bash (independent oracle). Buffer name / temp file are per-call random, so they are taken
 * from the observed load-buffer call and substituted into the legacy string.
 *
 * Owner-approved gate exceptions (2026-10-30), each marked EXCEPTION below:
 *   - pasteTextBracketed: backend flag order `paste-buffer -p -b B -d …` (legacy `-b B -d -p …`).
 *   - paneInfo: backend getSessionInfo asks display-message for 4 fields (legacy 2); the PARSED
 *     result (sessionCreatedMs, paneCommand) is locked equal to the legacy parser instead.
 * (The former capturePane exception — an extra `has-session` after an empty capture — is gone:
 *  backend 0.4.0-beta.4 capture {throwOnError} rejects itself, so capture emits exactly the legacy
 *  argv in every case.)
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import * as tmux from '../src/tmux.js'
import { UnsafeTmuxArgError } from '../src/index.js'
import { legacyArgv } from './legacyArgv.js'
import { TmuxBackend, ShellSyntaxError } from '@ist/terminal-backend'

const runArgv = vi.fn(async (_file: string, _args: string[]) => ({ stdout: '\n', stderr: '' }))
const calls = () => runArgv.mock.calls.map(([file, args]) => [file, ...args])

// Same names the real callers use: isesh / ist-- / dotted / underscored.
const NAMES = ['ist--msg-mgr', 'worker', 'a.b', 'logsession-foo_1', 'ist--sbot-win-dev-backend-approver']

beforeEach(() => {
  runArgv.mockReset()
  runArgv.mockImplementation(async () => ({ stdout: '\n', stderr: '' }))
  tmux.__setTmuxExecutorForTests({ runArgv })
})
afterAll(() => tmux.__setTmuxExecutorForTests(undefined))

describe('golden: argv byte-identical to the legacy exec strings', () => {
  describe.each(NAMES)('%s', (S) => {
    it('hasSession', async () => {
      await tmux.hasSession(S)
      expect(calls()).toEqual([legacyArgv(`tmux has-session -t =${S}`)])
    })

    it('capturePane()', async () => {
      await tmux.capturePane(S)
      expect(calls()).toEqual([legacyArgv(`tmux capture-pane -t =${S}: -p`)])
    })

    it('capturePane(lines)', async () => {
      await tmux.capturePane(S, 300)
      expect(calls()).toEqual([legacyArgv(`tmux capture-pane -t =${S}: -p -S -300`)])
    })

    it('capturePane(lines, escapes)', async () => {
      await tmux.capturePane(S, 50, true)
      expect(calls()).toEqual([legacyArgv(`tmux capture-pane -t =${S}: -p -e -S -50`)])
    })

    it('capturePane(undefined, escapes)', async () => {
      await tmux.capturePane(S, undefined, true)
      expect(calls()).toEqual([legacyArgv(`tmux capture-pane -t =${S}: -p -e`)])
    })

    it('capturePane(0) — legacy omits -S for a falsy lines', async () => {
      await tmux.capturePane(S, 0)
      expect(calls()).toEqual([legacyArgv(`tmux capture-pane -t =${S}: -p`)])
    })

    it('pasteText', async () => {
      await tmux.pasteText(S, 'hello "x" $HOME `id`\nline2')
      const [, , , bufName, tmpFile] = calls()[0]
      expect(calls()).toEqual([
        legacyArgv(`tmux load-buffer -b "${bufName}" "${tmpFile}"`),
        legacyArgv(`tmux paste-buffer -b "${bufName}" -d -t =${S}:`),
      ])
      expect(bufName).toMatch(/^ist-\d+-\d+-\d+$/)
    })

    it('pasteTextBracketed — EXCEPTION (owner-approved): backend order, -p first', async () => {
      // Legacy send-retry emitted `paste-buffer -b B -d -p -t =S:`; the backend uses basic's order
      // `-p -b B -d -t =S:`. Same flags, same tmux behavior — the golden follows the backend order.
      await tmux.pasteTextBracketed(S, 'a\nb')
      const [, , , bufName, tmpFile] = calls()[0]
      expect(calls()).toEqual([
        legacyArgv(`tmux load-buffer -b "${bufName}" "${tmpFile}"`),
        legacyArgv(`tmux paste-buffer -p -b "${bufName}" -d -t =${S}:`),
      ])
    })

    it('paneInfo — EXCEPTION (owner-approved): getSessionInfo argv, 4 fields', async () => {
      await tmux.paneInfo(S)
      expect(calls()).toEqual([
        legacyArgv(`tmux display-message -p -t =${S}: '#{session_name}\t#{session_created}\t#{pane_pid}\t#{pane_current_command}'`),
      ])
    })

    it('sendEnter', async () => {
      await tmux.sendEnter(S)
      expect(calls()).toEqual([legacyArgv(`tmux send-keys -t =${S}: Enter`)])
    })

    it('sendEscape', async () => {
      await tmux.sendEscape(S)
      expect(calls()).toEqual([legacyArgv(`tmux send-keys -t =${S}: Escape`)])
    })
  })

  it('every call runs the tmux binary through runArgv (no shell)', async () => {
    await tmux.hasSession('w')
    await tmux.capturePane('w', 5, true)
    await tmux.pasteText('w', 'x')
    await tmux.sendEnter('w')
    expect(runArgv.mock.calls.every(([file]) => file === 'tmux')).toBe(true)
  })
})

describe('paneInfo parsing parity with the legacy parser (created, current_command)', () => {
  // Verbatim parse step of ≤0.5.0 paneInfo, fed the 2-field stdout legacy asked tmux for.
  function legacyParse(stdout: string) {
    const [created, cmd] = stdout.trim().split('\t')
    const n = Number(created)
    return { sessionCreatedMs: Number.isFinite(n) && n > 0 ? n * 1000 : null, paneCommand: cmd || null }
  }
  const CASES: Array<[string, string, string]> = [
    ['normal', '1793345218', 'claude'],
    ['node', '1700000000', 'node'],
    ['cmd with space', '1700000000', 'my cmd'],
    ['empty cmd', '1700000000', ''],
    ['created 0', '0', 'bash'],
    ['created garbage', 'abc', 'bash'],
  ]
  it.each(CASES)('%s', async (_n, created, cmd) => {
    runArgv.mockResolvedValueOnce({ stdout: `w\t${created}\t4242\t${cmd}\n`, stderr: '' })
    expect(await tmux.paneInfo('w')).toEqual(legacyParse(`${created}\t${cmd}\n`))
  })
  it('tmux failure → nulls (legacy: catch → nulls)', async () => {
    runArgv.mockRejectedValueOnce(new Error("can't find session: w"))
    expect(await tmux.paneInfo('w')).toEqual({ sessionCreatedMs: null, paneCommand: null })
  })
})

describe('capturePane: exactly the legacy argv, rejects like 0.4.1 (backend throwOnError)', () => {
  it('non-empty capture → exactly the legacy argv', async () => {
    runArgv.mockResolvedValueOnce({ stdout: 'hello\n', stderr: '' })
    expect(await tmux.capturePane('w', 5)).toBe('hello\n')
    expect(calls()).toEqual([legacyArgv('tmux capture-pane -t =w: -p -S -5')])
  })
  it('empty capture → "" with exactly the legacy argv (no has-session re-check any more)', async () => {
    runArgv.mockResolvedValueOnce({ stdout: '', stderr: '' })
    expect(await tmux.capturePane('w')).toBe('')
    expect(calls()).toEqual([legacyArgv('tmux capture-pane -t =w: -p')])
  })
  it('capture fails → rejects, no extra call', async () => {
    runArgv.mockRejectedValueOnce(Object.assign(new Error('Command failed'), { stderr: "can't find session: w", code: 1 }))
    await expect(tmux.capturePane('w', 50, true)).rejects.toThrow()
    expect(calls()).toEqual([legacyArgv('tmux capture-pane -t =w: -p -e -S -50')])
  })
})

describe('gate 4: shell syntax throws, $VAR is not expanded', () => {
  it.each(['x;id', 'x|id', '$(id)', '`id`', '$HOME', 'a b'])('send-retry rejects %j before the backend', async (s) => {
    await expect(tmux.hasSession(s)).rejects.toBeInstanceOf(UnsafeTmuxArgError)
    await expect(tmux.pasteText(s, 'x')).rejects.toBeInstanceOf(UnsafeTmuxArgError)
    expect(runArgv).not.toHaveBeenCalled()
  })

  // Defence in depth: the backend with send-retry's exact options, bypassing our validation.
  const b = new TmuxBackend({ prefix: '', exactMatch: true, quoteTarget: false, hasSessionRedirect: false, exec: { runArgv } })

  it.each(['x;id', 'x|id', 'x$(id)'])('backend (send-retry options) throws on %j target, runs nothing', async (s) => {
    await expect(b.sendKeys({ session: s }, 'Enter', { asKeyName: true })).rejects.toBeInstanceOf(ShellSyntaxError)
    expect(runArgv).not.toHaveBeenCalled()
  })

  it('backend delivers $VAR literally (no expansion)', async () => {
    await b.sendKeys({ session: '$HOME' }, 'Enter', { asKeyName: true })
    expect(calls()).toEqual([['tmux', 'send-keys', '-t', '=$HOME:', 'Enter']])
  })

  it('message text never touches argv (load-buffer from a file)', async () => {
    await tmux.pasteText('w', '$(touch /tmp/pwn); `id` | $HOME')
    expect(calls().flat().join(' ')).not.toMatch(/pwn|\$HOME|`id`/)
  })
})
