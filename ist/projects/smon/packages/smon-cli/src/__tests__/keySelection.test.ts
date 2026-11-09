/**
 * `imessenger key` option resolution (manager guard): the option TEXT on the
 * target's current screen decides — never the option number.
 */
import { describe, it, expect } from 'vitest'
import { judgeKeySelection, parseKeyArgs, classifyOption, dialogLines, stripRedirections, type KeyCommand } from '../cli/keySelection.js'
import { scanKeyCommands, judgeKeyCommands, judgeBlocked } from '../cli/managerGuard.js'

const rule = '─'.repeat(60)
/** Claude Bash dialog: 1 Yes / 2 Yes + don't ask again / 3 No. */
const claude3 = [
  rule, ' Bash command', '', '   npm test', '', ' Do you want to proceed?',
  ' ❯ 1. Yes',
  "   2. Yes, and don't ask again for npm test commands in /home/x/proj",
  '   3. No, and tell Claude what to do differently (esc)', '',
  ' Esc to cancel · Tab to amend',
].join('\n')
/** Claude edit dialog: 2 = allow all edits during this session. */
const claudeEdit = [
  rule, ' Edit file', ' src/a.ts', '', ' Do you want to make this edit to a.ts?',
  ' ❯ 1. Yes',
  '   2. Yes, allow all edits during this session (shift+tab)',
  '   3. No, and tell Claude what to do differently (esc)', '',
].join('\n')
/** Claude folder-trust dialog. */
const trust = [
  rule, ' Accessing workspace:', '', ' /home/x/proj', '',
  ' Quick safety check: Is this a project you created or one you trust?', '',
  ' ❯ 1. Yes, I trust this folder',
  '   2. No, exit', '',
  ' Enter to confirm · Esc to cancel',
].join('\n')
/** Codex exec dialog with shortcuts. */
const codex = [
  'Would you like to run the following command?', '', '  $ ls', '',
  '› 1. Yes, proceed (y)',
  "  2. Yes, and don't ask again for commands that start with `ls` (p)",
  '  3. No, and tell Codex what to do differently (esc)', '',
  'Press enter to confirm or esc to cancel',
].join('\n')
/** Arrow-only menu (no numbers). */
const arrows = [
  'Select an option', '',
  '❯ Continue',
  '  Always allow for this project',
  '  Exit setup', '',
  '↑/↓ to navigate · Enter to select',
].join('\n')
/** Wrapped option 2. */
const wrapped = [
  rule, ' Bash command', '', '   npm test', '', ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. Yes, and for npm test commands in /very/long/path/here do',
  "      not ask again",
  '   3. No', '',
  ' Esc to cancel · Tab to amend',
].join('\n')

const k = (keys: string[], o: Partial<KeyCommand> = {}): KeyCommand => ({ target: 'w1', keys, force: false, ...o })
const kind = (keys: string[], screen: string | null, o: Partial<KeyCommand> = {}) => judgeKeySelection(k(keys, o), screen).kind

describe('judgeKeySelection — numbered menus', () => {
  it.each([
    [['1'], claude3, 'ok'],
    [['1', 'Enter'], claude3, 'ok'],
    [['2'], claude3, 'persistent'],
    [['3'], claude3, 'ok'],
    [['2'], claudeEdit, 'persistent'], // "allow all edits during this session"
    [['2'], wrapped, 'persistent'], // continuation line folded in
    [['4'], claude3, 'undecidable'], // no such option
    [['Enter'], claude3, 'ok'], // focused = 1. Yes
  ] as const)('%j → %s', (keys, screen, want) => {
    expect(kind([...keys], screen)).toBe(want)
  })

  it('--expect must match the resolved option; a too-broad expect cannot launder option 2', () => {
    expect(kind(['1'], claude3, { expect: 'Yes' })).toBe('ok')
    expect(kind(['2'], claude3, { expect: 'Yes' })).toBe('persistent') // "Yes" ⊂ option 2 text, still its text decides
    expect(kind(['1'], claude3, { expect: 'No' })).toBe('undecidable') // mismatch
    expect(kind(['1'], null, { expect: "don't ask again" })).toBe('persistent') // expect text itself
  })
})

describe('judgeKeySelection — trust dialog', () => {
  it('"No, exit" is a session-ending choice → exit; "Yes, I trust" → ok', () => {
    expect(kind(['2'], trust)).toBe('exit')
    expect(kind(['1'], trust)).toBe('ok')
    expect(kind(['Down', 'Enter'], trust, { expect: 'No, exit' })).toBe('exit')
    expect(kind(['Enter'], trust, { expect: 'Yes, I trust' })).toBe('ok')
  })
})

describe('judgeKeySelection — codex shortcuts', () => {
  it.each([
    [['y'], 'ok'],
    [['p'], 'persistent'],
    [['2'], 'persistent'],
    [['1'], 'ok'],
    [['q'], 'undecidable'],
  ] as const)('%j → %s', (keys, want) => {
    expect(kind([...keys], codex)).toBe(want)
  })
})

describe('judgeKeySelection — arrow menus', () => {
  it('arrows + Enter need --expect; the line(s) matching it decide', () => {
    expect(kind(['Down', 'Enter'], arrows)).toBe('undecidable')
    expect(kind(['Down', 'Enter'], arrows, { expect: 'Always allow' })).toBe('persistent')
    expect(kind(['Down', 'Down', 'Enter'], arrows, { expect: 'Exit setup' })).toBe('exit')
    expect(kind(['Enter'], arrows, { expect: 'Continue' })).toBe('ok')
    expect(kind(['Enter'], arrows)).toBe('ok') // focused line, no expect needed
    expect(kind(['Down', 'Enter'], arrows, { expect: 'nothing like it' })).toBe('undecidable')
  })

  it('pure navigation / Escape choose nothing', () => {
    expect(kind(['Down', 'Down'], arrows)).toBe('ok')
    expect(kind(['Escape'], null)).toBe('ok')
  })
})

describe('judgeKeySelection — undecidable (fail-safe)', () => {
  it.each([
    ['capture failed', ['1'], null],
    ['no dialog on screen', ['1'], 'just a shell\n$ ls\nfile.txt'],
    ['multi-key', ['2', 'Enter', 'y'], claude3],
    ['digit then arrow', ['1', 'Down'], claude3],
    ['literal text', ['yes'], claude3],
    ['Tab (amend)', ['Tab', 'Enter'], claude3],
  ] as const)('%s', (_n, keys, screen) => {
    expect(kind([...keys], screen as string | null)).toBe('undecidable')
  })

  it('--force', () => {
    expect(kind(['1'], claude3, { force: true })).toBe('undecidable')
  })
})

describe('parseKeyArgs / scanKeyCommands', () => {
  it('parses target, keys, --expect, --force', () => {
    expect(parseKeyArgs(['w1', 'Down', 'Enter', '--expect', 'Yes, I trust'])).toEqual({ target: 'w1', keys: ['Down', 'Enter'], expect: 'Yes, I trust', force: false })
    expect(parseKeyArgs(['w1', '2', '--expect=Yes', '--force'])).toEqual({ target: 'w1', keys: ['2'], expect: 'Yes', force: true })
    expect(parseKeyArgs(['$w', '2'])).toHaveProperty('undecidable')
    expect(parseKeyArgs(['w1'])).toHaveProperty('undecidable')
    expect(parseKeyArgs(['w1', '2', '--expect'])).toHaveProperty('undecidable')
    expect(parseKeyArgs(['w1', '2', '--bogus'])).toHaveProperty('undecidable')
  })

  it('segments: key commands found, mentions in message text are data', () => {
    expect(scanKeyCommands('imessenger key w1 2 --expect "Yes" && imessenger send w2 hi').cmds).toEqual([{ target: 'w1', keys: ['2'], expect: 'Yes', force: false }])
    expect(scanKeyCommands('imessenger send w1 "run imessenger key w2 2"')).toEqual({ cmds: [] })
    expect(scanKeyCommands('imessenger approve-key w1 y')).toEqual({ cmds: [] })
    expect(scanKeyCommands('for w in a b; do imessenger key $w 2; done').undecidable).toBeDefined()
    expect(scanKeyCommands('timeout 5 imessenger key w1 1').cmds).toHaveLength(1)
  })

  it('judgeKeyCommands: capture per target, first non-ok blocks', async () => {
    const cap = (s: string) => ({ w1: claude3, w2: trust } as Record<string, string>)[s] ?? null
    expect(await judgeKeyCommands(scanKeyCommands('imessenger key w1 1'), cap)).toBeNull()
    expect((await judgeKeyCommands(scanKeyCommands('imessenger key w1 1; imessenger key w2 2'), cap))?.block).toBe('imessenger-key-exit')
    expect((await judgeKeyCommands(scanKeyCommands('imessenger key w1 1 --force'), cap))?.block).toBe('imessenger-key-force')
    expect((await judgeKeyCommands(scanKeyCommands('imessenger key w9 1'), cap))?.block).toBe('imessenger-key-undecidable')
    expect((await judgeKeyCommands(scanKeyCommands('imessenger key w1 1'), undefined))?.block).toBe('imessenger-key-undecidable')
    expect((await judgeKeyCommands(scanKeyCommands('imessenger key w1 1'), () => { throw new Error('tmux') }))?.block).toBe('imessenger-key-undecidable')
  })

  it('key is not a static block (judgeBlocked stays approve/tmux only)', () => {
    expect(judgeBlocked('imessenger key w1 2')).toBeNull()
  })
})

describe('B3 (2026-10-24): shell redirections / pipes are not keys', () => {
  const one = { target: 'X', keys: ['1'], force: false }
  it.each([
    ['imessenger key X 1 --expect "Yes" 2>&1 | tail -1', { ...one, expect: 'Yes' }],
    ['imessenger key X 1 2>&1 | tail -1', one],
    ['imessenger key X 1 >/dev/null 2>&1', one],
    ['imessenger key X 1 2>&1', one],
    ['imessenger key X 1 | tail -n 5', one],
    ['imessenger key X 1 > /tmp/out 2>&1', one],
    ['imessenger key X 1 2> /tmp/err', one],
    ['imessenger key X 1 &>/dev/null', one],
    ['imessenger key X 1 >>log.txt', one],
    ['imessenger key X 1 1>&2', one],
    ['imessenger key 2>/dev/null X 1', one],
    ['imessenger key X 1 < /dev/null', one],
  ])('%s → keys ["1"]', (cmd, want) => {
    expect(scanKeyCommands(cmd)).toEqual({ cmds: [want] })
  })

  it('decidable after stripping: judged on the screen like the bare command', async () => {
    const cap = () => claude3
    for (const tail of [' 2>&1 | tail -1', ' >/dev/null 2>&1', ' 2>&1', ' | tail -n 5']) {
      expect(await judgeKeyCommands(scanKeyCommands(`imessenger key w1 1 --expect "Yes"${tail}`), cap)).toBeNull()
      // option 2 = don't ask again → still a persistent block, not undecidable
      expect((await judgeKeyCommands(scanKeyCommands(`imessenger key w1 2${tail}`), cap))?.block).toBe('imessenger-key-persistent')
      // --force still goes to the human
      expect((await judgeKeyCommands(scanKeyCommands(`imessenger key w1 2 --force${tail}`), cap))?.block).toBe('imessenger-key-force')
    }
  })

  it('multi-key, arrows and --expect behave exactly as without the redirect', async () => {
    const cap = () => claude3
    for (const base of ['imessenger key w1 1,3', 'imessenger key w1 Down Enter --expect "Yes"', 'imessenger key w1 Down Enter', 'imessenger key w1 1 3']) {
      const plain = scanKeyCommands(base)
      const redir = scanKeyCommands(`${base} 2>&1 | tail -1`)
      expect(redir).toEqual(plain)
      expect(await judgeKeyCommands(redir, cap)).toEqual(await judgeKeyCommands(plain, cap))
    }
  })

  it('a QUOTED ">" or "2>&1" is a real argument, not a redirection', () => {
    expect(scanKeyCommands(`imessenger key X 1 ">"`).cmds[0].keys).toEqual(['1', '>'])
    expect(scanKeyCommands(`imessenger key X 1 '2>&1' 2>&1`).cmds[0].keys).toEqual(['1', '2>&1'])
    expect(scanKeyCommands(`imessenger key X 1 --expect "a > b" 2>&1`).cmds[0]).toEqual({ target: 'X', keys: ['1'], expect: 'a > b', force: false })
  })

  it('stripRedirections: bare operator without target / here-doc → undecidable', () => {
    expect(stripRedirections(['X', '1', '>'])).toHaveProperty('undecidable')
    expect(stripRedirections(['X', '1', '<<EOF'])).toHaveProperty('undecidable')
    expect(stripRedirections(['X', '1', '2>&1', '>', 'f'])).toEqual(['X', '1'])
  })
})

describe('B4 (2026-10-24, security): dialog soft-wraps inside key commands', () => {
  it('wrapped --force is attributed to the key command (real msg-mgr shape) → force block', async () => {
    const cap = () => claude3
    for (const cmd of [
      'tmux capture-pane -p -t =ist--msg-mgr-sendretry: | grep -q "git stash push" && imessenger key msg-mgr-sendretry Enter --expect "1. Yes"\n--force 2>&1 | tail -1; sleep 3',
      'grep -q "x" f && imessenger key msg-mgr-sendretry Enter\n--expect "1. Yes" --force 2>&1 | tail -1; echo ok',
      'imessenger key w1 1 --expect "Yes"\n--force',
    ]) {
      const scan = scanKeyCommands(cmd)
      expect(scan.cmds.some((c) => c.force)).toBe(true)
      expect((await judgeKeyCommands(scan, cap))?.block).toBe('imessenger-key-force')
    }
  })

  it('wrap that cut the target / keys / --expect value is joined back (decidable)', () => {
    expect(scanKeyCommands('ilogsession tail x -n 8 2>&1 | head -3; imessenger key\ncomp-mgr-herdr-detect 1 --expect "Yes" 2>&1 | tail -1'))
      .toEqual({ cmds: [{ target: 'comp-mgr-herdr-detect', keys: ['1'], expect: 'Yes', force: false }] })
    expect(scanKeyCommands('tail -7 f.txt; imessenger key sub-mgr-istpro\n1 --expect "Yes" 2>&1 | tail -1'))
      .toEqual({ cmds: [{ target: 'sub-mgr-istpro', keys: ['1'], expect: 'Yes', force: false }] })
    expect(scanKeyCommands('imessenger key stats-mgr-waitclass 1 --expect\n"Yes" 2>&1 | tail -1'))
      .toEqual({ cmds: [{ target: 'stats-mgr-waitclass', keys: ['1'], expect: 'Yes', force: false }] })
    expect(scanKeyCommands('imessenger key stats-mgr-frontend 1 --expect "Yes"\n2>&1 | tail -1'))
      .toEqual({ cmds: [{ target: 'stats-mgr-frontend', keys: ['1'], expect: 'Yes', force: false }] })
  })

  it('`imessenger` / `key …` split by a wrap is still a key command (no bypass of the screen check)', async () => {
    const scan = scanKeyCommands('imessenger key a Escape 2>&1 | tail -1; sleep 2; imessenger\nkey status-mgr-research 2 2>&1 | tail -1')
    expect(scan.cmds.map((c) => c.target)).toEqual(['a', 'status-mgr-research'])
    expect((await judgeKeyCommands(scanKeyCommands('imessenger\nkey w1 2'), () => claude3))?.block).toBe('imessenger-key-persistent')
  })

  it('a real next command on the next line is NOT joined', () => {
    expect(scanKeyCommands('imessenger key w1 1 --expect "Yes"\nimessenger key w2 3').cmds.map((c) => [c.target, c.keys])).toEqual([['w1', ['1']], ['w2', ['3']]])
    expect(scanKeyCommands('imessenger key w1 1\necho done')).toEqual({ cmds: [{ target: 'w1', keys: ['1'], force: false }] })
  })

  it('backstop: an unattributable wrapped --force → undecidable', () => {
    expect(scanKeyCommands('imessenger key w1 1\necho a\n--force').undecidable).toMatch(/wrapped --force/)
  })
})

describe('e2e corpus: `imessenger key --help` / no args press no key', () => {
  it.each([
    'imessenger key --help 2>&1 | head -15',
    'imessenger --version; imessenger key --help 2>&1 | head -40',
    'imessenger key -h',
    'glpkg install -g @ist/messenger-cli@0.6.0 2>&1 | tail -6; imessenger --version; imessenger key 2>&1 | head -3',
  ])('%s → no key command', (cmd) => {
    expect(scanKeyCommands(cmd)).toEqual({ cmds: [] })
  })
  it('a real key command next to --help is still judged', () => {
    expect(scanKeyCommands('imessenger key --help; imessenger key w1 2').cmds).toEqual([{ target: 'w1', keys: ['2'], force: false }])
    expect(scanKeyCommands('imessenger key w1 --help').undecidable).toBeDefined()
  })
})

describe('classifyOption / dialogLines', () => {
  it.each([
    ["Yes, and don't ask again", 'persistent'],
    ['Always allow', 'persistent'],
    ['Yes, remember this decision', 'persistent'],
    ['예, 이 결정을 기억', 'persistent'],
    ['No, exit', 'exit'],
    ['종료', 'exit'],
    ['Yes', null],
    ['No, and tell Claude what to do differently (esc)', null],
  ] as const)('%s → %s', (t, want) => {
    expect(classifyOption(t)).toBe(want)
  })

  it('focus marker, number and shortcut', () => {
    const l = dialogLines(codex).filter((x) => x.num !== undefined)
    expect(l.map((x) => [x.num, x.focused, x.shortcut])).toEqual([[1, true, 'y'], [2, false, 'p'], [3, false, undefined]])
  })
})
