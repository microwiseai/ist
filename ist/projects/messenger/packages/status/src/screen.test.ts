import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { readdirSync } from 'fs'
import { detectDialog, stripDim } from './screen'

const fixture = (n: string) => readFileSync(join(__dirname, '__fixtures__', n), 'utf-8')
const DAY = '2026-10-30'
const dayFiles = readdirSync(join(__dirname, '__fixtures__', DAY))

const RULE = '─'.repeat(60)
const IDLE_BOTTOM = [RULE, '❯ ', RULE, '  ⏸ manual mode on · ? for shortcuts · ← for agents'].join('\n')

describe('detectDialog', () => {
  it('detects a live Claude Code Bash permission dialog (captured 2.1.286)', () => {
    expect(detectDialog(fixture('claude-bash-dialog.txt'))).toEqual({
      dialog: true,
      reason: 'esc-footer',
      inputBox: false,
    })
  })

  it('does not flag the idle screen right after a dialog was answered', () => {
    expect(detectDialog(fixture('claude-idle-after-dialog.txt')).dialog).toBe(false)
  })

  it('ignores trailing blank lines', () => {
    const text = fixture('claude-bash-dialog.txt') + '\n\n\n\n'
    expect(detectDialog(text).dialog).toBe(true)
  })

  it('detects "Do you want to proceed?" without the footer', () => {
    const t = ['● Bash(ls)', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No'].join('\n')
    expect(detectDialog(t)).toMatchObject({ dialog: true, reason: 'proceed-question' })
  })

  it('detects a numbered option list with the cursor on an option', () => {
    const t = ['Which approach?', ' ❯ 1. Option A', '   2. Option B', '   3. Other'].join('\n')
    expect(detectDialog(t)).toMatchObject({ dialog: true, reason: 'option-list' })
  })

  it('detects a trailing (y/n) prompt', () => {
    expect(detectDialog('Overwrite file? (y/n)')).toMatchObject({ dialog: true, reason: 'yn-prompt' })
  })

  it('ignores dialog text in old transcript above the idle input box', () => {
    const t = [
      'Esc to cancel · Tab to amend',
      'Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No',
      '● Done.',
      IDLE_BOTTOM,
    ].join('\n')
    expect(detectDialog(t).dialog).toBe(false)
  })

  it('does not treat "1. foo" typed into the input box as an option list', () => {
    const t = ['● Done.', RULE, '❯ 1. first item', '  2. second item', RULE, '  ? for shortcuts'].join('\n')
    expect(detectDialog(t).dialog).toBe(false)
  })

  it('does not flag an active (thinking) screen', () => {
    const t = ['● Read(src/a.ts)', '  ⎿  Read 20 lines', '✻ Thinking…', IDLE_BOTTOM].join('\n')
    expect(detectDialog(t).dialog).toBe(false)
  })

  it('handles empty text', () => {
    expect(detectDialog('').dialog).toBe(false)
  })

  it('reports the live input box on idle / working screens', () => {
    expect(detectDialog(IDLE_BOTTOM)).toEqual({ dialog: false, inputBox: true })
    expect(detectDialog(fixture('claude-idle-after-dialog.txt')).inputBox).toBe(true)
    expect(detectDialog('some output\nno box here').inputBox).toBe(false)
  })

  it('esc-footer ignores prose that quotes the phrase', () => {
    const t = ['● The guard matches the footer "Esc to cancel" of a dialog, so a quoted line', '  should not block.'].join('\n')
    expect(detectDialog(t).dialog).toBe(false)
  })

  it('esc-footer accepts AskUserQuestion-style footers', () => {
    const t = ['Which one?', ' ❯ 1. A', '   2. B', '', 'Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n')
    expect(detectDialog(t)).toMatchObject({ dialog: true, reason: 'esc-footer' })
  })

  it('without an input box only the bottom lines are searched', () => {
    const old = [' Do you want to proceed?', ' Esc to cancel · Tab to amend']
    const t = [...old, ...Array.from({ length: 14 }, (_, i) => `output line ${i}`)].join('\n')
    expect(detectDialog(t).dialog).toBe(false)
  })
})

describe('detectDialog on real screens captured ' + DAY, () => {
  const dialogs = dayFiles.filter((f) => f.startsWith('dialog-'))
  it('has the 10 live dialog captures', () => expect(dialogs).toHaveLength(10))
  for (const f of dialogs) {
    it(`${f}: open dialog`, () => {
      expect(detectDialog(fixture(`${DAY}/${f}`))).toMatchObject({ dialog: true, inputBox: false })
    })
  }

  // Server said 'waiting' for 10-14s on these; the screen shows a running tool
  for (const f of dayFiles.filter((f) => f.startsWith('working-'))) {
    it(`${f}: working, no dialog, live input box`, () => {
      expect(detectDialog(fixture(`${DAY}/${f}`))).toEqual({ dialog: false, inputBox: true })
    })
  }
})

describe('stripDim (ghost text)', () => {
  for (const f of dayFiles.filter((f) => f.startsWith('ghost-'))) {
    it(`${f}: dim suggestion removed from the input box`, () => {
      const raw = fixture(`${DAY}/${f}`)
      expect(raw).toContain('\x1b[2m')
      const plain = stripDim(raw)
      expect(plain).not.toContain('\x1b')
      const prompt = plain.split('\n').filter((l) => l.includes('❯')).pop()!
      expect(prompt.trim()).toBe('❯')
      expect(detectDialog(plain)).toEqual({ dialog: false, inputBox: true })
    })
  }

  it('keeps normal and coloured text, drops only dim', () => {
    const raw = '\x1b[38;5;246m❯\x1b[39m 1\x1b[2m. Yes, and more\x1b[0m\nnext \x1b[1mbold\x1b[22m'
    expect(stripDim(raw)).toBe('❯ 1\nnext bold')
  })

  it('a dim ghost suggestion that looks like a dialog does not count', () => {
    const RULE2 = '─'.repeat(40)
    const raw = ['● Done.', RULE2, '❯\u00a0\x1b[2mDo you want to proceed? (y/n)\x1b[0m', RULE2, '  ? for shortcuts'].join('\n')
    expect(detectDialog(stripDim(raw))).toEqual({ dialog: false, inputBox: true })
  })
})

// v0.4.1-beta.1: Claude's first-run folder-trust dialog has no numbered
// options ("❯ No, exit" focused by default) — a typed Enter quits the agent.
describe('detectDialog: folder-trust dialog (unnumbered)', () => {
  const trust = fixture(`${DAY}/dialog-folder-trust.txt`)

  it('real capture → dialog via esc-footer', () => {
    // v0.5.0: classified as a start-up confirmation whose default ends the session
    expect(detectDialog(trust)).toEqual({ dialog: true, reason: 'startup-dialog', inputBox: false })
  })

  it('in a full-height pane (trailing blank rows) → dialog', () => {
    expect(detectDialog(trust + '\n'.repeat(17)).dialog).toBe(true)
  })

  it('focus moved to "Yes, I trust this folder" → still a dialog, default no longer ends it', () => {
    const moved = trust
      .replace('❯ No, exit', '  No, exit')
      .replace('  Yes, I trust this folder', '❯ Yes, I trust this folder')
    expect(moved).toContain('❯ Yes, I trust this folder')
    expect(detectDialog(moved)).toMatchObject({ dialog: true, reason: 'esc-footer' })
    expect(detectDialog(trust + '\n'.repeat(17)).reason).toBe('startup-dialog')
  })
})

describe("detectDialog: 'startup-dialog' is structural and does not hit other dialogs", () => {
  const dialogs = dayFiles.filter((f) => f.startsWith('dialog-') && f !== 'dialog-folder-trust.txt')
  for (const f of [...dialogs.map((f) => `${DAY}/${f}`), 'claude-bash-dialog.txt']) {
    it(`${f}: dialog, not startup-dialog`, () => {
      const d = detectDialog(fixture(f))
      expect(d.dialog).toBe(true)
      expect(d.reason).not.toBe('startup-dialog')
    })
  }

  it('another CLI\'s wording with the same structure → startup-dialog', () => {
    const pane = ['  Allow this workspace?', '', '  › Quit', '    Continue', '', '  Enter to confirm · Esc to cancel'].join('\n')
    expect(detectDialog(pane)).toMatchObject({ dialog: true, reason: 'startup-dialog' })
  })

  it('reason only: a menu no existing indicator detects stays not-a-dialog (results unchanged)', () => {
    const pane = ['  Allow this workspace?', '', '  › Quit', '    Continue', '', '  Enter to confirm · Esc to exit'].join('\n')
    expect(detectDialog(pane).dialog).toBe(false)
  })

  it('numbered menu with "No" focused → generic reason (number keys exist)', () => {
    const pane = [' Trust?', ' ❯ 1. No, exit', '   2. Yes', '', ' Enter to confirm · Esc to cancel'].join('\n')
    expect(detectDialog(pane)).toMatchObject({ dialog: true, reason: 'esc-footer' })
  })

  it('unnumbered "No" focused but a select footer (no confirm) → generic reason', () => {
    const pane = [' Pick one', ' ❯ No', '   Yes', '', ' Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n')
    expect(detectDialog(pane)).toMatchObject({ dialog: true, reason: 'esc-footer' })
  })
})
