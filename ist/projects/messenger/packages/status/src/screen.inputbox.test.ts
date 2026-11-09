/**
 * v0.5.0-beta.5 (B2): text typed or pasted into the input box (wrapped or
 * multi-line, between the box's opening and closing rules) is not a dialog,
 * even when it quotes dialog words ("Esc to cancel", "Do you want to
 * proceed?", "❯ 1. Yes / 2. No"). Only the lines after the closing rule (the
 * footer) are dialog candidates.
 *
 * Cases A–I are the msg-mgr-status repro from 2026-10-31 (exit 5 false
 * positive investigation). Every test runs with HOME pointed at a temp dir.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { detectDialog, detectDialogScreen, stripDim } from './screen'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'status-inputbox-'))
  vi.stubEnv('HOME', home)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const R = '─'.repeat(80)
const DIM = (s: string) => `\x1b[2m${s}\x1b[0m`
const WORKING_FOOTER = '  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt · ← 1 agent'

/** A working Claude screen: transcript, spinner, input box (box lines), footer */
const working = (box: string[], footer = WORKING_FOOTER) =>
  [
    '● Bash(npm test)',
    '  ⎿  Test Files  10 passed (10)',
    '',
    '✻ Misting… (4m 23s · ↓ 18.2k tokens)',
    '',
    R,
    ...box,
    R,
    footer,
  ].join('\n') + '\n'

const REAL_DIALOG =
  [
    '● Bash(x)',
    R,
    ' Bash command',
    '',
    ' This command requires approval',
    '',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. No',
    '',
    ' Esc to cancel · Tab to amend',
  ].join('\n') + '\n'

const judge = (raw: string) => ({
  plain: detectDialog(stripDim(raw)),
  screen: detectDialogScreen(raw, { session: 'w' }),
})

describe('working screen stays "no dialog" (A, B, C, G)', () => {
  const cases: Record<string, string> = {
    'A reported working screen': working(['❯ ']),
    'B transcript above quotes the dialog footer':
      'x Esc to cancel · Tab to amend\n' + working(['❯ ']),
    'C dim ghost suggestion in the box': working(['❯ ' + DIM('Try "Esc to cancel"')]),
    'G dim footer': working(['❯ '], DIM(WORKING_FOOTER)),
  }
  for (const [name, raw] of Object.entries(cases)) {
    it(name, () => {
      const { plain, screen } = judge(raw)
      expect(plain).toEqual({ dialog: false, inputBox: true })
      expect(screen).toEqual({ dialog: false, inputBox: true })
    })
  }
})

describe('input box text that quotes dialog words is not a dialog (D, E, F)', () => {
  const cases: Record<string, string[]> = {
    'D second box line has "Esc to cancel"': ['❯ [msg] 확인창 footer는', '  Esc to cancel · Tab to amend 임'],
    'E wrapped box text has "Do you want to proceed?"': ['❯ [msg] 질문:', '  Do you want to proceed? 라는 창'],
    'F box text has a "❯ 1. Yes / 2. No" list': ['❯ 승인은', '  ❯ 1. Yes', '  2. No'],
    'F2 box text ends with "(y/n)"': ['❯ [msg] 이렇게 묻는 창', '  Continue? (y/n)'],
  }
  for (const [name, box] of Object.entries(cases)) {
    it(name, () => {
      const { plain, screen } = judge(working(box))
      expect(plain).toEqual({ dialog: false, inputBox: true })
      expect(screen).toEqual({ dialog: false, inputBox: true })
    })
  }
})

describe('real dialogs are still found (I)', () => {
  it('I permission dialog (no input box)', () => {
    const { plain, screen } = judge(REAL_DIALOG)
    expect(plain).toMatchObject({ dialog: true, reason: 'esc-footer' })
    expect(screen).toMatchObject({ dialog: true, reason: 'esc-footer' })
  })

  it('a dialog footer after the closing rule still counts', () => {
    const raw = working(['❯ '], ' Esc to cancel · Tab to amend')
    expect(judge(raw).plain).toMatchObject({ dialog: true, reason: 'esc-footer' })
  })

  it('no closing rule in the tail → lines after the prompt line are still checked (as before)', () => {
    const raw = ['● x', R, '❯ a', '  Do you want to proceed?'].join('\n') + '\n'
    expect(judge(raw).plain).toMatchObject({ dialog: true, reason: 'proceed-question' })
  })
})

describe('H (pinned, not changed in beta.5): input box taller than the tail', () => {
  it('opening rule outside the 20-line tail → no input box, no dialog (server waiting stays fail-closed)', () => {
    const raw = working([
      '❯ a',
      ...Array.from({ length: 22 }, (_, i) => `  line ${i}${i === 3 ? ' Esc to cancel' : ''}`),
    ])
    const { plain, screen } = judge(raw)
    expect(plain).toEqual({ dialog: false, inputBox: false })
    expect(screen).toEqual({ dialog: false, inputBox: false })
  })
})
