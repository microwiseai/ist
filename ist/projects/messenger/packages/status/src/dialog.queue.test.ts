import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { detectDialog, detectDialogScreen } from './screen'
import { parseDialog } from './dialog'
import { dialogFingerprint } from './fingerprint'

const fixture = (n: string) => readFileSync(join(__dirname, '__fixtures__/linux-2.1.318', n), 'utf-8')

const NO_COUNTER = fixture('dialog-read-no-counter.txt')
const ONE_OF_3 = fixture('dialog-read-1of3.txt')
const TWO_OF_3 = fixture('dialog-read-2of3.txt')
const NUMBERED_1 = fixture('dialog-read-numbered-prompt-1of3.txt')
const NUMBERED_2 = fixture('dialog-read-numbered-prompt-2of3.txt')
const SESSION = fixture('session-read-1of2.txt')

const RULE = '─'.repeat(80)
const DASH = '╌'.repeat(80)
const PAD = ' '.repeat(40)

describe('dialog with a queue counter on its heading (real screens)', () => {
  it('is detected in every frame, before and after the counter appears', () => {
    for (const pane of [NO_COUNTER, ONE_OF_3, TWO_OF_3, NUMBERED_1, NUMBERED_2, SESSION]) {
      expect(detectDialog(pane)).toEqual({ dialog: true, reason: 'esc-footer', inputBox: false })
      expect(detectDialogScreen(pane).dialog).toBe(true)
    }
  })

  it('parseDialog: the title has no counter or padding, the rest is read as before', () => {
    expect(parseDialog(ONE_OF_3)).toMatchObject({
      kind: 'command',
      title: 'Read file',
      command: 'Read(/etc/hostname)',
      question: 'Do you want to proceed?',
      numbered: true,
      footer: 'Esc to cancel · Tab to amend',
    })
    expect(parseDialog(ONE_OF_3)!.options.map((o) => o.n)).toEqual([1, 2, 3])
    expect(parseDialog(SESSION)).toMatchObject({ title: 'Read file', question: 'Do you want to proceed?' })
  })

  it('a counter does not hide a file heading from kind edit (constructed: no real Edit counter was captured)', () => {
    const pane = [RULE, ` Edit file${PAD}1 of 2`, DASH, ' content', DASH, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel'].join('\n')
    expect(parseDialog(pane)).toMatchObject({ kind: 'edit', title: 'Edit file' })
  })
})

describe('dialogFingerprint and the queue counter', () => {
  it('the counter appearing on the same dialog does not change it', () => {
    expect(dialogFingerprint(ONE_OF_3)).toBe(dialogFingerprint(NO_COUNTER))
  })

  it('the next dialog in the queue has a different value', () => {
    expect(dialogFingerprint(TWO_OF_3)).not.toBe(dialogFingerprint(ONE_OF_3))
  })

  it('the same dialog with a different total ("1 of 2" → "1 of 3") has the same value', () => {
    expect(dialogFingerprint(ONE_OF_3.replace('1 of 3', '1 of 2'))).toBe(dialogFingerprint(ONE_OF_3))
  })

  it('a single space before the digits is not a counter', () => {
    const pane = (heading: string) => [RULE, ` ${heading}`, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n')
    expect(dialogFingerprint(pane('Read file 1 of 3'))).not.toBe(dialogFingerprint(pane('Read file 2 of 3')))
  })

  it('counter-like text inside the command frame still changes it', () => {
    const pane = (cmd: string) => [RULE, ' Bash command', DASH, ` │ ${cmd}`, DASH, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n')
    expect(dialogFingerprint(pane(`echo page${PAD}1 of 3`))).not.toBe(dialogFingerprint(pane(`echo page${PAD}2 of 3`)))
  })

  it('top rule off screen: the first visible line is not a known heading, so it is kept (fail closed)', () => {
    const pane = (line: string) => [line, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n')
    expect(dialogFingerprint(pane(` Read file${PAD}1 of 3`))).not.toBe(dialogFingerprint(pane(` Read file${PAD}2 of 3`)))
  })
})

describe('dialogFingerprint and numbered lines above the dialog', () => {
  it('different dialogs differ when the transcript has a numbered line (real screens)', () => {
    expect(dialogFingerprint(NUMBERED_2)).not.toBe(dialogFingerprint(NUMBERED_1))
  })

  it('a numbered transcript line does not affect the value', () => {
    expect(dialogFingerprint(NUMBERED_1)).toBe(dialogFingerprint(ONE_OF_3))
    expect(dialogFingerprint(NUMBERED_2)).toBe(dialogFingerprint(TWO_OF_3))
  })

  it('numbered lines scrolling out of the 40-line window do not change it', () => {
    const transcript = (n: number) => Array.from({ length: n }, (_, i) => `${i + 1}. transcript line`).join('\n')
    expect(dialogFingerprint(`${transcript(45)}\n${ONE_OF_3}`)).toBe(dialogFingerprint(`${transcript(30)}\n${ONE_OF_3}`))
  })

  it('a numbered line inside the command frame does not cut off the command above it', () => {
    const pane = (first: string) => [RULE, ' Bash command', DASH, ` │ ${first}`, ' │ 1. item', DASH, ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n')
    expect(dialogFingerprint(pane('rm -rf a'))).not.toBe(dialogFingerprint(pane('ls a')))
  })

  it('moving the focus still does not change it', () => {
    const moved = ONE_OF_3.replace('❯ 1. Yes', '  1. Yes').replace('  3. No', '❯ 3. No')
    expect(moved).not.toBe(ONE_OF_3)
    expect(dialogFingerprint(moved)).toBe(dialogFingerprint(ONE_OF_3))
  })
})

describe('look-alike text is not a dialog', () => {
  const FOOT = '  ⏵⏵ accept edits on (shift+tab to cycle)'
  const box = (...typed: string[]) => [RULE, ...typed, RULE, FOOT].join('\n')

  it('heading and counter typed into the input box', () => {
    const pane = box(`❯ Read file${PAD}1 of 3`)
    expect(detectDialog(pane)).toEqual({ dialog: false, inputBox: true })
    expect(parseDialog(pane)).toBeNull()
  })

  it('a whole dialog pasted into the input box', () => {
    const pane = box(
      `❯ Read file${PAD}1 of 3`,
      '  Read(/etc/hostname)',
      '  Do you want to proceed?',
      '  ❯ 1. Yes',
      '    2. No',
      '  Esc to cancel · Tab to amend'
    )
    expect(detectDialog(pane)).toEqual({ dialog: false, inputBox: true })
    expect(parseDialog(pane)).toBeNull()
  })

  it('a real dialog screen left in the transcript above an idle input box', () => {
    const pane = `${ONE_OF_3}\n● done\n\n${box('❯ ')}`
    expect(detectDialog(pane)).toEqual({ dialog: false, inputBox: true })
    expect(parseDialog(pane)).toBeNull()
  })

  it('the counter alone in tool output, with no input box in view', () => {
    const pane = ['● Read(notes.md)', `  ⎿  Read file${PAD}1 of 3`, '     page 1 of 3'].join('\n')
    expect(detectDialog(pane).dialog).toBe(false)
    expect(parseDialog(pane)).toBeNull()
  })
})
