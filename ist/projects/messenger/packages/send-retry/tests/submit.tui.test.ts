/**
 * submitIfBox against the fake Claude-like TUI in REAL tmux (tests/fixtures/fake-tui.mjs).
 * The fake counts every lone CR it receives ("enters N" in its footer) and every byte that
 * reaches an open dialog ("dialog-input: N"), so "no Enter was sent" is checked from the
 * target's side.
 *
 * Skip with: SKIP_E2E=1 npm test
 */

import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { submitIfBox } from '../src/submit.js'
import { capturePane, pasteText, pasteTextBracketed, sendEnter, sleep } from '../src/tmux.js'
import { claudeBox, stripWs } from '../src/observer.js'
import { isolateTmux } from './isolatedTmux.js'

const SKIP_E2E = process.env.SKIP_E2E === '1' || process.env.SKIP_E2E === 'true'
const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-tui.mjs')

/**
 * Private tmux server (never the real one): TMUX unset + an existing mkdtemp TMUX_TMPDIR for the
 * library under test, `-S <socket>` for this file's own tmux calls. See tests/isolatedTmux.ts.
 */
const iso = SKIP_E2E ? null : isolateTmux('sr-submit')
beforeAll(async () => { await iso?.verify() })
afterAll(async () => { await iso?.teardown() })

let seq = 0
const live: string[] = []

async function startTui(mode = 'normal', env: Record<string, string | number> = {}, waitBox = true): Promise<string> {
  const name = `sr-submit-test-${process.pid}-${++seq}`
  const extra = Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ')
  await iso!.newSession(name, [
    '-x', '140', '-y', '50',
    `FAKE_TUI_MODE=${mode} ${extra} exec node ${FAKE}`,
  ])
  live.push(name)
  if (waitBox) {
    for (let i = 0; i < 50; i++) {
      if (claudeBox(await capturePane(name))) break
      await sleep(100)
    }
  }
  return name
}

/** Paste into the box (no Enter) and wait until it shows. */
async function typeIntoBox(s: string, text: string, plain = false): Promise<void> {
  if (plain) await pasteText(s, text)
  else await pasteTextBracketed(s, text)
  const probe = stripWs(text).slice(0, 10)
  for (let i = 0; i < 30; i++) {
    const b = claudeBox(await capturePane(s))
    if (b && (stripWs(b.text).includes(probe) || /\[Pasted/.test(b.text))) return
    await sleep(100)
  }
}

async function counters(s: string): Promise<{ enters: number; dialogInput: number | null }> {
  // the fake clears and redraws: retry until a capture holds a complete footer
  let pane = await capturePane(s)
  for (let i = 0; i < 20 && !/enters \d+|dialog-input: \d+/.test(pane); i++) { await sleep(50); pane = await capturePane(s) }
  const e = /enters (\d+)/.exec(pane)
  const d = /dialog-input: (\d+)/.exec(pane)
  return { enters: e ? Number(e[1]) : -1, dialogInput: d ? Number(d[1]) : null }
}

async function panePid(s: string): Promise<number> {
  const { stdout } = await iso!.tmux(['display-message', '-p', '-t', `=${s}:`, '#{pane_pid}'])
  return Number(stdout.trim())
}

function multiLine(tag: string, n = 3): string {
  return [`${tag} please reply OK.`, ...Array.from({ length: n - 1 }, (_, i) => `line ${i + 1} filler text ${tag}`)].join('\n')
}

afterEach(async () => {
  live.length = 0
  await iso?.killAll() // backend.killSession() on the private socket
})

describe.skipIf(SKIP_E2E)('submitIfBox vs fake TUI (real tmux)', () => {
  it('box holds exactly our message → one Enter → submitted (verified)', async () => {
    const s = await startTui()
    const text = multiLine('Tsb01')
    await typeIntoBox(s, text)
    const r = await submitIfBox(s, text)
    expect(r).toMatchObject({ outcome: 'submitted', boxState: 'ours', enterPressed: true, stage: 'verified', cli: 'claude', method: 'observed', dialog: false })
    expect((await counters(s)).enters).toBe(1)
  }, 30000)

  it('Enter ignored → stuck (typed), exactly one Enter, no retry', async () => {
    const s = await startTui('ignore-all-enter')
    const text = multiLine('Tsb02')
    await typeIntoBox(s, text)
    const t0 = Date.now()
    const r = await submitIfBox(s, text)
    expect(r).toMatchObject({ outcome: 'stuck', enterPressed: true, stage: 'typed', reason: 'stuck' })
    expect((await counters(s)).enters).toBe(1)
    expect(Date.now() - t0).toBeLessThan(4500) // fail-fast: 3s observation, worst case ≈ 3.5s (+1s load slack)
  }, 30000)

  it('idle target holds the text ~1.3s before submitting (real Claude, young session) → submitted, not stuck', async () => {
    const s = await startTui('normal', { FAKE_TUI_SUBMIT_DELAY_MS: 1300 })
    const text = multiLine('Tsb13')
    await typeIntoBox(s, text)
    const r = await submitIfBox(s, text)
    expect(r).toMatchObject({ outcome: 'submitted', stage: 'verified', enterPressed: true })
    expect((await counters(s)).enters).toBe(1)
  }, 30000)

  it('empty box → mismatch/empty, no Enter', async () => {
    const s = await startTui()
    const r = await submitIfBox(s, multiLine('Tsb03'))
    expect(r).toMatchObject({ outcome: 'mismatch', boxState: 'empty', enterPressed: false, reason: 'box-mismatch' })
    expect((await counters(s)).enters).toBe(0)
  }, 30000)

  it('other text in the box → mismatch/other, no Enter', async () => {
    const s = await startTui()
    await typeIntoBox(s, 'a draft someone is writing')
    const r = await submitIfBox(s, multiLine('Tsb04'))
    expect(r).toMatchObject({ outcome: 'mismatch', boxState: 'other', enterPressed: false })
    expect((await counters(s)).enters).toBe(0)
  }, 30000)

  it('our text + human addition → mismatch/extra, no Enter', async () => {
    const s = await startTui()
    const text = multiLine('Tsb05')
    await typeIntoBox(s, text)
    await pasteText(s, ' and also please check the logs')
    // wait until the human addition is drawn (under load 300ms is not enough)
    for (let i = 0; i < 40; i++) {
      const b = claudeBox(await capturePane(s))
      if (b && stripWs(b.text).includes(stripWs('also please check the logs'))) break
      await sleep(100)
    }
    const r = await submitIfBox(s, text)
    expect(r).toMatchObject({ outcome: 'mismatch', boxState: 'extra', enterPressed: false })
    expect((await counters(s)).enters).toBe(0)
  }, 30000)

  it('dialog open → dialog, 0 bytes reach the dialog', async () => {
    const s = await startTui('dialog', {}, false)
    await sleep(500)
    const r = await submitIfBox(s, multiLine('Tsb06'))
    expect(r).toMatchObject({ outcome: 'dialog', enterPressed: false, dialog: true, reason: 'dialog-open' })
    await sleep(200)
    expect((await counters(s)).dialogInput).toBe(0)
  }, 30000)

  it('dialog appears between the first capture and the Enter → dialog, nothing pressed', async () => {
    const s = await startTui()
    const text = multiLine('Tsb07')
    await typeIntoBox(s, text)
    const pid = await panePid(s)
    setTimeout(() => { try { process.kill(pid, 'SIGUSR1') } catch { /* ignore */ } }, 150)
    const r = await submitIfBox(s, text, { preEnterIntervalMs: 400 })
    expect(r).toMatchObject({ outcome: 'dialog', enterPressed: false })
    await sleep(200)
    expect((await counters(s)).dialogInput).toBe(0)
  }, 30000)

  it('paste placeholder: box shows only "[Pasted text #1 +N lines]" for our big message → submitted', async () => {
    const s = await startTui('fold')
    const big = Array.from({ length: 25 }, (_, i) => `Tsb08 line ${i} ` + 'z'.repeat(40)).join('\n')
    await typeIntoBox(s, big)
    expect(claudeBox(await capturePane(s))!.text).toContain('[Pasted text #1 +25 lines]')
    const r = await submitIfBox(s, big)
    expect(r).toMatchObject({ outcome: 'submitted', boxState: 'ours', enterPressed: true })
    expect((await counters(s)).enters).toBe(1)
  }, 30000)

  it('paste placeholder that does not fit our message → mismatch/other, no Enter', async () => {
    const s = await startTui('fold')
    const big = Array.from({ length: 25 }, (_, i) => `Tsb09 line ${i} ` + 'z'.repeat(40)).join('\n')
    await typeIntoBox(s, big)
    const r = await submitIfBox(s, big.split('\n').slice(0, 10).join('\n'))
    expect(r).toMatchObject({ outcome: 'mismatch', boxState: 'other', enterPressed: false })
    expect((await counters(s)).enters).toBe(0)
  }, 30000)

  it('busy target: our text already queued → queued, no Enter', async () => {
    const s = await startTui('normal', { FAKE_TUI_BUSY_MS: 60000, FAKE_TUI_QUEUE_DELAY_MS: 300 })
    const text = multiLine('Tsb10')
    await typeIntoBox(s, text)
    await sendEnter(s)
    await sleep(1200)
    const r = await submitIfBox(s, text)
    expect(r).toMatchObject({ outcome: 'queued', boxState: 'queued', enterPressed: false, stage: 'sent' })
    expect((await counters(s)).enters).toBe(1) // only our setup Enter
  }, 30000)

  it('busy target, our text in the box → one Enter → queued (sent), no re-Enter', async () => {
    const s = await startTui('normal', { FAKE_TUI_BUSY_MS: 60000, FAKE_TUI_QUEUE_DELAY_MS: 2000 })
    const text = multiLine('Tsb11')
    await typeIntoBox(s, text)
    const r = await submitIfBox(s, text)
    expect(r).toMatchObject({ outcome: 'queued', enterPressed: true, stage: 'sent', busy: true })
    expect((await counters(s)).enters).toBe(1)
  }, 30000)

  it('busy target not queued within 3s → stuck reason busy, one Enter, ≤ 4.5s (no busy wait)', async () => {
    const s = await startTui('normal', { FAKE_TUI_BUSY_MS: 60000, FAKE_TUI_QUEUE_DELAY_MS: 8000 })
    const text = multiLine('Tsb14')
    await typeIntoBox(s, text)
    const t0 = Date.now()
    const r = await submitIfBox(s, text)
    expect(r).toMatchObject({ outcome: 'stuck', reason: 'busy', enterPressed: true, stage: 'typed', busy: true })
    expect(Date.now() - t0).toBeLessThan(4500) // ≈ 3.5s + 1s load slack
    expect((await counters(s)).enters).toBe(1)
  }, 30000)

  it('unobservable CLI (cat) → unobservable, no Enter', async () => {
    const name = `sr-submit-test-${process.pid}-${++seq}`
    await iso!.newSession(name, ['cat'])
    live.push(name)
    await sleep(300)
    await pasteText(name, 'Tsb12 hello')
    const before = await capturePane(name)
    const r = await submitIfBox(name, 'Tsb12 hello')
    expect(r).toMatchObject({ outcome: 'unobservable', enterPressed: false, reason: 'unobservable' })
    expect(await capturePane(name)).toBe(before)
  }, 30000)

  it('no session → unobservable / no-session', async () => {
    const r = await submitIfBox('sr-submit-test-does-not-exist-xyz', 'x')
    expect(r).toMatchObject({ outcome: 'unobservable', reason: 'no-session', enterPressed: false })
  })

  it.each(['dialog-after-enter', 'ruled-dialog-after-enter'])('M2: %s → unknown / dialog-after-enter (not stuck), one Enter', async (mode) => {
    const s = await startTui(mode)
    const text = 'Tsdlg01 then a dialog'
    await typeIntoBox(s, text)
    const r = await submitIfBox(s, text)
    expect(r).toMatchObject({ outcome: 'unknown', reason: 'dialog-after-enter', enterPressed: true, dialog: true, boxState: 'ours' })
    expect(r.stage).toBeUndefined()
    expect(r.waitMs).toBeLessThan(5500) // ≈3.5s design + load slack
  }, 30000)
})
