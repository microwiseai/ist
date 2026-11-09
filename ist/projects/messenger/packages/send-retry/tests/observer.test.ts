import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  makeProbes, boxEchoed, detectCli, claudeBox, codexBox, boxHasMessage, classify, baselineCount, stripStyled, detectDialog, detectBusy, matchBox, boxContent,
} from '../src/observer.js'

const RULE = '─'.repeat(80)
const NBSP = ' '

/** Shape of a real Claude Code pane (2026-10: `❯` + NBSP, rules above/below, footer). */
function claudePane(transcript: string[], box: string[]): string {
  return [
    ...transcript, '', RULE,
    `❯${NBSP}${box[0] ?? ''}`, ...box.slice(1).map(l => '  ' + l),
    RULE, '  ⏵⏵ accept edits on (shift+tab to cycle) · ← 1 agent', '',
  ].join('\n')
}

/** Submitted user turn in the transcript: `> ` on the first line, indented continuation. */
function userTurn(msg: string): string[] {
  const ls = msg.split('\n')
  return ['> ' + ls[0], ...ls.slice(1).map(l => '  ' + l)]
}

const MSG ='Tobs01 please reply OK.\nline 1 filler text abcdefghijklmnopqrstuvwxyz\nline 2 filler Tobs01 end'

describe('observer', () => {
  it('claudeBox splits box and transcript', () => {
    const b = claudeBox(claudePane(['● hi'], ['typed text']))!
    expect(b.text).toContain('typed text')
    expect(b.above).toContain('● hi')
  })

  it('claudeBox: a box with much drawn below it (stale scrollback frame / dialog) is not the live box', () => {
    const stale = claudePane(['● old'], ['Tstale01 text']) + '\n' + [
      ' Bash command', '   rm -rf build', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No',
      ' 3. No, and tell Claude', '', ' Esc to cancel', ' more', ' lines', ' here',
    ].join('\n')
    expect(claudeBox(stale)).toBeNull()
    expect(detectDialog(stale)).toBe(true)
  })

  it('detectCli: pane command first, then screen heuristics', () => {
    expect(detectCli('', 'claude.exe')).toBe('claude')
    expect(detectCli('', 'codex')).toBe('codex')
    expect(detectCli(claudePane([], ['']), 'node')).toBe('claude')
    expect(detectCli('$ ls\nfoo', 'bash')).toBe('other')
  })

  it('codexBox ignores selection menus', () => {
    expect(codexBox('hello\n› 1. Yes\n  2. No')).toBeNull()
    expect(codexBox('hello\n› typed')!.text).toContain('typed')
  })

  it('wrapped / re-indented message still matches (whitespace-stripped probes)', () => {
    const p = makeProbes(MSG)
    const wrapped = MSG.replace('abcdefghijklm', 'abcdefghijklm\n  ')
    const pane = claudePane(['● earlier'], wrapped.split('\n'))
    expect(boxHasMessage(claudeBox(pane)!.text, p)).toBe(true)
  })

  it('paste fold counts as in-box', () => {
    const p = makeProbes(MSG)
    expect(boxHasMessage('❯ [Pasted text #1 +30 lines]', p)).toBe(true)
  })

  it('classify: IN_BOX / SUBMITTED / EMPTY / NOBOX', () => {
    const p = makeProbes(MSG)
    const before = claudePane(['● earlier'], [''])
    const base = baselineCount('claude', before, p)
    expect(base).toBe(0)
    expect(classify('claude', claudePane(['● earlier'], MSG.split('\n')), p, base)).toBe('IN_BOX')
    const sent = claudePane(['● earlier', ...userTurn(MSG)], [''])
    expect(classify('claude', sent, p, base)).toBe('SUBMITTED')
    expect(classify('claude', claudePane(['● earlier'], ['']), p, base)).toBe('EMPTY')
    expect(classify('claude', 'Do you want to proceed?\n❯ 1. Yes', p, base)).toBe('NOBOX')
  })

  it('detectDialog: bottom-of-screen dialog patterns only', () => {
    expect(detectDialog('● x\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel')).toBe(true)
    expect(detectDialog('● x\n Select model\n › 1. haiku\n   2. opus')).toBe(true)
    expect(detectDialog(claudePane(['● earlier'], ['']))).toBe(false)
    // a quoted phrase far up in the transcript doesn't count
    const old = ['> Do you want to proceed? Esc to cancel', ...Array.from({ length: 30 }, (_, i) => `● line ${i}`)]
    expect(detectDialog(claudePane(old, ['']))).toBe(false)
  })

  it('QUEUED / busy: Claude Code 2.1.304 queued layout (sampled in a temp session)', () => {
    const msg = 'Tq01 second message while busy.\nline two Tq01'
    const p = makeProbes(msg)
    // text held in the box while busy (first ~1–2s after Enter)
    const holding = [
      '❯ Write the numbers 1 to 150 in words.', '· Bunning… ', RULE,
      '❯ Tq01 second message while busy.', '  line two Tq01', RULE, '  ⏸ manual mode on', '',
    ].join('\n')
    expect(classify('claude', holding, p, 0)).toBe('IN_BOX')
    expect(detectBusy('claude', holding)).toBe(true)
    // queued: above the rule + hint; box shows only the dim placeholder (stripped)
    const queued = stripStyled([
      '  fifty-nine', '❯ Tq01 second message while busy.', '  line two Tq01',
      '\x1b[38;5;246m  ctrl+x ctrl+s to send now\x1b[39m', '✢ Bunning… ', RULE,
      '❯ \x1b[2mPress up to edit queued messages\x1b[0m', RULE,
      '  ⏸ manual mode on · esc to interrupt · ← 1 agent', '',
    ].join('\n'))
    expect(classify('claude', queued, p, 0)).toBe('QUEUED')
    expect(detectBusy('claude', queued)).toBe(true)
    // after the turn: a normal submission, not busy
    const done = claudePane(['❯ Tq01 second message while busy.', '  line two Tq01', '', '● Got it.', '✻ Sautéed for 3s · done'], [''])
    expect(classify('claude', done, p, 0)).toBe('SUBMITTED')
    expect(detectBusy('claude', done)).toBe(false)
    // someone else's queued message doesn't count as ours
    const other = queued.replace(/Tq01/g, 'Zz99')
    expect(classify('claude', other, p, 0)).toBe('EMPTY')
  })

  it('matchBox: exact / empty / other / extra / paste placeholder', () => {
    const box = (lines: string[]) => claudeBox(claudePane([], lines))!.text
    const msg = 'Tmb01 please reply OK.\nsecond line of the message Tmb01'
    expect(matchBox('claude', box(msg.split('\n')), msg)).toBe('ours')
    // wrapping / indentation differences don't matter
    expect(matchBox('claude', box(['Tmb01 please', 'reply OK.', 'second line of the', 'message Tmb01']), msg)).toBe('ours')
    expect(matchBox('claude', box(['']), msg)).toBe('empty')
    expect(matchBox('claude', box(['something else entirely']), msg)).toBe('other')
    expect(matchBox('claude', box([...msg.split('\n'), 'and one more thing from a human']), msg)).toBe('extra')
    expect(matchBox('claude', box(['wait — ' + msg.split('\n')[0], msg.split('\n')[1]]), msg)).toBe('extra')
    // placeholder: only if it is the box's sole content and its line count fits
    const big = Array.from({ length: 30 }, (_, i) => `line ${i} ` + 'x'.repeat(40)).join('\n')
    expect(matchBox('claude', box(['[Pasted text #1 +30 lines]']), big)).toBe('ours')
    expect(matchBox('claude', box(['[Pasted text #1 +12 lines]']), big)).toBe('other')
    expect(matchBox('claude', box(['[Pasted text #1 +30 lines] also this']), big)).toBe('extra')
    expect(matchBox('claude', box(['[Pasted text #1 +2 lines]']), 'short\nmsg')).toBe('ours')
    expect(matchBox('codex', '› [Pasted Content 1200 chars]', 'y'.repeat(1200))).toBe('ours')
  })

  it('codex: box content stops at the first blank line (status/footer excluded)', () => {
    const pane = 'hello\n› Tcx01 reply OK\n  second line Tcx01\n\n\n  ? for shortcuts'
    const b = codexBox(pane)!
    expect(boxContent('codex', b.text)).toBe('Tcx01 reply OK\n  second line Tcx01')
    expect(matchBox('codex', b.text, 'Tcx01 reply OK\nsecond line Tcx01')).toBe('ours')
  })

  it('stripStyled drops dim prompt suggestions but keeps typed text and colours', () => {
    const raw = `\x1b[38;5;244m${RULE}\n\x1b[39m❯${NBSP}\x1b[2mTobs01 please reply OK.\x1b[0m\n\x1b[38;5;244m${RULE}\x1b[0m\n`
    const plain = stripStyled(raw)
    expect(plain).not.toContain('Tobs01')
    expect(claudeBox(plain)).not.toBeNull()
    const p = makeProbes('Tobs01 please reply OK.')
    expect(classify('claude', plain, p, 0)).toBe('EMPTY')
    // typed (non-dim) text survives; truecolour 38;2;r;g;b args are not mistaken for dim
    const typed = `${RULE}\n\x1b[38;2;2;2;2m❯ Tobs01 please reply OK.\x1b[39m\n${RULE}\n`
    expect(classify('claude', stripStyled(typed), p, 0)).toBe('IN_BOX')
  })

  it('baseline: an earlier identical message in the transcript is not a new submission', () => {
    const p = makeProbes(MSG)
    const old = userTurn(MSG)
    const before = claudePane(old, [''])
    const base = baselineCount('claude', before, p)
    expect(base).toBeGreaterThan(0)
    expect(classify('claude', claudePane(old, ['']), p, base)).toBe('EMPTY')
    expect(classify('claude', claudePane([...old, ...old], ['']), p, base)).toBe('SUBMITTED')
  })
})

describe('N1: real codex-cli 0.162.0 screens (tmux capture-pane -p -e, 2026-10-30)', () => {
  // Captured from a real codex TUI in tmux (120x40). The empty-prompt placeholder
  // "Ask Codex to do anything" is drawn dim (SGR 2) and a blank line separates the composer
  // from the footer — so an empty codex box must read as 'empty', not 'other' (box-occupied).
  const fx = (n: string) => readFileSync(join(__dirname, 'fixtures/codex', n), 'utf8')

  it.each(['empty-0.162.0.ansi', 'empty-after-turn-0.162.0.ansi'])('%s → empty box', (name) => {
    const pane = stripStyled(fx(name))
    expect(detectCli(pane, 'node')).toBe('codex') // codex runs as node; header "OpenAI Codex" identifies it
    expect(detectDialog(pane)).toBe(false)
    const box = codexBox(pane)!
    expect(box).not.toBeNull()
    expect(boxContent('codex', box.text)).toBe('')
    expect(matchBox('codex', box.text, 'hello world')).toBe('empty')
    // the placeholder is only dim text — without stripStyled it would be content
    expect(stripStyled(fx(name))).not.toContain('Ask Codex to do anything')
  })

  it('occupied-0.162.0.ansi (human draft, not dim) → other', () => {
    const box = codexBox(stripStyled(fx('occupied-0.162.0.ansi')))!
    expect(boxContent('codex', box.text)).toBe('draft typed by a human')
    expect(matchBox('codex', box.text, 'hello world')).toBe('other')
  })
})

describe('boxEchoed (0.5.2: echo check against the pre-paste box)', () => {
  const p = makeProbes('Techo01 the agent message')
  it('empty before → same as boxHasMessage', () => {
    expect(boxEchoed('❯ ', '❯ Techo01 the agent message', p)).toBe(true)
    expect(boxEchoed('❯ ', '❯ ', p)).toBe(false)
  })
  it('unchanged box never echoes, even if it holds our words or a fold', () => {
    expect(boxEchoed('❯ Techo01 the agent message X', '❯ Techo01 the agent message X', p)).toBe(false)
    expect(boxEchoed('❯ [Pasted text #1 +40 lines]', '❯ [Pasted text #1 +40 lines]', p)).toBe(false)
  })
  it('a change that does not add our text is no echo (human keeps typing)', () => {
    expect(boxEchoed('❯ draft', '❯ draft more', p)).toBe(false)
    expect(boxEchoed('❯ [Pasted text #1 +40 lines] a', '❯ [Pasted text #1 +40 lines] ab', p)).toBe(false)
  })
  it('our text or a new fold added to an occupied box is the echo', () => {
    expect(boxEchoed('❯ draft', '❯ draft Techo01 the agent message', p)).toBe(true)
    expect(boxEchoed('❯ Techo01 the agent message X', '❯ Techo01 the agent message X Techo01 the agent message', p)).toBe(true)
    expect(boxEchoed('❯ [Pasted text #1 +40 lines]', '❯ [Pasted text #1 +40 lines][Pasted text #2 +12 lines]', p)).toBe(true)
  })
})
