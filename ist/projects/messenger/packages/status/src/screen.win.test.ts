/**
 * v0.5.0 (win-integration M6 / busy rule): Windows claude 2.1.317 screens.
 * Windows draws the prompt / option cursor as ">" (idle box: ">" + NBSP).
 * ">" counts only in structural positions: in front of an option number, or
 * on the line directly below a "─" rule (input box). A bare "^>" line is the
 * transcript echo of a user prompt and must not count.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { detectDialog, detectBusy } from './screen'
import { parseDialog } from './dialog'
import { INPUT_BOX_PATTERNS, DIALOG_PATTERNS } from './patterns'

const win = (n: string) => readFileSync(join(__dirname, '__fixtures__', 'win-2.1.317', n), 'utf-8')
const R = '─'.repeat(80)

describe('Windows dialogs (">" cursor)', () => {
  it('file-create permission: dialog, numbered options with focus on 1', () => {
    const t = win('dialog-write.txt')
    expect(detectDialog(t).dialog).toBe(true)
    const d = parseDialog(t)!
    expect(d.question).toBe('Do you want to create hello.txt?')
    expect(d.options.map((o) => o.n)).toEqual([1, 2, 3])
    expect(d.focused?.n).toBe(1)
    expect(d.options[2].text).toBe('No')
  })

  it('Bash permission: 4 options, cursor moved to "> 4. No"', () => {
    for (const [f, n] of [
      ['dialog-bash.txt', 1],
      ['dialog-bash-cursor-no.txt', 4],
    ] as const) {
      const d = parseDialog(win(f))!
      expect(d.kind).toBe('command')
      expect(d.command).toBe('echo deny1 > deny1.txt')
      expect(d.options).toHaveLength(4)
      expect(d.focused?.n).toBe(n)
      expect(d.fingerprint).not.toBeNull()
    }
  })

  it('option list alone (no footer / question) is recognised with ">"', () => {
    const t = ['● Bash(x)', R, ' Pick one', ' > 1. Yes', '   2. No'].join('\n')
    expect(detectDialog(t)).toMatchObject({ dialog: true, reason: 'option-list' })
  })

  it('folder trust "> No, exit" → startup-dialog (Enter would end the session)', () => {
    const t = win('dialog-folder-trust.txt')
    expect(detectDialog(t)).toMatchObject({ dialog: true, reason: 'startup-dialog' })
    const d = parseDialog(t)!
    expect(d.kind).toBe('startup')
    expect(d.endsSessionOnEnter).toBe(true)
    expect(d.focused?.text).toBe('No, exit')
  })
})

describe('Windows idle / busy screens are not dialogs; input box found via ">"', () => {
  for (const f of [
    'idle-ghost.txt',
    'idle-after-deny.txt',
    'idle-typed-multiline.txt',
    'busy-tip-under-spinner.txt',
    'busy-queued.txt',
    'busy-spinner-last.txt',
  ]) {
    it(f, () => {
      expect(detectDialog(win(f))).toEqual({ dialog: false, inputBox: true })
    })
  }
})

describe('">" is accepted only in structural positions', () => {
  it('promptLine: ">" alone, "> text", ">"+NBSP', () => {
    expect(INPUT_BOX_PATTERNS.promptLine.test('>')).toBe(true)
    expect(INPUT_BOX_PATTERNS.promptLine.test('> hi')).toBe(true)
    expect(INPUT_BOX_PATTERNS.promptLine.test('> Try "fix typecheck errors"')).toBe(true)
    expect(INPUT_BOX_PATTERNS.promptLine.test('>>x')).toBe(false)
  })

  it('selectedOption needs a number after ">"', () => {
    expect(DIALOG_PATTERNS.selectedOption.test(' > 1. Yes')).toBe(true)
    expect(DIALOG_PATTERNS.selectedOption.test(' > 2) Maybe')).toBe(true)
    expect(DIALOG_PATTERNS.selectedOption.test('> Use the Bash tool')).toBe(false)
  })

  it('transcript echo "> ..." without a rule above it is not an input box', () => {
    const t = ['> Use the Bash tool to run: echo hi', '', '● Bash(echo hi)', '  ⎿  hi'].join('\n')
    expect(detectDialog(t).inputBox).toBe(false)
  })

  it('a user prompt echo quoting numbered options above the box is not a dialog', () => {
    const t = [
      '> 1. first thing',
      '  2. second thing',
      '',
      '● Done.',
      R,
      '> ',
      R,
      '  ⏵⏵ auto mode on (shift+tab to cycle)',
    ].join('\n')
    expect(detectDialog(t)).toEqual({ dialog: false, inputBox: true })
  })
})

describe('detectBusy', () => {
  it('Windows: spinner with tip lines under it (spinner not last) → busy', () => {
    expect(detectBusy(win('busy-tip-under-spinner.txt')).busy).toBe(true)
    expect(detectBusy(win('busy-queued.txt')).busy).toBe(true)
    expect(detectBusy(win('busy-spinner-last.txt')).busy).toBe(true)
  })

  it('Windows idle screens → not busy', () => {
    for (const f of ['idle-ghost.txt', 'idle-after-deny.txt', 'idle-typed-multiline.txt']) {
      expect(detectBusy(win(f))).toEqual({ busy: false })
    }
  })

  it('footer "esc to interrupt" alone → busy (long turn, spinner out of the window)', () => {
    const t = ['✻ Noodling… (12s)', ...Array.from({ length: 8 }, (_, i) => `  line ${i}`), R, '> ', R, '  ⏵⏵ auto mode on · esc to interrupt'].join('\n')
    expect(detectBusy(t)).toEqual({ busy: true, reason: 'esc-to-interrupt' })
  })

  it('spinner a few lines above the box, footer without the hint (one-frame gap) → busy', () => {
    const t = ['✶ Mustering… (1s · thinking)', '  ⎿  Tip: something', '     more tip', R, '> ', R, '  ⏵⏵ auto mode on'].join('\n')
    expect(detectBusy(t)).toEqual({ busy: true, reason: 'spinner' })
  })

  it('spinner beyond the window, no footer hint → not busy', () => {
    const t = ['✻ Noodling… (12s)', ...Array.from({ length: 6 }, (_, i) => `  line ${i}`), R, '> ', R, '  ? for shortcuts'].join('\n')
    expect(detectBusy(t).busy).toBe(false)
  })

  it('turn-done line ("✻ Baked for 1s") is not a spinner', () => {
    const t = ['✻ Baked for 1s · done 12:08 PM', R, '> ', R, '  ? for shortcuts'].join('\n')
    expect(detectBusy(t).busy).toBe(false)
  })

  it('"esc to interrupt" typed in the box is not the footer', () => {
    const t = ['● ok', R, '> please press esc to interrupt', R, '  ? for shortcuts'].join('\n')
    expect(detectBusy(t).busy).toBe(false)
  })

  it('Linux ❯ screens: working (fixture) busy, idle not', () => {
    const fx = (n: string) => readFileSync(join(__dirname, '__fixtures__', n), 'utf-8')
    expect(detectBusy(fx('2026-10-30/working-server-waiting-empty.txt')).busy).toBe(true)
    expect(detectBusy(fx('claude-idle-after-dialog.txt')).busy).toBe(false)
  })
})
