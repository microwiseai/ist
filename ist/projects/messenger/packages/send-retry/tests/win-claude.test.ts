/**
 * Observer + response-end rules on real Windows claude 2.1.317 screens (tests/fixtures/win-claude,
 * capability matrix M6/M7, Surface 2026-11-03/04). Claude on Windows draws its prompt as `>`
 * (+ NBSP), not `❯`; busy is the spinner among the last lines above the box OR the footer.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  detectCli, claudeBox, matchBox, boxContent, detectBusy, detectDialog, dialogOpen, turnDoneCount, queueShown,
  queuedHasMessage, makeProbes, stripStyled,
} from '../src/observer.js'
import { waitForResponse } from '../src/response.js'

const fx = (n: string) => readFileSync(join(__dirname, 'fixtures/win-claude', n), 'utf8')
const noBanner = (p: string) => p.split('\n').filter(l => !/Claude Code v\d/.test(l)).join('\n')
const noFooter = (p: string) => p.replace(/esc to interrupt/g, '')
const TURN_LINE = '✻ Sautéed for 1s · done 6:14 AM'

const IDLE_DONE = fx('turn-done.txt')
/** the same screen before the answer: no end-of-turn line yet */
const IDLE_BEFORE = IDLE_DONE.split('\n').filter(l => l !== TURN_LINE).join('\n')
const BUSY = fx('busy-spinner-tip.txt')

describe('Windows claude prompt `>` (M6)', () => {
  it('idle box with `>` + NBSP is claude and empty once the dim suggestion is dropped', () => {
    // the ansi capture draws the suggestion dim (SGR 2); the plain fixture does not carry it
    const ansi = fx('idle-suggestion.txt').replace(/^> (Try .*)$/m, '> \x1b[2m$1\x1b[0m')
    const pane = noBanner(stripStyled(ansi))
    expect(detectCli(pane, null)).toBe('claude')
    expect(matchBox('claude', claudeBox(pane)!.text, 'hello')).toBe('empty')
  })

  it('empty `>` box after a turn (blank line between rule and prompt): claude, empty, not busy, no dialog', () => {
    const pane = noBanner(IDLE_DONE)
    expect(detectCli(pane, null)).toBe('claude')
    const box = claudeBox(pane)!
    expect(boxContent('claude', box.text)).toBe('')
    expect(matchBox('claude', box.text, 'x')).toBe('empty')
    expect(detectBusy('claude', pane)).toBe(false)
    expect(dialogOpen('claude', pane)).toBe(false)
  })

  it('our text in a `>` box is ours; only the first glyph is stripped', () => {
    const pane = IDLE_DONE.replace(/^>$/m, '> Reply with PONG2')
    expect(matchBox('claude', claudeBox(pane)!.text, 'Reply with PONG2')).toBe('ours')
    const quoted = IDLE_DONE.replace(/^>$/m, '> > quoted line')
    expect(boxContent('claude', claudeBox(quoted)!.text)).toBe('> quoted line')
  })

  it('a transcript user line `> …` alone does not make a pane claude (only the line under the rule counts)', () => {
    const pane = ['$ cat log', '> Reply with just the word PONG1', '> 1. not a menu', 'done', '$'].join('\n')
    expect(detectCli(pane, null)).toBe('other')
  })

  it('a message "1. fix it" in the box is not a dialog (the prompt line is skipped)', () => {
    const pane = IDLE_DONE.replace(/^>$/m, '> 1. fix it')
    expect(dialogOpen('claude', pane)).toBe(false)
    expect(matchBox('claude', claudeBox(pane)!.text, '1. fix it')).toBe('ours')
    const linux = IDLE_DONE.replace(/^>$/m, '❯ 2. then this')
    expect(dialogOpen('claude', linux)).toBe(false)
  })

  it.each(['dialog-pointer-4.txt', 'dialog-pointer-1.txt'])('permission dialog %s: open, also by the `> N.` pointer alone', (f) => {
    const pane = fx(f)
    expect(dialogOpen('claude', pane)).toBe(true)
    const bare = pane.replace(/Do you want to [^\n]*/g, '').replace(/Esc to cancel[^\n]*/g, '')
    expect(detectDialog(bare)).toBe(true)
    expect(detectDialog(bare.replace(/^(\s*)> (\d)/m, '$1  $2'))).toBe(false)
  })
})

describe('busy rule (M7: spinner within the last lines above the box OR footer)', () => {
  it('spinner as the last line + footer: busy; either signal alone suffices', () => {
    const pane = fx('busy-spinner-last.txt')
    expect(detectBusy('claude', pane)).toBe(true)
    expect(detectBusy('claude', noFooter(pane))).toBe(true)
  })

  it('spinner with a Tip drawn under it (not the last line), footer removed: still busy', () => {
    expect(detectBusy('claude', noFooter(BUSY))).toBe(true)
  })

  it('end-of-turn line is not a spinner', () => {
    expect(detectBusy('claude', IDLE_DONE)).toBe(false)
  })

  it('queued message behind a running turn', () => {
    const pane = fx('queued-busy.txt')
    expect(detectBusy('claude', pane)).toBe(true)
    expect(queueShown('claude', pane)).toBe(true)
    expect(queuedHasMessage(claudeBox(pane)!.above, makeProbes('After that, reply with just: QUEUED-OK'))).toBe(true)
  })
})

describe('turnDoneCount', () => {
  it('counts end-of-turn lines, not the running spinner', () => {
    expect(turnDoneCount(IDLE_DONE)).toBe(1)
    expect(turnDoneCount(IDLE_BEFORE)).toBe(0)
    expect(turnDoneCount('✻ Sautéing… (3s · thinking)')).toBe(0)
    expect(turnDoneCount('✻ Worked for 1m 5s')).toBe(1)
    const folded = fx('folded-paste-done.txt')
    const lines = folded.split('\n')
    const last = lines.map(l => /^✻ .* for \d/.test(l)).lastIndexOf(true)
    expect(turnDoneCount(folded)).toBe(turnDoneCount(lines.filter((_, i) => i !== last).join('\n')) + 1)
  })
})

describe('waitForResponse (M7 end rules)', () => {
  const run = (frames: string[], o: Partial<Parameters<typeof waitForResponse>[1]> = {}) => {
    let i = 0
    const seen: number[] = []
    const cap = async () => { seen.push(i); return frames[Math.min(i++, frames.length - 1)] }
    return waitForResponse('w', { baselineTurnDone: 0, timeoutMs: 2000, pollInterval: 1, cap, ...o }).then(r => ({ r, polls: seen.length }))
  }

  it('the idle right after the Enter (before busy) does not end it; busy → idle ×2 does', async () => {
    const { r, polls } = await run([IDLE_BEFORE, IDLE_BEFORE, BUSY, BUSY, IDLE_BEFORE, IDLE_BEFORE, IDLE_BEFORE])
    expect(r).toMatchObject({ end: 'done', by: 'idle-after-busy', busySeen: true })
    expect(polls).toBe(6)
  })

  it('a new end-of-turn line vs the pre-send baseline ends it even if busy was never seen', async () => {
    const { r, polls } = await run([IDLE_BEFORE, IDLE_BEFORE, IDLE_DONE])
    expect(r).toMatchObject({ end: 'done', by: 'turn-done', busySeen: false })
    expect(polls).toBe(3)
  })

  it('folded paste: old end-of-turn lines in the scrollback do not end it (baseline count, not text anchor)', async () => {
    // an earlier turn's end line in the scrollback above our (folded) message
    const folded = '✻ Brewed for 2s · done 6:10 AM\n\n' + fx('folded-paste-done.txt')
    const lines = folded.split('\n')
    const last = lines.map(l => /^✻ .* for \d/.test(l)).lastIndexOf(true)
    const before = lines.filter((_, i) => i !== last).join('\n')
    expect(turnDoneCount(before)).toBe(1)
    const { r, polls } = await run([before, before, before, folded], { baselineTurnDone: turnDoneCount(before) })
    expect(r).toMatchObject({ end: 'done', by: 'turn-done' })
    expect(polls).toBe(4)
  })

  it('a permission dialog ends it as dialog', async () => {
    const { r } = await run([IDLE_BEFORE, BUSY, fx('dialog-pointer-4.txt')])
    expect(r.end).toBe('dialog')
  })

  it('times out when the turn never ends', async () => {
    const { r } = await run([BUSY], { timeoutMs: 30 })
    expect(r).toMatchObject({ end: 'timeout', busySeen: true })
  })

  it('queued: the running turn ending is not ours — needs two new end-of-turn lines, idle only once the queue is gone', async () => {
    const q = fx('queued-busy.txt')
    const oneTurn = IDLE_DONE
    const twoTurns = IDLE_DONE.replace(TURN_LINE, `${TURN_LINE}\n\n> After that, reply with just: QUEUED-OK\n\n● QUEUED-OK\n\n✻ Baked for 2s · done 6:15 AM`)
    const qIdle = noFooter(q).replace(/^.*(Cooking|Tip:|them all).*$/gm, '')
    expect(queueShown('claude', qIdle)).toBe(true)
    const { r, polls } = await run([q, qIdle, qIdle, qIdle, oneTurn.replace(TURN_LINE, TURN_LINE + '\n✶ Cooking… (1s)'), twoTurns],
      { queued: true, busySeen: true })
    expect(r).toMatchObject({ end: 'done', by: 'turn-done' })
    expect(polls).toBe(6)
  })
})
