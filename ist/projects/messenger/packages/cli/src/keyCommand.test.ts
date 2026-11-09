import { describe, it, expect, vi, afterEach, afterAll, beforeAll } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { randomBytes } from 'crypto'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  classifyToken,
  parseKeyArgs,
  planExpect,
  findFocusLine,
  findOptionLine,
  findOptionLines,
  checkExpect,
  runKeys,
  DEPRECATION_WARNING,
  EXIT_EXPECT_MISMATCH,
  KEY_USAGE,
  tmuxKeyDeps,
  type KeyDeps,
} from './keyCommand.js'
import { WIN_TRUST_NO, WIN_TRUST_YES, WIN_NUMBERED, WIN_TRANSCRIPT_PROMPT } from './screens.test.fixture.js'
import { approveGuarded, checkApproveAllowed, EXIT_NO_DIALOG, EXIT_REJECTED_WAITING } from './sendGuard.js'

afterEach(() => vi.restoreAllMocks())

const toks = (...xs: string[]) => xs.map(classifyToken)

const CLAUDE_DIALOG = `
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for this command
   3. No, and tell Claude what to do differently (esc)
`
const TRUST_DIALOG = `
│ Do you trust the files in this folder?   │
│                                          │
│ ❯ No, exit                               │
│   Yes, I trust this folder               │
`
const TRUST_DIALOG_MOVED = TRUST_DIALOG.replace('❯ No, exit  ', '  No, exit  ').replace('  Yes, I trust', '❯ Yes, I trust')
const CODEX_DIALOG = `
  Allow command?
  › 1. Yes, proceed (y)
    2. No, and tell Codex what to do differently (esc)
`

describe('classifyToken', () => {
  it.each([
    ['Up', 'Up'], ['Down', 'Down'], ['Left', 'Left'], ['Right', 'Right'],
    ['Enter', 'Enter'], ['Escape', 'Escape'], ['Tab', 'Tab'], ['BSpace', 'BSpace'],
    ['Space', 'Space'], ['Home', 'Home'], ['End', 'End'], ['PageUp', 'PageUp'], ['PageDown', 'PageDown'],
    ['F5', 'F5'],
  ])('%s → key', (tok, canon) => {
    expect(classifyToken(tok)).toEqual({ kind: 'key', value: canon })
  })

  it('matches key names case-insensitively and canonicalizes', () => {
    expect(classifyToken('enter')).toEqual({ kind: 'key', value: 'Enter' })
    expect(classifyToken('ESCAPE')).toEqual({ kind: 'key', value: 'Escape' })
    expect(classifyToken('pagedown')).toEqual({ kind: 'key', value: 'PageDown' })
  })

  it('modifier forms: C-x, M-x, S-Up, C-M-x', () => {
    expect(classifyToken('C-c')).toEqual({ kind: 'key', value: 'C-c' })
    expect(classifyToken('c-c')).toEqual({ kind: 'key', value: 'C-c' })
    expect(classifyToken('M-x')).toEqual({ kind: 'key', value: 'M-x' })
    expect(classifyToken('S-up')).toEqual({ kind: 'key', value: 'S-Up' })
    expect(classifyToken('C-M-a')).toEqual({ kind: 'key', value: 'C-M-a' })
  })

  it('everything else is literal text', () => {
    for (const t of ['2', 'y', 'n', 'yes', 'C-', 'C-foo', 'Upward', 'hello world', '--x']) {
      expect(classifyToken(t)).toEqual({ kind: 'text', value: t })
    }
  })
})

describe('parseKeyArgs', () => {
  it('parses session + keys', () => {
    expect(parseKeyArgs(['w', 'Down', 'Enter'])).toEqual({ session: 'w', tokens: toks('Down', 'Enter'), force: false })
  })
  it('parses --expect and --force in any position', () => {
    expect(parseKeyArgs(['--force', 'w', '2', '--expect', 'Yes'])).toEqual({
      session: 'w', tokens: toks('2'), expect: 'Yes', force: true,
    })
  })
  it('requires at least one key', () => {
    expect(parseKeyArgs(['w'])).toEqual({ error: KEY_USAGE })
    expect(parseKeyArgs([])).toEqual({ error: KEY_USAGE })
  })
  it('rejects unknown options and empty --expect', () => {
    expect(parseKeyArgs(['w', 'Enter', '--enter'])).toHaveProperty('error')
    expect(parseKeyArgs(['w', 'Enter', '--expect'])).toHaveProperty('error')
    expect(parseKeyArgs(['w', 'Enter', '--expect', '  '])).toHaveProperty('error')
  })
  it("'--' ends options: later tokens are keys", () => {
    expect(parseKeyArgs(['w', '--', '--force'])).toMatchObject({ tokens: [{ kind: 'text', value: '--force' }], force: false })
  })
})

describe('planExpect', () => {
  it('checks the focused line before the first Enter', () => {
    expect(planExpect(toks('Down', 'Enter', 'Enter'))).toEqual({ index: 1, target: { type: 'focus' } })
  })
  it('trailing number without Enter → option line N before typing it', () => {
    expect(planExpect(toks('2'))).toEqual({ index: 0, target: { type: 'option', number: 2 } })
  })
  it('otherwise checks the focused line before the last key', () => {
    expect(planExpect(toks('y'))).toEqual({ index: 0, target: { type: 'focus' } })
    expect(planExpect(toks('Down', 'Space'))).toEqual({ index: 1, target: { type: 'focus' } })
  })
})

describe('screen parsing / matching', () => {
  it('finds the focused line in Claude Code, trust and codex dialogs', () => {
    expect(findFocusLine(CLAUDE_DIALOG)).toBe('❯ 1. Yes')
    expect(findFocusLine(TRUST_DIALOG)).toBe('❯ No, exit')
    expect(findFocusLine(TRUST_DIALOG_MOVED)).toBe('❯ Yes, I trust this folder')
    expect(findFocusLine(CODEX_DIALOG)).toBe('› 1. Yes, proceed (y)')
    expect(findFocusLine('no dialog here')).toBeUndefined()
  })
  it('finds option N', () => {
    expect(findOptionLine(CLAUDE_DIALOG, 2)).toBe("2. Yes, and don't ask again for this command")
    expect(findOptionLine(CLAUDE_DIALOG, 9)).toBeUndefined()
  })
  it('matches case-insensitively with collapsed whitespace', () => {
    expect(checkExpect(TRUST_DIALOG_MOVED, 'yes,  i TRUST', { type: 'focus' }).ok).toBe(true)
    expect(checkExpect(TRUST_DIALOG, 'Yes, I trust', { type: 'focus' })).toEqual({ ok: false, line: '❯ No, exit' })
    expect(checkExpect(CLAUDE_DIALOG, "don't ask again", { type: 'option', number: 2 }).ok).toBe(true)
    expect(checkExpect(CLAUDE_DIALOG, "don't ask again", { type: 'option', number: 1 }).ok).toBe(false)
  })
})

/** Fake terminal: records sent keys; screen() returns the current screen. */
function fakeDeps(screen: () => string) {
  const sent: string[] = []
  let now = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const deps: KeyDeps = {
    pressKey: vi.fn(async (k: string) => { sent.push(`key:${k}`) }),
    typeText: vi.fn(async (t: string) => { sent.push(`text:${t}`) }),
    capture: vi.fn(async () => screen()),
    sleep: vi.fn(async (ms: number) => { now += ms }),
  }
  return { deps, sent }
}

describe('runKeys', () => {
  it('sends keys in order: names as keys, others as literal text, no Enter added', async () => {
    const { deps, sent } = fakeDeps(() => '')
    expect(await runKeys(toks('Down', '2', 'y', 'Escape'), deps, 'w')).toEqual({ ok: true })
    expect(sent).toEqual(['key:Down', 'text:2', 'text:y', 'key:Escape'])
    expect(deps.capture).not.toHaveBeenCalled()
  })

  it('--expect match → Enter sent', async () => {
    let screen = TRUST_DIALOG
    const { deps, sent } = fakeDeps(() => screen)
    ;(deps.pressKey as ReturnType<typeof vi.fn>).mockImplementation(async (k: string) => {
      sent.push(`key:${k}`)
      if (k === 'Down') screen = TRUST_DIALOG_MOVED
    })
    expect(await runKeys(toks('Down', 'Enter'), deps, 'w', { expect: 'Yes, I trust' })).toEqual({ ok: true })
    expect(sent).toEqual(['key:Down', 'key:Enter'])
  })

  it('--expect polls until the redraw shows the expected line', async () => {
    let captures = 0
    const { deps, sent } = fakeDeps(() => (++captures < 4 ? TRUST_DIALOG : TRUST_DIALOG_MOVED))
    const r = await runKeys(toks('Down', 'Enter'), deps, 'w', { expect: 'Yes, I trust' })
    expect(r).toEqual({ ok: true })
    expect(captures).toBe(4)
    expect(sent).toEqual(['key:Down', 'key:Enter'])
  })

  it('--expect mismatch → Enter NOT sent, exit 8, focused line + choices reported', async () => {
    const { deps, sent } = fakeDeps(() => TRUST_DIALOG) // Down "didn't move"
    const r = await runKeys(toks('Down', 'Enter'), deps, 'w', { expect: 'Yes, I trust', expectTimeoutMs: 500 })
    expect(sent).toEqual(['key:Down'])
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.exitCode).toBe(EXIT_EXPECT_MISMATCH)
    const err = r.messages.join('\n')
    expect(err).toContain(`focused line does not contain "Yes, I trust"; not sent: Enter`)
    expect(err).toContain('Already sent: Down')
    expect(err).toContain('Focused: ❯ No, exit')
    expect(err).toContain('Yes, I trust this folder')
  })

  it('the trust-dialog incident: key 2 --expect on a menu without numbers sends nothing', async () => {
    const { deps, sent } = fakeDeps(() => TRUST_DIALOG)
    const r = await runKeys(toks('2'), deps, 'w', { expect: 'Yes', expectTimeoutMs: 200 })
    expect(sent).toEqual([])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.messages.join('\n')).toContain('Option 2: (not found)')
  })

  it('number + --expect checks option N, not the focused line', async () => {
    const { deps, sent } = fakeDeps(() => CLAUDE_DIALOG)
    expect(await runKeys(toks('2'), deps, 'w', { expect: "don't ask again" })).toEqual({ ok: true })
    expect(sent).toEqual(['text:2'])
  })

  it('codex: y --expect checks the focused line', async () => {
    const { deps, sent } = fakeDeps(() => CODEX_DIALOG)
    expect(await runKeys(toks('y'), deps, 'w', { expect: 'Yes, proceed' })).toEqual({ ok: true })
    expect(sent).toEqual(['text:y'])
  })

  it('keys after the first Enter are sent without re-checking', async () => {
    const { deps, sent } = fakeDeps(() => CLAUDE_DIALOG)
    await runKeys(toks('Enter', 'Enter'), deps, 'w', { expect: 'Yes' })
    expect(sent).toEqual(['key:Enter', 'key:Enter'])
  })
})

describe('NO_DIALOG guard for key', () => {
  const session = { name: 'worker', tmuxSession: 'ist--worker' }
  const closed = () => vi.fn().mockResolvedValue({ waiting: false, source: 'screen' })

  it('no dialog → nothing sent, exit 7, message says "send keys"', async () => {
    const send = vi.fn()
    const r = await approveGuarded('worker', session, closed(), send, { verb: 'send keys' })
    expect(send).not.toHaveBeenCalled()
    expect(r.exitCode).toBe(EXIT_NO_DIALOG)
    expect(r.messages[0]).toMatch(/^Cannot send keys: no open permission\/selection dialog/)
  })

  it('--force bypasses the guard', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const check = closed()
    await approveGuarded('worker', session, check, send, { force: true, verb: 'send keys' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(check).not.toHaveBeenCalled()
  })

  it('approve wording is unchanged by default', async () => {
    const r = await checkApproveAllowed('worker', session, closed())
    expect(r.messages[0]).toMatch(/^Cannot approve: /)
  })
})

describe('exit codes', () => {
  it('EXPECT_MISMATCH is 8, distinct from 1/5/6/7', () => {
    expect(EXIT_EXPECT_MISMATCH).toBe(8)
    expect([1, EXIT_REJECTED_WAITING, 6, EXIT_NO_DIALOG]).not.toContain(EXIT_EXPECT_MISMATCH)
  })
})

describe('DEPRECATION_WARNING', () => {
  it('points approve / approve-key users to key', () => {
    for (const cmd of ['approve', 'approve-key'] as const) {
      const w = DEPRECATION_WARNING(cmd)
      expect(w).toContain(`imessenger ${cmd}\` is deprecated`)
      expect(w).toContain('use `imessenger key')
    }
  })
})

// ── tmuxKeyDeps: trailing ';' (tmux eats a ';' that ends an argv element) ──

describe('tmuxKeyDeps typeText argv', () => {
  const T = '=sess:'
  async function argvFor(text: string): Promise<string[][]> {
    const calls: string[][] = []
    await tmuxKeyDeps('sess', async (args) => { calls.push(args); return '' }).typeText(text)
    return calls
  }

  it("'a;' → body via -l, ';' as -H 3b", async () => {
    expect(await argvFor('a;')).toEqual([
      ['send-keys', '-t', T, '-l', '--', 'a'],
      ['send-keys', '-t', T, '-H', '3b'],
    ])
  })
  it("'b;;' → every trailing ';' as 3b", async () => {
    expect(await argvFor('b;;')).toEqual([
      ['send-keys', '-t', T, '-l', '--', 'b'],
      ['send-keys', '-t', T, '-H', '3b', '3b'],
    ])
  })
  it("';' only → no -l call", async () => {
    expect(await argvFor(';')).toEqual([['send-keys', '-t', T, '-H', '3b']])
  })
  it("'e\\;' → '\\' stays in the -l body, ';' as 3b", async () => {
    expect(await argvFor('e\\;')).toEqual([
      ['send-keys', '-t', T, '-l', '--', 'e\\'],
      ['send-keys', '-t', T, '-H', '3b'],
    ])
  })
  it("'c;d' (inner ';') unchanged", async () => {
    expect(await argvFor('c;d')).toEqual([['send-keys', '-t', T, '-l', '--', 'c;d']])
  })
  it('plain text unchanged (argv byte-identical)', async () => {
    expect(await argvFor('hello world')).toEqual([['send-keys', '-t', T, '-l', '--', 'hello world']])
  })
  it('pressKey unchanged', async () => {
    const calls: string[][] = []
    await tmuxKeyDeps('sess', async (args) => { calls.push(args); return '' }).pressKey('Enter')
    expect(calls).toEqual([['send-keys', '-t', T, 'Enter']])
  })
})

// Real tmux on an ISOLATED server only (no traffic to the user's real server):
//  - process.env itself is isolated for the whole block (TMUX removed, TMUX_TMPDIR = a fresh
//    mkdtemp dir), so even code that ignores the injected runner and spawns a bare `tmux` lands
//    on a server inside that dir, never on the real one;
//  - the runner also passes a per-run unique -L socket name;
//  - one holder session for the block; cleanup is kill-session only (never kill-server); rmSync touches only the mkdtemp path.
const hasTmux = (() => { try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true } catch { return false } })()

describe.skipIf(!hasTmux)('tmuxKeyDeps typeText on isolated real tmux', () => {
  const sock = `keytest-${process.pid}-${randomBytes(4).toString('hex')}`
  const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR }
  let dir = ''

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'imsg-keytest-'))
    delete process.env.TMUX
    process.env.TMUX_TMPDIR = dir
    // One holder session keeps the isolated server alive for the whole block: otherwise each
    // kill-session empties it, it exits, and the next new-session can race the dying server.
    run(['new-session', '-d', '-s', 'kt-hold', 'cat'])
  })
  afterAll(() => {
    try { run(['kill-session', '-t', '=kt-hold']) } catch { /* already gone */ }
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    // Delete only the directory mkdtemp created for this block.
    if (dir && dir.startsWith(join(tmpdir(), 'imsg-keytest-'))) rmSync(dir, { recursive: true, force: true })
  })

  /** Refuse to run tmux unless process.env is isolated. */
  const assertIsolated = () => {
    if (process.env.TMUX !== undefined || !dir || process.env.TMUX_TMPDIR !== dir) {
      throw new Error('real-tmux test: process.env not isolated (TMUX set or TMUX_TMPDIR not the mkdtemp dir)')
    }
  }
  const run = (args: string[]) => {
    assertIsolated()
    return execFileSync('tmux', ['-L', sock, ...args], { env: process.env, encoding: 'utf8' })
  }
  const runner = async (args: string[]) => run(args)

  const cases = ['a;', 'b;;', ';', 'e\;', 'c;d', 'hello world']
  for (const [i, text] of cases.entries()) {
    it(`types ${JSON.stringify(text)} exactly`, async () => {
      const s = `kt${i}`
      run(['new-session', '-d', '-s', s, '-x', '80', '-y', '5', 'cat'])
      try {
        const deps = tmuxKeyDeps(s, runner)
        await deps.typeText(text)
        await deps.typeText('|END')
        let screen = ''
        for (let k = 0; k < 100 && !screen.includes('|END'); k++) {
          await new Promise((r) => setTimeout(r, 50))
          screen = await deps.capture()
        }
        expect(screen.split('\n')[0]).toBe(`${text}|END`)
      } finally {
        run(['kill-session', '-t', `=${s}`])
      }
    }, 15000)
  }
})

describe("Windows '>' cursor inside the dialog (win-dev Surface F-a, M6)", () => {
  it('folder-trust (unnumbered): focused line found; Down Enter --expect "Yes, I trust" sends Enter', async () => {
    expect(findFocusLine(WIN_TRUST_NO)).toBe('> No, exit')
    expect(findFocusLine(WIN_TRUST_YES)).toBe('> Yes, I trust this folder')
    let screen = WIN_TRUST_NO
    const { deps, sent } = fakeDeps(() => screen)
    ;(deps.pressKey as ReturnType<typeof vi.fn>).mockImplementation(async (k: string) => {
      sent.push(`key:${k}`)
      if (k === 'Down') screen = WIN_TRUST_YES
    })
    expect(await runKeys(toks('Down', 'Enter'), deps, 'w', { expect: 'Yes, I trust' })).toEqual({ ok: true })
    expect(sent).toEqual(['key:Down', 'key:Enter'])
  })

  it('mismatch after Down: Enter held, "Already sent: Down" in the output and alreadySent in the result', async () => {
    const { deps, sent } = fakeDeps(() => WIN_TRUST_NO)
    const r = await runKeys(toks('Down', 'Enter'), deps, 'w', { expect: 'Yes, I trust', expectTimeoutMs: 300 })
    expect(sent).toEqual(['key:Down'])
    expect(r).toMatchObject({ ok: false, reason: 'expect-mismatch', alreadySent: ['Down'] })
    if (r.ok) return
    expect(r.messages.join('\n')).toContain('Already sent: Down')
    expect(r.messages.join('\n')).toContain('Focused: > No, exit')
  })

  it('numbered "> 1. Yes": focus + option N found', () => {
    expect(findFocusLine(WIN_NUMBERED)).toBe('> 1. Yes')
    expect(findOptionLine(WIN_NUMBERED, 2)).toBe('2. No')
    expect(checkExpect(WIN_NUMBERED, 'No', { type: 'option', number: 2 }).ok).toBe(true)
  })

  it('a transcript "> 1. fix it" prompt line is never a focus / option line', () => {
    expect(findFocusLine(WIN_TRANSCRIPT_PROMPT)).toBeUndefined()
    expect(findOptionLines(WIN_TRANSCRIPT_PROMPT)).toEqual([])
  })

  it('Linux ❯ screens are judged as before (the > fallback is not consulted)', () => {
    expect(findFocusLine(TRUST_DIALOG_MOVED)).toMatch(/^❯/)
  })
})
