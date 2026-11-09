/**
 * Delivery-outcome tests against a fake Claude-like TUI in REAL tmux sessions
 * (tests/fixtures/fake-tui.mjs).
 *
 * 1. The 2026-10-20 "unsubmitted text reported as delivered" bug: `verified` must never be true
 *    while our text is still in the input box (checked by reading the box ourselves).
 * 2. FAIL-FAST (owner, 2026-10-20): the messenger never waits — every path returns within a hard
 *    upper bound with a reason, and the target receives at most ONE Enter by default.
 *    The fake counts every lone CR it receives ("enters N" in its footer).
 *
 * Skip with: SKIP_E2E=1 npm test
 */

import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { sendWithRetry, sendText, sendEnterWithVerify, YOUNG_READY_WAIT_MS, YOUNG_READY_STABLE_MS } from '../src/send-retry.js'
import { capturePane, sleep } from '../src/tmux.js'
import { claudeBox, stripWs } from '../src/observer.js'
import { isolateTmux } from './isolatedTmux.js'

const SKIP_E2E = process.env.SKIP_E2E === '1' || process.env.SKIP_E2E === 'true'
const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-tui.mjs')

/**
 * Private tmux server (never the real one): TMUX unset + an existing mkdtemp TMUX_TMPDIR for the
 * library under test, `-S <socket>` for this file's own tmux calls. See tests/isolatedTmux.ts.
 */
const iso = SKIP_E2E ? null : isolateTmux('sr-tui')
beforeAll(async () => { await iso?.verify() })
afterAll(async () => { await iso?.teardown() })

/**
 * Worst-case bounds asserted below = design bound + LOAD_SLACK_MS for tmux exec latency on a
 * loaded host (each capture is a process spawn; ~300ms at load avg 25 on 22 cores).
 */
const LOAD_SLACK_MS = 1000
/** one send: ≤1.5s echo + 0.15s + 3s observation ≈ 5s */
const SEND_MAX_MS = 5000 + LOAD_SLACK_MS
/** no-echo: 1.5s echo check + setup */
const NO_ECHO_MAX_MS = 2000 + LOAD_SLACK_MS
/** refusals after one look (not-ready, dialog-open) */
const ONE_LOOK_MAX_MS = 1000 + LOAD_SLACK_MS
/** Test sessions are seconds old; disable the young-session refusal except where tested */
const OLD = { youngSessionMs: 0 }

let seq = 0
const live: string[] = []

async function startTui(mode: string, env: Record<string, string | number> = {}, waitBox = true): Promise<string> {
  const name = `sr-tui-test-${process.pid}-${++seq}`
  const extra = Object.entries(env).map(([k, v]) => `${k}=${v}`).join(' ')
  await iso!.newSession(name, [
    '-x', '140', '-y', '45',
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

async function startCat(): Promise<string> {
  const name = `sr-tui-test-${process.pid}-${++seq}`
  await iso!.newSession(name, ['cat'])
  live.push(name)
  await sleep(300)
  return name
}

/** Wait until `text` is drawn in the fake's input box (fixed sleeps race under load). */
async function waitInBox(name: string, text: string): Promise<void> {
  const probe = stripWs(text).slice(0, 24)
  for (let i = 0; i < 40; i++) {
    const b = claudeBox(await capturePane(name))
    if (b && stripWs(b.text).includes(probe)) return
    await sleep(100)
  }
}

/** Ground truth read straight from the fake TUI's screen. */
async function truth(name: string, text: string): Promise<{ inBox: boolean; inTranscript: boolean; enters: number }> {
  // the fake clears and redraws: retry until a capture holds a complete footer
  let pane = await capturePane(name)
  for (let i = 0; i < 20 && !/enters \d+/.test(pane); i++) { await sleep(50); pane = await capturePane(name) }
  const box = claudeBox(pane)
  const probe = stripWs(text).slice(0, 24)
  const e = /enters (\d+)/.exec(pane)
  return {
    inBox: !!box && stripWs(box.text).includes(probe),
    inTranscript: !!box && stripWs(box.above).includes(probe),
    enters: e ? Number(e[1]) : -1,
  }
}

/** The invariant the bug violated: verified ⇒ our text is no longer in the input box. */
async function expectNoFalseVerified(name: string, text: string, verified: boolean | undefined) {
  const t = await truth(name, text)
  if (verified) expect(t.inBox, 'verified=true but the text is still in the input box').toBe(false)
  return t
}

function multiLine(tag: string, n = 6): string {
  return [`${tag} please reply OK.`, ...Array.from({ length: n - 1 }, (_, i) => `line ${i + 1} filler text abcdefghij ${tag}`)].join('\n')
}

afterEach(async () => {
  live.length = 0
  await iso?.killAll() // backend.killSession() on the private socket
})

describe.skipIf(SKIP_E2E)('send: delivery outcome vs fake TUI (real tmux)', () => {
  it('control: single-line message → submitted, 1 Enter', async () => {
    const s = await startTui('normal')
    const text = 'Tctrl01 hello single line'
    const r = await sendWithRetry(s, text, OLD)
    const t = await expectNoFalseVerified(s, text, r.verified)
    expect(t.inTranscript).toBe(true)
    expect(r).toMatchObject({ verified: true, delivered: true, outcome: 'submitted', method: 'observed', enterRetries: 0 })
    expect(t.enters).toBe(1)
    expect(r.totalMs!).toBeLessThan(SEND_MAX_MS)
  }, 30000)

  it('short multi-line message (Claude swallows Enter after unbracketed paste) → submitted', async () => {
    const s = await startTui('swallow-cr')
    const text = multiLine('Tswal01')
    const r = await sendWithRetry(s, text, OLD)
    const t = await expectNoFalseVerified(s, text, r.verified)
    expect(t.inTranscript).toBe(true)
    expect(r.outcome).toBe('submitted')
  }, 30000)

  it('first Enter ignored → stuck after one Enter (no retry by default), fast', async () => {
    const s = await startTui('ignore-first-enter')
    const text = multiLine('Tign01', 4)
    const r = await sendWithRetry(s, text, OLD)
    const t = await expectNoFalseVerified(s, text, r.verified)
    expect(t.inBox).toBe(true)
    expect(t.enters).toBe(1)
    expect(r).toMatchObject({ outcome: 'stuck', delivered: false, verified: false, enterRetries: 0, success: true })
    expect(r.reason).toBeUndefined()
    expect(r.totalMs!).toBeLessThan(SEND_MAX_MS)
  }, 30000)

  it('opt-in maxEnterRetries:1 → re-Enter while text still in the box → submitted exactly once', async () => {
    const s = await startTui('ignore-first-enter')
    const text = multiLine('Tign02', 4)
    const r = await sendWithRetry(s, text, { ...OLD, maxEnterRetries: 1 })
    const t = await expectNoFalseVerified(s, text, r.verified)
    expect(r).toMatchObject({ outcome: 'submitted', enterRetries: 1 })
    const pane = stripWs(await capturePane(s))
    expect(pane.split(stripWs('Tign02 please reply OK.')).length - 1).toBe(1)
    expect(t.enters).toBe(2)
    expect(r.totalMs!).toBeLessThan(SEND_MAX_MS)
  }, 30000)

  it('Enter never accepted → stuck, delivered false, one Enter, ≤ 5s', async () => {
    const s = await startTui('ignore-all-enter')
    const text = multiLine('Tstk01', 3)
    const r = await sendWithRetry(s, text, OLD)
    const t = await expectNoFalseVerified(s, text, r.verified)
    expect(t.inBox).toBe(true)
    expect(t.enters).toBe(1)
    expect(r).toMatchObject({ success: true, verified: false, delivered: false, outcome: 'stuck', enterRetries: 0 })
    expect(r.totalMs!).toBeLessThan(SEND_MAX_MS)
  }, 30000)

  it('dim prompt suggestion identical to our message is not mistaken for unsent text', async () => {
    const s = await startTui('suggest-same')
    const r = await sendWithRetry(s, 'Tsug01 reply only OK please', OLD)
    expect(r).toMatchObject({ outcome: 'submitted', enterRetries: 0 })
  }, 30000)

  it('busy target, queued within the window → queued (delivered), one Enter', async () => {
    const s = await startTui('normal', { FAKE_TUI_BUSY_MS: 60000, FAKE_TUI_QUEUE_DELAY_MS: 1500 })
    const text = multiLine('Tque01', 3)
    const r = await sendWithRetry(s, text, OLD)
    expect(r).toMatchObject({ outcome: 'queued', delivered: true, busy: true, enterRetries: 0 })
    expect((await truth(s, text)).enters).toBe(1)
    expect(r.totalMs!).toBeLessThan(SEND_MAX_MS)
  }, 30000)

  it('busy target not queued within 3s (09:45:55Z shape) → stuck reason busy at once, one Enter', async () => {
    const s = await startTui('normal', { FAKE_TUI_BUSY_MS: 60000, FAKE_TUI_QUEUE_DELAY_MS: 8000 })
    const text = multiLine('Tque04', 6)
    const r = await sendWithRetry(s, text, OLD)
    expect(r).toMatchObject({ outcome: 'stuck', reason: 'busy', delivered: false, busy: true, enterRetries: 0 })
    expect((await truth(s, text)).enters).toBe(1)
    expect(r.totalMs!).toBeLessThan(SEND_MAX_MS)
  }, 30000)

  it('busy turn ends before queueing → the held Enter submits → submitted', async () => {
    const s = await startTui('normal', { FAKE_TUI_BUSY_MS: 1000, FAKE_TUI_QUEUE_DELAY_MS: 1500 })
    await sleep(200)
    const text = multiLine('Tque03', 3)
    const r = await sendWithRetry(s, text, OLD)
    expect(r).toMatchObject({ outcome: 'submitted', delivered: true, enterRetries: 0 })
    expect((await truth(s, text)).enters).toBe(1)
  }, 30000)

  it('young session, wait off (youngReadyWaitMs 0) → not-ready at once, nothing pasted', async () => {
    const s = await startTui('normal')
    const text = multiLine('Tyng01', 3)
    const r = await sendWithRetry(s, text, { youngReadyWaitMs: 0 }) // default youngSessionMs
    expect(r).toMatchObject({ outcome: 'not-ready', reason: 'not-ready', delivered: false, attempts: 0, success: true, readyWaitMs: null })
    expect(r.totalMs!).toBeLessThan(ONE_LOOK_MAX_MS)
    await sleep(300)
    const t = await truth(s, text)
    expect(t.inBox).toBe(false)
    expect(t.enters).toBe(0)
  }, 30000)

  it('booting agent, wait off (young node session, no box yet) → not-ready at once, 0 bytes', async () => {
    const s = await startTui('normal', { FAKE_TUI_BOOT_MS: 4000 }, false)
    // wait until the fake (node) is in the foreground and drawing its boot screen
    for (let i = 0; i < 50 && !(await capturePane(s)).includes('booting...'); i++) await sleep(100)
    const t0 = Date.now()
    // default youngSessionMs: an unrecognised screen is only "an agent still booting" while the
    // session is young (an old node app without a box keeps the legacy path)
    const r = await sendWithRetry(s, multiLine('Tboot01', 3), { youngReadyWaitMs: 0 })
    expect(r).toMatchObject({ outcome: 'not-ready', reason: 'not-ready', delivered: false, attempts: 0 })
    expect(Date.now() - t0).toBeLessThan(ONE_LOOK_MAX_MS)
    // once booted, nothing of ours is in the box and no Enter arrived
    await sleep(4500)
    const t = await truth(s, multiLine('Tboot01', 3))
    expect(t.inBox).toBe(false)
    expect(t.enters).toBe(0)
  }, 30000)

  // ---- E2 (owner decision 2026-10-30): bounded readiness wait for young sessions only ----

  it('E2: send right after start (young, still booting) → waits for the box, then submitted, 1 Enter', async () => {
    const s = await startTui('normal', { FAKE_TUI_BOOT_MS: 3000 }, false) // no waiting for the box
    const text = multiLine('Tyw01', 3)
    const r = await sendWithRetry(s, text) // defaults: youngSessionMs 10s, youngReadyWaitMs 15s
    expect(r).toMatchObject({ outcome: 'submitted', delivered: true, verified: true, attempts: 1, enterRetries: 0 })
    // the boot banner was up ~3s (input discarded meanwhile) + 1s steady box
    expect(r.readyWaitMs!).toBeGreaterThanOrEqual(2500)
    expect(r.readyWaitMs!).toBeLessThan(YOUNG_READY_WAIT_MS)
    expect(r.totalMs!).toBeLessThan(YOUNG_READY_WAIT_MS + SEND_MAX_MS)
    const t = await truth(s, text)
    expect(t.inBox).toBe(false)
    expect(t.enters).toBe(1)
  }, 40000)

  it('E2: young session with its box already drawn → waits ≈ the steady time, then submitted', async () => {
    const s = await startTui('normal') // box drawn, session < 10s old
    const text = multiLine('Tyw02', 3)
    const r = await sendWithRetry(s, text)
    expect(r).toMatchObject({ outcome: 'submitted', delivered: true, attempts: 1 })
    expect(r.readyWaitMs!).toBeGreaterThanOrEqual(YOUNG_READY_STABLE_MS - 100)
    expect(r.readyWaitMs!).toBeLessThan(YOUNG_READY_STABLE_MS + LOAD_SLACK_MS + 1000)
    expect((await truth(s, text)).enters).toBe(1)
  }, 30000)

  it('E2: never ready within the cap (default 15s) → not-ready after ≈ 15s, nothing typed', async () => {
    const s = await startTui('normal', { FAKE_TUI_BOOT_MS: 40000 }, false)
    for (let i = 0; i < 50 && !(await capturePane(s)).includes('booting...'); i++) await sleep(100)
    const text = multiLine('Tyw03', 3)
    const t0 = Date.now()
    const r = await sendWithRetry(s, text)
    const took = Date.now() - t0
    expect(r).toMatchObject({ outcome: 'not-ready', reason: 'not-ready', delivered: false, attempts: 0, success: true })
    expect(r.readyWaitMs!).toBeGreaterThanOrEqual(YOUNG_READY_WAIT_MS)
    // hard upper bound: the cap + one poll/capture under load
    expect(took).toBeLessThan(YOUNG_READY_WAIT_MS + LOAD_SLACK_MS)
    // nothing pasted, no Enter (the booting fake discards input, so its counters can't tell)
    expect(r).toMatchObject({ echoSeen: false, enterRetries: 0 })
    expect(await capturePane(s)).not.toContain('Tyw03')
  }, 40000)

  it('E2: custom cap (youngReadyWaitMs 2000) → not-ready within ≈ 2s', async () => {
    const s = await startTui('normal', { FAKE_TUI_BOOT_MS: 20000 }, false)
    for (let i = 0; i < 50 && !(await capturePane(s)).includes('booting...'); i++) await sleep(100)
    const t0 = Date.now()
    const r = await sendWithRetry(s, multiLine('Tyw04', 3), { youngReadyWaitMs: 2000 })
    const took = Date.now() - t0
    expect(r).toMatchObject({ outcome: 'not-ready', reason: 'not-ready', attempts: 0 })
    expect(took).toBeGreaterThanOrEqual(2000)
    expect(took).toBeLessThan(2000 + LOAD_SLACK_MS)
  }, 30000)

  it('E2: young session with a dialog open → lost/dialog-open at once (no wait), nothing typed', async () => {
    const s = await startTui('dialog', {}, false)
    for (let i = 0; i < 50 && !(await capturePane(s)).includes('Do you want to proceed'); i++) await sleep(100)
    const r = await sendWithRetry(s, multiLine('Tyw05', 3)) // young, default wait on
    expect(r).toMatchObject({ outcome: 'lost', reason: 'dialog-open', delivered: false, attempts: 0 })
    expect(r.totalMs!).toBeLessThan(ONE_LOOK_MAX_MS)
    expect(await capturePane(s)).toContain('dialog-input: 0')
  }, 30000)

  it('E2: young session with a human draft in the box → waits for it to settle, then pastes onto it (0.5.2)', async () => {
    const s = await startTui('normal')
    await sendText(s, 'a draft someone is writing ')
    await waitInBox(s, 'a draft someone is writing')
    const r = await sendWithRetry(s, multiLine('Tyw06', 3))
    expect(r).toMatchObject({ outcome: 'submitted', boxState: 'other', attempts: 1 })
    expect((await truth(s, multiLine('Tyw06', 3))).enters).toBe(1)
  }, 30000)

  it('E2: young plain shell (cat) → no wait, legacy path as before', async () => {
    const s = await startCat()
    const r = await sendWithRetry(s, 'Tyw07 hello', { skipVerify: true })
    expect(r.readyWaitMs).toBeNull()
    expect(r.method).toBe('none')
  }, 30000)

  it('paste never echoes → lost/no-echo within ~1.5s, no Enter, no re-paste', async () => {
    const s = await startTui('deaf')
    const text = multiLine('Tdeaf01', 3)
    const r = await sendWithRetry(s, text, OLD)
    expect(r).toMatchObject({ outcome: 'lost', reason: 'no-echo', delivered: false, attempts: 0 })
    expect(r.totalMs!).toBeLessThan(NO_ECHO_MAX_MS)
    let pane = await capturePane(s)
    for (let i = 0; i < 20 && !/deaf \d+/.test(pane); i++) { await sleep(50); pane = await capturePane(s) }
    expect(/enters (\d+)/.exec(pane)?.[1]).toBe('0')
    // exactly one paste reached the target (bracketed: text + 12 marker bytes)
    expect(Number(/deaf (\d+)/.exec(pane)?.[1])).toBe(Buffer.byteLength(text) + 12)
  }, 30000)

  it('key Enter path: sendEnterWithVerify does not claim delivery while text is in the box', async () => {
    const s = await startTui('ignore-all-enter')
    const text = 'Tkey01 pending message in box'
    await sendText(s, text)
    await waitInBox(s, text)
    const r = await sendEnterWithVerify(s, text)
    const t = await expectNoFalseVerified(s, text, r.verified)
    expect(t.inBox).toBe(true)
    expect(r).toMatchObject({ verified: false, outcome: 'stuck' })
    expect(r.totalMs!).toBeLessThan(SEND_MAX_MS)
  }, 30000)

  it('key Enter path: submitted when the Enter is accepted', async () => {
    const s = await startTui('normal')
    const text = 'Tkey02 pending message in box'
    await sendText(s, text)
    await waitInBox(s, text)
    const r = await sendEnterWithVerify(s, text)
    const t = await expectNoFalseVerified(s, text, r.verified)
    expect(t.inTranscript).toBe(true)
    expect(r.outcome).toBe('submitted')
  }, 30000)

  for (const mode of ['dialog', 'dialog-ruled']) {
    it(`${mode}: dialog open → lost/dialog-open at once, nothing typed`, async () => {
      const s = await startTui(mode, {}, false)
      await sleep(500)
      const r = await sendWithRetry(s, multiLine('Tdlg01', 3))
      expect(r).toMatchObject({ success: true, delivered: false, verified: false, outcome: 'lost', reason: 'dialog-open', attempts: 0 })
      expect(r.totalMs!).toBeLessThan(ONE_LOOK_MAX_MS)
      await sleep(300)
      let pane = await capturePane(s)
      for (let i = 0; i < 20 && !/dialog-input: \d+/.test(pane); i++) { await sleep(50); pane = await capturePane(s) }
      expect(pane).toContain('dialog-input: 0')
    }, 30000)
  }

  it('unobservable CLI (cat) → legacy method, delivered unknown', async () => {
    const s = await startCat()
    const r = await sendWithRetry(s, 'Tcat01 hello', { verifyDelay: 200 })
    expect(r).toMatchObject({ success: true, method: 'legacy', delivered: null, outcome: 'unknown' })
  }, 30000)
})

/**
 * H1 (QA 2026-10-30): send must look at the input box before pasting. A resend after 'stuck'
 * (the normal fail-fast retry) used to paste a second copy onto the first → one merged submission
 * reported as submitted; a human draft got merged into our message the same way.
 */
describe.skipIf(SKIP_E2E)('send: occupied input box (H1, real tmux)', () => {
  /** occurrences of `s` in the whitespace-stripped pane */
  const occ = (pane: string, s: string) => stripWs(pane).split(stripWs(s)).length - 1

  it('stuck → same text sent again → Enter only (no 2nd paste) → submitted once', async () => {
    const s = await startTui('ignore-first-enter')
    const text = multiLine('Tres01', 3)
    const r1 = await sendWithRetry(s, text, OLD)
    expect(r1.outcome).toBe('stuck')
    const r2 = await sendWithRetry(s, text, OLD)
    expect(r2).toMatchObject({ outcome: 'submitted', delivered: true, reusedBox: true, boxState: 'ours', attempts: 1 })
    const t = await expectNoFalseVerified(s, text, r2.verified)
    expect(t.inTranscript).toBe(true)
    expect(t.enters).toBe(2)
    // one submission, not two copies merged: the first line appears exactly once on screen
    expect(occ(await capturePane(s), 'Tres01 please reply OK.')).toBe(1)
    expect(r2.totalMs!).toBeLessThan(SEND_MAX_MS)
  }, 30000)

  it('stuck → resent while still not accepted → stuck again, text in the box ONCE', async () => {
    const s = await startTui('ignore-all-enter')
    const text = multiLine('Tres02', 3)
    expect((await sendWithRetry(s, text, OLD)).outcome).toBe('stuck')
    const r2 = await sendWithRetry(s, text, OLD)
    expect(r2).toMatchObject({ outcome: 'stuck', delivered: false, reusedBox: true })
    const b = claudeBox(await capturePane(s))!
    expect(occ(b.text, 'Tres02 please reply OK.')).toBe(1)
    expect((await truth(s, text)).enters).toBe(2)
  }, 30000)

  // 0.5.2 (owner decision 2026-11-04): other text is pasted onto, not refused
  it('human draft in the box → pasted onto it, one Enter, ONE submission carrying both', async () => {
    const s = await startTui('normal')
    await sendText(s, 'HUMANDRAFT half typed ')
    await waitInBox(s, 'HUMANDRAFT half typed')
    const text = 'Tdraft01 agent message'
    const r = await sendWithRetry(s, text, OLD)
    expect(r).toMatchObject({ success: true, delivered: true, outcome: 'submitted', boxState: 'other', attempts: 1 })
    expect(r.reason).toBeUndefined()
    const t = await expectNoFalseVerified(s, text, r.verified)
    expect(t.enters).toBe(1)
    const above = stripWs(claudeBox(await capturePane(s))!.above)
    expect(above).toContain(stripWs('HUMANDRAFT half typed Tdraft01 agent message'))
    expect(occ(above, 'Tdraft01')).toBe(1)
  }, 30000)

  it('human draft + target ignores the Enter → stuck (the draft does not make it look submitted)', async () => {
    const s = await startTui('ignore-all-enter')
    await sendText(s, 'HUMANDRAFT2 ')
    await waitInBox(s, 'HUMANDRAFT2')
    const text = 'Tdraft03 agent message'
    const r = await sendWithRetry(s, text, OLD)
    expect(r).toMatchObject({ outcome: 'stuck', delivered: false, verified: false, boxState: 'other', attempts: 1 })
    const t = await truth(s, text)
    expect(t.inBox).toBe(true)
    expect(t.enters).toBe(1)
  }, 30000)
})

/** M2: a dialog after the Enter is 'unknown' with a reason — not 'stuck', not 'submitted'. */
describe.skipIf(SKIP_E2E)('send: dialog after the Enter (M2, real tmux)', () => {
  it.each(['dialog-after-enter', 'ruled-dialog-after-enter'])('%s → unknown / dialog-after-enter, delivered null', async (mode) => {
    const s = await startTui(mode)
    const r = await sendWithRetry(s, 'Tdlg01 message then a dialog', OLD)
    expect(r).toMatchObject({
      success: true, outcome: 'unknown', reason: 'dialog-after-enter', delivered: null, verified: false,
      dialog: true, method: 'observed', attempts: 1,
    })
    expect(r.totalMs!).toBeLessThan(SEND_MAX_MS)
  }, 30000)
})

/** M7: opt-in response-end wait (default off — fail-fast unchanged). */
describe.skipIf(SKIP_E2E)('send: opt-in response wait (M7, real tmux)', () => {
  it('default: no wait, no `response`', async () => {
    const s = await startTui('normal')
    const r = await sendWithRetry(s, 'Trsp00 no wait', OLD)
    expect(r.outcome).toBe('submitted')
    expect(r.response).toBeUndefined()
  }, 30000)

  it('queued behind a busy turn → waits until the turn is over and the queue is gone → done (idle-after-busy)', async () => {
    const s = await startTui('normal', { FAKE_TUI_BUSY_MS: 4000, FAKE_TUI_QUEUE_DELAY_MS: 300 })
    const r = await sendWithRetry(s, 'Trsp01 queued then answered', { ...OLD, waitResponseMs: 10000, responsePollInterval: 100 })
    expect(r).toMatchObject({ outcome: 'queued', delivered: true })
    expect(r.response).toMatchObject({ end: 'done', by: 'idle-after-busy', busySeen: true })
    const pane = await capturePane(s)
    expect(pane).not.toMatch(/esc to interrupt/)
  }, 30000)

  it('an idle target that never shows busy nor an end-of-turn line → timeout at the cap; delivery unchanged', async () => {
    const s = await startTui('normal')
    const r = await sendWithRetry(s, 'Trsp02 no turn', { ...OLD, waitResponseMs: 1500, responsePollInterval: 100 })
    expect(r).toMatchObject({ outcome: 'submitted', delivered: true })
    expect(r.response).toMatchObject({ end: 'timeout', busySeen: false })
    expect(r.response!.waitedMs).toBeGreaterThanOrEqual(1500)
    expect(r.response!.waitedMs).toBeLessThan(1500 + LOAD_SLACK_MS)
  }, 30000)
})
