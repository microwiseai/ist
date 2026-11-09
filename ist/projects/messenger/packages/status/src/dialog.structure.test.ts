/**
 * Locating the dialog by structure (v0.5.3, QA 2026-11-06). Fixtures are real screens, see
 * __fixtures__/linux-2.1.318/SOURCE.md and __fixtures__/other-cli/SOURCE.md. A test that builds or
 * edits its input says "constructed" in its name.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { detectDialog } from './screen'
import { parseDialog } from './dialog'
import { dialogFingerprint } from './fingerprint'

const fixture = (n: string) => readFileSync(join(__dirname, '__fixtures__', n), 'utf-8')
const qa = (n: string) => fixture(`linux-2.1.318/qa-1106/${n}.txt`)

const RULE = '─'.repeat(80)
const DASH = '╌'.repeat(80)
const FOOT = ['', ' Esc to cancel · Tab to amend']
const OPTS = [' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ...FOOT]
const framed = (...content: string[]) => [RULE, ' Bash command', DASH, ...content, DASH, ...OPTS].join('\n')

describe('a rule inside the command', () => {
  const [A, B] = [qa('60-rule-a'), qa('61-rule-b')]

  it('commands differing above the rule have different values', () => {
    expect(dialogFingerprint(A)).not.toBe(dialogFingerprint(B))
  })

  it('parseDialog reads the whole command and the heading', () => {
    const d = parseDialog(A)!
    expect(d.command).toBe("rm -f /nonexistent/AAA\ncat <<'E'\n────────────────────\nE")
    expect(d.kind).toBe('command')
    expect(d.title).toMatch(/^Bash command \/ /)
    expect(parseDialog(B)!.command).toMatch(/^rm -f \/nonexistent\/BBB\n/)
  })

  it('constructed: an unframed full-width rule in the content does not cut it', () => {
    const pane = (first: string) => framed(` ${first}`, RULE, ' echo ok')
    expect(dialogFingerprint(pane('rm -rf /a'))).not.toBe(dialogFingerprint(pane('ls /a')))
    expect(parseDialog(pane('rm -rf /a'))).toMatchObject({ title: 'Bash command', command: `rm -rf /a\n${RULE.trim()}\necho ok` })
  })

  it('constructed: a dashed line in the content does not end the frame, gutter or not', () => {
    for (const line of [` │ ${'╌'.repeat(20)}`, DASH]) {
      const pane = (first: string) => framed(` ${first}`, line, ' echo ok')
      expect(dialogFingerprint(pane('rm -rf /a')), line).not.toBe(dialogFingerprint(pane('ls /a')))
      expect(parseDialog(pane('rm -rf /a'))!.command, line).toContain('rm -rf /a')
    }
  })

  it('constructed: two commands differing only in a dashed gutter line differ', () => {
    const pane = (n: number) => framed(' │ echo a', ` │ ${'╌'.repeat(n)}`, ' │ echo b')
    expect(dialogFingerprint(pane(20))).not.toBe(dialogFingerprint(pane(30)))
  })
})

describe('a command longer than 20 lines', () => {
  const [A, B] = [qa('70-long-a'), qa('71-long-b')]

  it('commands differing only in the first line have different values', () => {
    expect(dialogFingerprint(A)).not.toBe(dialogFingerprint(B))
  })

  it('parseDialog gives the first line and the heading', () => {
    expect(parseDialog(A)!.command).toMatch(/^rm -f \/nonexistent\/TOPA\necho l2\n/)
    expect(parseDialog(A)!.title).toMatch(/^Bash command \/ /)
  })

  it('constructed: longer than the 40-line tail, the first line still counts', () => {
    const body = Array.from({ length: 60 }, (_, i) => ` │ echo l${i}`)
    const pane = (first: string) => framed(` │ ${first}`, ...body)
    expect(dialogFingerprint(pane('rm -rf /a'))).not.toBe(dialogFingerprint(pane('ls /a')))
    expect(parseDialog(pane('rm -rf /a'))).toMatchObject({ title: 'Bash command' })
    expect(parseDialog(pane('rm -rf /a'))!.command).toMatch(/^rm -rf \/a\n/)
  })

  it('constructed from a real screen: frame top above the pane, every visible line counts', () => {
    const real = fixture('2026-10-30/dialog-win-dev-e2e.txt')
    const first = real.split('\n').find((l) => l.includes('│'))!
    expect(real.split('\n').indexOf(first)).toBeLessThan(5)
    expect(dialogFingerprint(real.replace(first, ' │ rm -rf /other'))).not.toBe(dialogFingerprint(real))
  })

  it('constructed: frame top above the pane, a rule in the visible content does not cut it', () => {
    const pane = (first: string) => [` │ ${first}`, ` │ ${RULE}`, ' │ echo ok', DASH, ...OPTS].join('\n')
    expect(dialogFingerprint(pane('rm -rf /a'))).not.toBe(dialogFingerprint(pane('ls /a')))
    expect(parseDialog(pane('rm -rf /a'))!.command).toMatch(/^rm -rf \/a\n/)
  })
})

describe('focus across a rule between options (AskUserQuestion)', () => {
  const [F1, F4] = [qa('50-ask-f1'), qa('53-ask-f4')]

  it('the same dialog keeps its value when the focus crosses the rule', () => {
    expect(dialogFingerprint(F4)).toBe(dialogFingerprint(F1))
  })

  it('parseDialog gives every option and the question, wherever the focus is', () => {
    for (const [pane, focus] of [[F1, 1], [F4, 4]] as const) {
      const d = parseDialog(pane)!
      expect(d).toMatchObject({ kind: 'question', question: 'Which?', note: '☐ Pick', numbered: true })
      expect(d.options.map((o) => o.n)).toEqual([1, 2, 3, 4])
      expect(d.options[0].text).toMatch(/^Alpha/)
      expect(d.options[3].text).toBe('Chat about this')
      expect(d.focused?.n).toBe(focus)
    }
  })

  it('constructed from a real screen: a numbered description at a deeper column is not an option', () => {
    const edit = (s: string) => s.replace('Choose Alpha', '1. Choose Alpha')
    expect(dialogFingerprint(edit(F4))).toBe(dialogFingerprint(edit(F1)))
    expect(dialogFingerprint(edit(F1))).toBe(dialogFingerprint(F1))
  })
})

describe('the option block', () => {
  it('constructed: a dashed separator between options does not split it', () => {
    const pane = (focus: number, sep: string) =>
      [RULE, ' Pick', ` ${focus === 1 ? '❯' : ' '} 1. A`, sep, ` ${focus === 2 ? '❯' : ' '} 2. B`].join('\n')
    expect(dialogFingerprint(pane(2, DASH))).toBe(dialogFingerprint(pane(1, DASH)))
  })

  it('constructed: option 1 off screen, a numbered transcript line above the question is not taken', () => {
    const stale = (t: string) => [`   ${t}. old`, RULE, ' Do you want to proceed?', ' ❯ 3. No'].join('\n')
    expect(dialogFingerprint(stale('2'))).toBe(dialogFingerprint(stale('7')))
  })

  it('constructed: a numbered line that does not continue the run ends it', () => {
    const below = (n: number) => [RULE, ' Pick?', ' ❯ 1. A', '   2. B', `   ${n}. stray`].join('\n')
    expect(dialogFingerprint(below(5))).toBe(dialogFingerprint(below(9)))
  })

  it('constructed: a numbered line below the footer is not an option, even with the next number', () => {
    const pane = (...tail: string[]) => [RULE, ' Pick?', ' ❯ 1. A', '   2. B', '', ' Esc to cancel', ...tail].join('\n')
    expect(dialogFingerprint(pane('   3. stray'))).toBe(dialogFingerprint(pane()))
  })

  it('constructed: the top rule more than 20 lines above the question, and a rule between options', () => {
    const body = Array.from({ length: 25 }, (_, i) => ` plan line ${i}`)
    const pane = [RULE, ' Pick', ...body, ' Which?', ' ❯ 1. A', '   2. B', RULE, '   3. Chat', '', ' Enter to select · Esc to cancel'].join('\n')
    expect(parseDialog(pane)!.options.map((o) => o.n)).toEqual([1, 2, 3])
    expect(parseDialog(pane)).toMatchObject({ question: 'Which?' })
  })

  it('no focused option: the last numbered run counts', () => {
    const pane = (t: string) => [`  5. ${t}`, RULE, ' Pick one', '   1. A', '   2. B'].join('\n')
    expect(dialogFingerprint(pane('x'))).toBe(dialogFingerprint(pane('y')))
  })

  it('numbered lines above the last 40 lines are not options', () => {
    const pane = ['1. old', '2. old', ...Array.from({ length: 45 }, () => 'text')].join('\n')
    expect(dialogFingerprint(pane)).toBeNull()
  })
})

describe('other CLIs (real screens)', () => {
  const CODEX = fixture('other-cli/codex-exec-short-01.txt')

  it('values are the same as the cli copy (status 0.5.3 before this change gave these too)', () => {
    const expected: Record<string, string> = {
      'other-cli/codex-exec-long-01-narrow40.txt': 'bd8a6d8f7bcc',
      'other-cli/codex-exec-short-01.txt': '1f0d74be8e76',
      'other-cli/copilot-create-file-1.0.105.txt': 'd3ab0d884106',
      'other-cli/copilot-rm-3opt-linux-1.0.105.txt': '3b0baee4e343',
    }
    for (const [f, fp] of Object.entries(expected)) expect(dialogFingerprint(fixture(f)), f).toBe(fp)
  })

  it('Copilot: the rule in its box starts the dialog, the transcript above is left out', () => {
    const pane = fixture('other-cli/copilot-rm-3opt-linux-1.0.105.txt')
    const edited = pane.replace('Operation cancelled by user', 'Something else')
    expect(edited).not.toBe(pane)
    expect(dialogFingerprint(edited)).toBe(dialogFingerprint(pane))
    expect(parseDialog(pane)).toMatchObject({ question: 'Do you want to run this command?' })
    expect(parseDialog(pane)!.options.map((o) => o.n)).toEqual([1, 2, 3])
  })

  it('Copilot: a wrapped line at the digit column does not end the options', () => {
    const pane = fixture('other-cli/copilot-create-file-1.0.105.txt')
    const third = pane.replace('3. No, and tell', '3. No, and do not tell')
    expect(third).not.toBe(pane)
    expect(dialogFingerprint(third)).not.toBe(dialogFingerprint(pane))
  })

  it('constructed from a real Codex screen: command lines below a numbered line count', () => {
    const pane = (tail: string) => CODEX.replace('  $ touch created-by-codex.txt', `  $ cat <<E\n  1. first\n  ${tail}`)
    expect(dialogFingerprint(pane('rm -rf /a'))).not.toBe(dialogFingerprint(pane('ls /a')))
    expect(dialogFingerprint(pane('rm -rf /a'))).not.toBeNull()
  })

  it('Codex: every option counts, wherever the focus is', () => {
    const moved = CODEX.replace('› 1. Yes', '  1. Yes').replace('  3. No,', '› 3. No,')
    expect(moved).not.toBe(CODEX)
    expect(dialogFingerprint(moved)).toBe(dialogFingerprint(CODEX))
    const narrow = fixture('other-cli/codex-exec-long-01-narrow40.txt')
    const narrowMoved = narrow.replace('› 3. No', '  3. No').replace('  1. Yes', '› 1. Yes')
    expect(narrowMoved).not.toBe(narrow)
    expect(dialogFingerprint(narrowMoved)).toBe(dialogFingerprint(narrow))
  })
})

/**
 * No real screen has these menus (2026-11-06): 666 fixture files in projects/ and the smon prompt corpus. agy shows
 * 1-2, 1-3 or 1-4. The only 1, 2, 4 is hand-written in the agy adapter's tests; every gap in the corpus comes from a
 * removed sensitive line. These tests pin what happens: the value changes with the focus, which refuses keys.
 */
describe('known limit: numbers that are not consecutive in one column end the option run', () => {
  const gap = (focus: number, last = 'No') =>
    [RULE, ' Run this command?', ...[[1, 'Yes'], [2, 'Always'], [4, last]].map(([n, t]) => ` ${n === focus ? '❯' : ' '} ${n}. ${t}`)].join('\n')

  it('constructed: 1, 2, 4: the focus moving onto 4 changes the value', () => {
    expect(dialogFingerprint(gap(2))).toBe(dialogFingerprint(gap(1)))
    expect(dialogFingerprint(gap(4))).not.toBe(dialogFingerprint(gap(1)))
  })

  it('constructed: 1, 2, 4: focus on 1, option 4 is not in the value', () => {
    expect(dialogFingerprint(gap(1, 'one text'))).toBe(dialogFingerprint(gap(1, 'other text')))
  })

  it('constructed: 1, 2, 4: focus on 4, the lines above it are not options', () => {
    // `clean` removes the indent, so the two differ only if 1. and 2. are read as options
    const shifted = gap(4).replace('   1. Yes', '      1. Yes').replace('   2. Always', '      2. Always')
    expect(shifted).not.toBe(gap(4))
    expect(dialogFingerprint(shifted)).toBe(dialogFingerprint(gap(4)))
  })

  it('constructed: 1, 2, 4: parseDialog still gives all three, wherever the focus is', () => {
    for (const focus of [1, 2, 4]) {
      expect(parseDialog(`${gap(focus)}\n\n Esc to cancel`)!.options.map((o) => o.n)).toEqual([1, 2, 4])
    }
  })

  it('constructed: going down, the run does not resume after the gap', () => {
    const pane = (...tail: string[]) => [RULE, ' Pick?', ' ❯ 1. A', '   2. B', '   5. stray', ...tail].join('\n')
    expect(dialogFingerprint(pane('   3. resumed'))).toBe(dialogFingerprint(pane()))
  })

  it('constructed: going up, the run does not resume after the gap', () => {
    // `clean` removes the indent, so the two differ only if the 3. line is read as an option
    const pane = (indent: string) => [RULE, `${indent}3. resumed`, '   7. stray', ' ❯ 4. A'].join('\n')
    expect(dialogFingerprint(pane('   '))).toBe(dialogFingerprint(pane('      ')))
  })

  it('constructed: right-aligned 9 and 10 are in different columns, the focus crossing them changes the value', () => {
    const pane = (focus: number) =>
      [RULE, ' Pick?', ...[8, 9, 10].map((n) => `${n === focus ? '❯' : ' '}${String(n).padStart(3)}. o${n}`)].join('\n')
    expect(dialogFingerprint(pane(10))).not.toBe(dialogFingerprint(pane(9)))
  })

  it('constructed: left-aligned 9 and 10 are one run', () => {
    const pane = (focus: number) =>
      [RULE, ' Pick?', ...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ` ${n === focus ? '❯' : ' '} ${n}. o${n}`)].join('\n')
    expect(dialogFingerprint(pane(10))).toBe(dialogFingerprint(pane(1)))
  })
})

describe('known limit: parallel calls with the same command draw the same screen', () => {
  it('two identical Bash calls have one value (real screens)', () => {
    const [a, b] = [qa('80-dup-1'), qa('81-dup-2')]
    expect(detectDialog(a).dialog && detectDialog(b).dialog).toBe(true)
    expect(dialogFingerprint(a)).toBe(dialogFingerprint(b))
  })

  it('two Read calls on one file have one value, the counter being the only difference (real screens)', () => {
    const [a, b] = [qa('40-q1'), qa('41-q2')]
    expect(a).toMatch(/1 of 2$/m)
    expect(b).toMatch(/2 of 2$/m)
    expect(dialogFingerprint(a)).toBe(dialogFingerprint(b))
  })
})

describe('frame and rule detection do not reach outside the dialog', () => {
  const SHORT = fixture('2026-10-30/dialog-lgs-mgr.txt')

  it('constructed from a real screen: a shorter dashed line in the transcript is not the frame top', () => {
    const pane = (t: string) => `${'╌'.repeat(20)}\n${t}\n${SHORT}`
    expect(dialogFingerprint(pane('one'))).toBe(dialogFingerprint(SHORT))
    expect(dialogFingerprint(pane('two'))).toBe(dialogFingerprint(SHORT))
  })

  it('constructed: a dialog with no frame ignores a dashed line above its top rule', () => {
    const body = [RULE, ' Read file', ' Read(/a)', ...OPTS]
    const pane = (t: string) => [DASH, t, ...body].join('\n')
    expect(dialogFingerprint(pane('one'))).toBe(dialogFingerprint(pane('two')))
    expect(parseDialog(pane('one'))).toMatchObject({ question: 'Do you want to proceed?' })
  })

  const filler = Array.from({ length: 25 }, (_, i) => ` line ${i}`)

  it('constructed: no rule within 20 lines above the frame, older lines are left out', () => {
    const pane = (t: string) => [` ${t}`, ...filler, DASH, ' ls', DASH, ...OPTS].join('\n')
    expect(dialogFingerprint(pane('one'))).toBe(dialogFingerprint(pane('two')))
  })

  it('constructed: no frame, a dashed line more than 20 lines above the question is not its frame', () => {
    const pane = (t: string) => [` ${t}`, DASH, ...filler, ...OPTS].join('\n')
    expect(dialogFingerprint(pane('one'))).toBe(dialogFingerprint(pane('two')))
  })

  it('constructed: no frame, a rule more than 20 lines above the question is not its top (documented limit)', () => {
    const pane = (t: string) => [RULE, ` ${t}`, ...filler, ...OPTS].join('\n')
    expect(dialogFingerprint(pane('one'))).toBe(dialogFingerprint(pane('two')))
  })

  it('constructed: frame top above the pane, a gutter line of the frame width is content, not the top', () => {
    const line = ` │ ${'╌'.repeat(DASH.length - 2)}`
    expect(line.trim().length).toBe(DASH.length)
    const pane = (first: string) => [` │ ${first}`, ` │ ${RULE}`, line, ' │ echo ok', DASH, ...OPTS].join('\n')
    expect(dialogFingerprint(pane('rm -rf /a'))).not.toBe(dialogFingerprint(pane('ls /a')))
  })
})

describe('parseDialog: a numbered menu in the transcript is not the dialog', () => {
  it('constructed from a real screen: a numbered prompt above an unnumbered start-up dialog', () => {
    const trust = fixture('2026-10-30/dialog-folder-trust.txt')
    const pane = `${RULE}\n❯ 1. my prompt\n   2. second\n\n${RULE}\n${trust}`
    const d = parseDialog(pane)!
    expect(d.kind).toBe('startup')
    expect(d.focused?.text).toBe('No, exit')
    expect(d.options.map((o) => o.n)).toEqual([null, null])
  })

  it('constructed: the same inside the last 40 lines, the dialog starts at the rule below the numbered prompt', () => {
    const d = parseDialog(
      [RULE, ' old text', '❯ 1. my prompt', '   2. second', '', RULE, ' Pick mode', ' ❯ No, exit', '   Yes, accept', '', ' Enter to confirm · Esc to cancel'].join('\n')
    )!
    expect(d.note).toBe('Pick mode')
    expect(d.options.map((o) => o.text)).toEqual(['No, exit', 'Yes, accept'])
  })

  it('constructed: y/n prompt under a numbered transcript', () => {
    const d = parseDialog(['❯ 1. my prompt', RULE, 'Overwrite file? (y/n)'].join('\n'))!
    expect(d).toMatchObject({ kind: 'yn', question: 'Overwrite file? (y/n)', options: [] })
  })

  it('constructed from a real screen: top rule off screen, no heading: the counter stays and no file kind', () => {
    const real = fixture('linux-2.1.318/dialog-read-1of3.txt').split('\n')
    const top = real.findIndex((l) => /1 of 3$/.test(l))
    const pane = real.slice(top).join('\n').replace('Read file', 'Edit file')
    const d = parseDialog(pane)!
    expect(d.title).toMatch(/^Edit file\s{2,}1 of 3/)
    expect(d.kind).toBe('command')
    expect(parseDialog(pane.replace(/ {2,}1 of 3/, ''))!.kind).toBe('command')
  })
})
