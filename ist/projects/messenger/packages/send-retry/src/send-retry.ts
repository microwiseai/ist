/**
 * Send with retry - core functionality
 *
 * FAIL-FAST (owner decision 2026-10-20): the messenger never waits. If a message can't be
 * delivered now, the call returns at once with the reason; whether/when to retry is the sender's
 * call. Only the minimum observation needed to confirm delivery is kept.
 *
 * Delivery is decided by reading the target CLI's INPUT BOX, not by "did the pane change"
 * (the legacy verifyDelivery() passed 98% of stuck messages). Evidence:
 * experiments/multiline-enter/RESULTS.md.
 *
 * Flow for observable CLIs (Claude Code, codex — input box parseable), worst case ≈ 5s:
 *  0. ONE look: dialog open → 'lost' (dialog-open). No input box → 'not-ready'. Nothing is pasted.
 *     EXCEPTION (owner decision 2026-10-30, E2 — the only wait in this module): a session younger
 *     than 10s (YOUNG_SESSION_MS; Claude draws the box before it accepts input) is waited for, at
 *     most YOUNG_READY_WAIT_MS (15s), until its input box is drawn and steady
 *     (YOUNG_READY_STABLE_MS) — then the normal flow below; not ready by then → 'not-ready'.
 *     A dialog during that wait is still 'lost' at once. Session age unknown → no wait.
 *     The box already holds exactly our message (an earlier send left it stuck) → handed to
 *     submitIfBox: Enter once, no second paste (`reusedBox`). Other text (a human draft, leftovers,
 *     our text + more) → pasted onto and submitted together (owner decision 2026-11-04, 0.5.2;
 *     0.5.0–0.5.1 refused with 'box-occupied'); the echo check compares with the pre-paste box.
 *  1. Bracketed paste (`paste-buffer -p`).
 *  2. Echo check ≤ 1.5s: Enter only once the message (or a `[Pasted text` fold) shows in the box.
 *     Not seen → 'lost' (no-echo), NO Enter, no re-paste.
 *  3. Enter ONCE (maxEnterRetries defaults to 0), then observe ≤ 3s:
 *     'submitted' (left the box) | 'queued' (busy target queued it) | 'stuck' (still in the box;
 *     reason 'busy' when the target was busy) | 'unknown' (no box readable at the end: reason
 *     'dialog-after-enter' or 'unobservable'). A stuck message is the sender's to handle
 *     (e.g. `imessenger submit`, or simply sending the same text again).
 *
 * Unknown CLIs (no parseable input box, not an agent CLI) keep the legacy diff verify, reported
 * as method: 'legacy' — callers must not treat its `verified` as proof of delivery.
 *
 * Library contract: stuck/lost/not-ready are SOFT failures — success stays true (tmux commands
 * worked), `delivered` is false and `outcome`/`reason` say why. Callers decide exit codes.
 */

import { checkSession, sessionCheckError, capturePane, pasteText, pasteTextBracketed, paneInfo, sendEnter, sleep } from './tmux.js'
import { verifyDelivery } from './verify.js'
import {
  type TargetCli, type BoxState, type BoxMatch, type Probes, makeProbes, inputBox, boxHasMessage, boxEchoed, classify,
  baselineCount, stripStyled, detectBusy, matchBox, dialogOpen, turnDoneCount,
} from './observer.js'
import { resolveCli } from './cli.js'
import { waitForResponse, RESPONSE_POLL_MS, type ResponseResult } from './response.js'

/** @internal kept here for submit.ts / old imports — lives in observer.ts */
export { dialogOpen }
import { submitIfBox } from './submit.js'

/** Echo check after the paste (minimum observation) */
export const ECHO_MS = 1500
/** Observation window after the Enter */
export const OBSERVE_MS = 3000
/** With maxEnterRetries > 0: time in the box (target not busy) before a re-Enter */
export const RE_ENTER_AFTER_MS = 800
/** A session younger than this may not accept input yet (its box may be drawn before it does) */
export const YOUNG_SESSION_MS = 10000
/**
 * Upper bound of the young-session readiness wait (owner decision 2026-10-30, E2: the one narrow
 * exception to the 2026-10-20 "never wait" rule). Measured from the start of the call.
 */
export const YOUNG_READY_WAIT_MS = 15000
/** During that wait the input box must be unchanged this long to count as ready */
export const YOUNG_READY_STABLE_MS = 1000

export type DeliveryOutcome =
  /** our text left the input box (box emptied / text appeared in transcript) */
  | 'submitted'
  /**
   * target was busy: our text left the box and is shown as a QUEUED message (Claude Code runs it
   * after the current turn). Delivered.
   */
  | 'queued'
  /** Enter pressed, our text is still in the input box at the end of the observation */
  | 'stuck'
  /** nothing delivered: a dialog was open, or the pasted text never showed in the box (no Enter) */
  | 'lost'
  /** target can't take input right now (no input box / booting) — nothing was pasted */
  | 'not-ready'
  /** not observable (legacy CLI, skipVerify, box unparseable after Enter) */
  | 'unknown'

export type DeliveryReason =
  /** a confirmation/selection dialog was open — nothing was pasted, no Enter */
  | 'dialog-open'
  /** pasted, but the text didn't show in the input box within 1.5s — no Enter */
  | 'no-echo'
  /** no input box, or the session is too young to take input — nothing was pasted */
  | 'not-ready'
  /** stuck while the target was busy (not queued within the observation window) */
  | 'busy'
  /**
   * @deprecated NO LONGER RETURNED since 0.5.2 (owner decision 2026-11-04): other text in the box
   * is pasted onto and submitted with ours. Kept for compatibility. 0.5.0–0.5.1: nothing pasted.
   */
  | 'box-occupied'
  /** after the Enter a dialog took over the screen — delivery can't be told (outcome 'unknown') */
  | 'dialog-after-enter'
  /** after the Enter no input box was readable (redraw) and no dialog — outcome 'unknown' */
  | 'unobservable'
  /**
   * has-session hit TMUX_CALL_TIMEOUT_MS (tmux overloaded/hung) — the session may exist; nothing
   * sent (`success: false`, outcome 'unknown'). A missing session has no reason (QA N2).
   */
  | 'tmux-timeout'

export type DeliveryMethod =
  /** input-box observation (claude/codex) — outcome is meaningful */
  | 'observed'
  /** legacy pane-diff verify — `verified` is NOT proof of delivery */
  | 'legacy'
  /** no verification performed (skipVerify) */
  | 'none'

export interface SendOptions {
  /**
   * Target CLI kind, if the caller knows it (session metadata, e.g. sesh config `cli`). Given →
   * screen / pane_current_command detection is skipped; absent (or not one of the three) →
   * detected as before. (0.5.1)
   */
  cli?: TargetCli
  /** Legacy: maximum verify-capture attempts (default: 3) */
  maxRetries?: number
  /** Legacy CLIs only: delay after paste before Enter (default: 300) */
  postPasteDelay?: number
  /** Legacy: delay after Enter before the first verify capture (default: 1500) */
  verifyDelay?: number
  /** Legacy: number of chars to check for verification (default: 30) */
  checkLength?: number
  /** Legacy: delay between verify re-captures (default: 500) */
  retryDelay?: number
  /** Skip post-Enter observation — paste + echo check + Enter only (default: false) */
  skipVerify?: boolean
  /** Use bracketed paste (default: true) */
  bracketed?: boolean
  /** Unique substring of the message used to find it on screen (default: derived from the text) */
  tag?: string
  /**
   * Extra Enters within the 3s window while our text is still in the box and the target is not
   * busy (default: 0 — a stuck message is reported, not retried)
   */
  maxEnterRetries?: number
  /** Poll interval for echo/observe, ms (default: 100) */
  pollInterval?: number
  /**
   * A session younger than this is "young" (default YOUNG_SESSION_MS = 10000): it is waited for
   * (see youngReadyWaitMs) instead of being sent to at once. 0 disables the age check.
   */
  youngSessionMs?: number
  /**
   * Young sessions only: wait at most this long (from the start of the call) for the input box to
   * be drawn and steady, then send; not ready by then → 'not-ready' (default YOUNG_READY_WAIT_MS =
   * 15000). 0 = no wait: a young session is 'not-ready' at once (0.5.0-beta.0/1 behaviour).
   */
  youngReadyWaitMs?: number
  /** Young-session wait: the box must be unchanged this long to count as ready (default 1000) */
  youngReadyStableMs?: number
  /**
   * Opt-in response-end wait (M7): after an observed `submitted` / `queued`, wait at most this long
   * for the target's turn to end (see `waitForResponse`); result in `SendResult.response`.
   * Default 0 = no wait (fail-fast, owner decision 2026-10-20).
   */
  waitResponseMs?: number
  /** Poll interval of the response wait, ms (default RESPONSE_POLL_MS = 400) */
  responsePollInterval?: number
}

export interface SendResult {
  /** tmux commands succeeded. NOT proof of delivery — see `delivered` / `outcome`. */
  success: boolean
  /** observed: number of Enters sent; legacy: verify captures used */
  attempts: number
  error?: string
  /**
   * observed: outcome === 'submitted'. legacy: the pane-diff verify result (unreliable — check
   * `method`). none: false.
   */
  verified?: boolean
  /** true = submitted/queued, false = stuck/lost/not-ready, null = unknown (legacy / skipVerify) */
  delivered?: boolean | null
  outcome?: DeliveryOutcome
  /** see DeliveryReason */
  reason?: DeliveryReason
  /** observed: what the input box held relative to our text at the one look (before pasting) */
  boxState?: BoxMatch
  /**
   * true: the box already held exactly our text (earlier stuck send) — NOT pasted again; Enter
   * pressed once via submitIfBox
   */
  reusedBox?: boolean
  /** observed: a dialog was seen after the Enter */
  dialog?: boolean
  method?: DeliveryMethod
  /** extra Enters sent because our text stayed in the input box (0 unless maxEnterRetries > 0) */
  enterRetries?: number
  /** target was busy (turn in progress) while observing */
  busy?: boolean
  /** detected target CLI */
  cli?: TargetCli
  /** message seen in the input box before Enter (observed only) */
  echoSeen?: boolean
  echoWaitMs?: number | null
  /** ms since tmux session creation (null if unknown) */
  sessionAgeMs?: number | null
  /** young-session readiness wait, ms (null = not waited: session not young / age unknown / wait off) */
  readyWaitMs?: number | null
  /** ms after the first Enter when our text was first seen out of the box */
  submittedAtMs?: number | null
  /** total time of the call, ms */
  totalMs?: number
  /** only with `waitResponseMs` > 0 and a submitted/queued message: how the response wait ended */
  response?: ResponseResult
  beforeContent?: string
  midContent?: string
  afterContent?: string
}

const now = () => Date.now()

/** submitted/queued → true, stuck/lost/not-ready → false, unknown → null */
function deliveredOf(o: DeliveryOutcome): boolean | null {
  if (o === 'submitted' || o === 'queued') return true
  if (o === 'unknown') return null
  return false
}

function lineCount(text: string): number {
  return text.length === 0 ? 0 : text.split('\n').length
}

/** @internal */
export interface ObserveResult {
  outcome: DeliveryOutcome
  enterRetries: number
  submittedAtMs: number | null
  afterContent: string
  /** target was busy (turn in progress) at some point while observing */
  busy: boolean
  /** a dialog showed up while observing */
  dialog: boolean
  /** outcome 'unknown' only: the last capture showed a dialog (vs. an unreadable redraw) */
  endDialog: boolean
}

/**
 * @internal shared with submit.ts.
 * Watch the input box for at most `windowMs` after an Enter. Never waits beyond the window.
 * A re-Enter (only with maxEnterRetries > 0) happens only while our text is still in the box
 * and the target has not been seen busy (a busy target may still be processing the first Enter).
 */
export async function observeAfterEnter(p: {
  sessionName: string
  cap: () => Promise<string>
  cli: TargetCli
  probes: Probes
  baseline: number
  maxEnterRetries: number
  pollInterval: number
  initial: string
  /** observation window, ms (default OBSERVE_MS) */
  windowMs?: number
}): Promise<ObserveResult> {
  const windowMs = p.windowMs ?? OBSERVE_MS
  const stuckPolls = 3
  const emptyPolls = 5
  const tStart = now()
  let tLastEnter = tStart
  let inBoxSince = 0
  let enterRetries = 0
  let inBoxStreak = 0
  let subStreak = 0
  let emptyStreak = 0
  let queuedStreak = 0
  let busySeen = false
  let dialogSeen = false
  let firstSubmittedMs: number | null = null
  let state: BoxState = 'IN_BOX'
  let afterContent = p.initial
  let endDialog = false
  const result = (outcome: DeliveryOutcome): ObserveResult =>
    ({ outcome, enterRetries, submittedAtMs: firstSubmittedMs, afterContent, busy: busySeen, dialog: dialogSeen, endDialog })

  for (;;) {
    await sleep(p.pollInterval)
    const el = now() - tStart
    afterContent = await p.cap()
    state = classify(p.cli, afterContent, p.probes, p.baseline)
    // A dialog drawn between the rules parses as a "box" without our text: it would read as EMPTY
    // (→ 'submitted' after a few polls) or, with older frames of our box in the scrollback above
    // it, as SUBMITTED. Such a box is no box. IN_BOX / QUEUED are kept (our text is still seen).
    // A real submit followed by a permission dialog is normally caught first (2 SUBMITTED polls).
    if ((state === 'EMPTY' || state === 'SUBMITTED') && dialogOpen(p.cli, afterContent)) state = 'NOBOX'
    const busy = detectBusy(p.cli, afterContent)
    if (busy) busySeen = true
    endDialog = state === 'NOBOX' && dialogOpen(p.cli, afterContent)
    if (endDialog) dialogSeen = true

    subStreak = state === 'SUBMITTED' ? subStreak + 1 : 0
    emptyStreak = state === 'EMPTY' ? emptyStreak + 1 : 0
    queuedStreak = state === 'QUEUED' ? queuedStreak + 1 : 0
    if (state === 'IN_BOX' && !busy) { if (inBoxStreak === 0) inBoxSince = now(); inBoxStreak++ } else inBoxStreak = 0
    if (state !== 'IN_BOX' && state !== 'NOBOX' && firstSubmittedMs === null) firstSubmittedMs = el
    if (state === 'IN_BOX') firstSubmittedMs = null

    if (queuedStreak >= 2) return result('queued')
    // Our text left the box: in the transcript, or the box has stayed empty.
    if (subStreak >= 2 || emptyStreak >= emptyPolls) return result('submitted')

    if (
      state === 'IN_BOX' && !busySeen && enterRetries < p.maxEnterRetries && inBoxStreak >= stuckPolls &&
      now() - Math.max(tLastEnter, inBoxSince) >= RE_ENTER_AFTER_MS
    ) {
      await sendEnter(p.sessionName)
      enterRetries++
      tLastEnter = now()
      inBoxStreak = 0
    }

    if (el >= windowMs) break
  }

  if (state === 'IN_BOX') return result('stuck')
  if (state === 'QUEUED') return result('queued')
  if (state === 'SUBMITTED' || state === 'EMPTY') return result('submitted')
  return result('unknown') // NOBOX: dialog / redraw — can't tell (endDialog says which)
}

/** @internal reason for an observed 'unknown' (no box at the end of the observation) */
export function unknownReason(o: ObserveResult): 'dialog-after-enter' | 'unobservable' {
  return o.endDialog ? 'dialog-after-enter' : 'unobservable'
}

/** foreground process could be an agent CLI (claude / codex / node-based) */
function maybeAgent(paneCommand: string | null): boolean {
  return /claude|codex|node/i.test(paneCommand ?? '')
}

/**
 * Young-session readiness wait (owner decision 2026-10-30, E2). Polls until the input box is drawn
 * and either unchanged for `stableMs` or the session is no longer young; a dialog ends the wait at
 * once (it won't go away by waiting). Gives up at `deadline` (absolute time).
 */
async function waitYoungReady(p: {
  cap: () => Promise<string>
  givenCli: TargetCli | undefined
  paneCommand: string | null
  pane: string
  createdMs: number
  youngSessionMs: number
  stableMs: number
  deadline: number
  pollInterval: number
}): Promise<{ ready: boolean; dialog: boolean; pane: string; cli: TargetCli }> {
  let pane = p.pane
  let stableText: string | null = null
  let stableSince = 0
  for (;;) {
    const cli = resolveCli(p.givenCli, pane, p.paneCommand)
    if (dialogOpen(cli, pane)) return { ready: false, dialog: true, pane, cli }
    const box = cli === 'other' ? null : inputBox(cli, pane)
    if (box) {
      if (now() - p.createdMs >= p.youngSessionMs) return { ready: true, dialog: false, pane, cli }
      if (box.text !== stableText) { stableText = box.text; stableSince = now() }
      else if (now() - stableSince >= p.stableMs) return { ready: true, dialog: false, pane, cli }
    } else {
      stableText = null
    }
    const left = p.deadline - now()
    if (left <= 0) return { ready: false, dialog: false, pane, cli }
    await sleep(Math.min(p.pollInterval, left))
    pane = await p.cap()
  }
}

/**
 * Send a message to a tmux session and determine the real delivery outcome — without waiting
 * (except the bounded young-session readiness wait, see the module header).
 * Tmux errors propagate. `success` stays true for stuck/lost/not-ready — check `delivered`.
 */
export async function sendWithRetry(
  sessionName: string,
  text: string,
  options: SendOptions = {}
): Promise<SendResult> {
  const {
    maxRetries = 3,
    postPasteDelay = 300,
    verifyDelay = 1500,
    checkLength = 30,
    retryDelay = 500,
    skipVerify = false,
    bracketed = true,
    maxEnterRetries = 0,
    pollInterval = 100,
    youngSessionMs = YOUNG_SESSION_MS,
    youngReadyWaitMs = YOUNG_READY_WAIT_MS,
    youngReadyStableMs = YOUNG_READY_STABLE_MS,
    waitResponseMs = 0,
    responsePollInterval = RESPONSE_POLL_MS,
  } = options

  const t0 = now()
  const sc = await checkSession(sessionName)
  if (sc !== 'exists') {
    return {
      success: false, attempts: 0, error: sessionCheckError(sessionName, sc),
      delivered: false, outcome: 'unknown', method: 'none', totalMs: now() - t0,
      ...(sc === 'timeout' ? { reason: 'tmux-timeout' as const } : {}),
    }
  }

  const info = await paneInfo(sessionName)
  const sessionAgeMs = info.sessionCreatedMs != null ? Math.max(0, t0 - info.sessionCreatedMs) : null
  let young = sessionAgeMs != null && sessionAgeMs < youngSessionMs
  const cap = async () => stripStyled(await capturePane(sessionName, Math.max(300, lineCount(text) + 100), true))
  const probes = makeProbes(text, options.tag)
  const paste = () => bracketed ? pasteTextBracketed(sessionName, text) : pasteText(sessionName, text)

  // ---- one look ----
  let beforeContent = await cap()
  let cli = resolveCli(options.cli, beforeContent, info.paneCommand)
  let readyWaitMs: number | null = null
  // Young session (E2): wait, bounded, for the box instead of refusing at once. Only for a screen
  // that is (or may become) an agent CLI's — a young shell / cat keeps the legacy path.
  if (young && youngReadyWaitMs > 0 && info.sessionCreatedMs != null && (cli !== 'other' || maybeAgent(info.paneCommand))) {
    const w = await waitYoungReady({
      cap, givenCli: options.cli, paneCommand: info.paneCommand, pane: beforeContent, createdMs: info.sessionCreatedMs,
      youngSessionMs, stableMs: youngReadyStableMs, deadline: t0 + youngReadyWaitMs, pollInterval,
    })
    readyWaitMs = now() - t0
    beforeContent = w.pane
    cli = w.cli
    // ready → the age refusal is done; not ready → the checks below refuse (dialog-open /
    // not-ready), since a young session that isn't ready keeps `young`
    if (w.ready) young = false
  }
  const common = { cli, sessionAgeMs, readyWaitMs, beforeContent }
  const fail = (outcome: DeliveryOutcome, reason: DeliveryReason, extra: Partial<SendResult> = {}): SendResult => ({
    ...common, success: true, attempts: 0, verified: false, delivered: false, outcome, reason,
    method: 'observed', enterRetries: 0, echoSeen: false, ...extra, totalMs: now() - t0,
  })

  // Opt-in response-end wait (M7) after a delivered, observed send. Baseline = end-of-turn lines
  // in the PRE-send capture (never anchored on our text).
  const turnBaseline = turnDoneCount(beforeContent)
  const withResponse = async (r: SendResult): Promise<SendResult> => {
    if (waitResponseMs <= 0 || r.method !== 'observed' || (r.outcome !== 'submitted' && r.outcome !== 'queued')) return r
    const response = await waitForResponse(sessionName, {
      cli, baselineTurnDone: turnBaseline, queued: r.outcome === 'queued', busySeen: r.busy === true, timeoutMs: waitResponseMs,
      pollInterval: responsePollInterval, cap,
    })
    return { ...r, response, totalMs: now() - t0 }
  }

  // Dialog open (permission / trust / selection menu): typing would answer it.
  if (dialogOpen(cli, beforeContent)) return fail('lost', 'dialog-open')

  const box = cli === 'other' ? null : inputBox(cli, beforeContent)
  if (!box) {
    // An agent CLI without a readable box (booting / redrawing) can't take input now.
    if (cli !== 'other' || (young && maybeAgent(info.paneCommand))) return fail('not-ready', 'not-ready')
  } else if (young) {
    // Claude draws the box seconds before it processes input (RESULTS.md: pastes lost / echoed
    // late at boot) — refuse rather than leave text half-delivered.
    return fail('not-ready', 'not-ready')
  }

  const observable = !!box && probes.head.length > 0
  if (!observable) {
    // ---- legacy path (unknown CLIs; unchanged behaviour, flagged as legacy) ----
    const checkText = text.slice(0, checkLength)
    await paste()
    if (postPasteDelay > 0) await sleep(postPasteDelay)
    const midContent = await capturePane(sessionName)
    await sendEnter(sessionName)
    const legacy = { ...common, success: true, delivered: null, outcome: 'unknown' as const, enterRetries: 0, midContent }
    if (skipVerify) return { ...legacy, attempts: 1, verified: false, method: 'none', totalMs: now() - t0 }
    await sleep(verifyDelay)
    let base = midContent
    let afterContent = midContent
    for (let i = 0; i < maxRetries; i++) {
      afterContent = await capturePane(sessionName)
      if (verifyDelivery(base, afterContent, checkText).verified) {
        return { ...legacy, attempts: i + 1, verified: true, method: 'legacy', afterContent, totalMs: now() - t0 }
      }
      base = afterContent
      if (i < maxRetries - 1 && retryDelay > 0) await sleep(retryDelay)
    }
    return { ...legacy, attempts: maxRetries, verified: false, method: 'legacy', afterContent, totalMs: now() - t0 }
  }

  // ---- observed path ----
  // Exactly ours → Enter only (no double paste). Other text (0.5.2) → pasted onto, one submission.
  const boxState = matchBox(cli, box.text, text)
  if (boxState === 'ours') {
    // An earlier send left exactly this text stuck: Enter once instead of pasting it twice.
    const r = await submitIfBox(sessionName, text, { pollInterval })
    const map: Record<string, { outcome: DeliveryOutcome; reason?: DeliveryReason }> = {
      submitted: { outcome: 'submitted' },
      queued: { outcome: 'queued' },
      stuck: { outcome: 'stuck', reason: r.busy ? 'busy' : undefined },
      unknown: { outcome: 'unknown', reason: r.reason as DeliveryReason },
      // the screen changed between our look and submitIfBox's checks (nothing pressed)
      dialog: { outcome: 'lost', reason: 'dialog-open' },
      // box stopped being exactly ours before the Enter — nothing pressed, sender may retry
      mismatch: { outcome: 'not-ready', reason: 'not-ready' },
      unobservable: { outcome: 'not-ready', reason: 'not-ready' },
    }
    const m = map[r.outcome]
    return withResponse({
      ...common, success: true, attempts: r.enterPressed ? 1 : 0, verified: m.outcome === 'submitted',
      delivered: deliveredOf(m.outcome), outcome: m.outcome, reason: m.reason, method: 'observed',
      boxState: r.outcome === 'mismatch' && r.boxState !== 'queued' ? r.boxState : 'ours', reusedBox: true,
      enterRetries: 0, busy: r.busy, dialog: r.dialog, echoSeen: true, echoWaitMs: 0,
      submittedAtMs: r.submittedAtMs ?? null, totalMs: now() - t0,
    })
  }

  const baseline = baselineCount(cli, beforeContent, probes)
  await paste()
  const tEcho = now()
  let echoPane = ''
  let echoSeen = false
  for (;;) {
    echoPane = await cap()
    const b = inputBox(cli, echoPane)
    // occupied box: only MORE of our text than before the paste counts (old content is no echo)
    if (b && (boxState === 'empty' ? boxHasMessage(b.text, probes) : boxEchoed(box.text, b.text, probes))) { echoSeen = true; break }
    if (now() - tEcho >= ECHO_MS) break
    await sleep(pollInterval)
  }
  if (!echoSeen) return fail('lost', 'no-echo', { echoWaitMs: null, midContent: echoPane })
  const echoWaitMs = now() - tEcho
  await sleep(150)
  const midContent = await cap()

  await sendEnter(sessionName)

  if (skipVerify) {
    return {
      ...common, success: true, attempts: 1, verified: false, delivered: null, outcome: 'unknown',
      method: 'none', enterRetries: 0, echoSeen: true, echoWaitMs, midContent, totalMs: now() - t0,
    }
  }

  const obs = await observeAfterEnter({
    sessionName, cap, cli, probes, baseline, maxEnterRetries, pollInterval, initial: midContent,
  })
  return withResponse({
    ...common,
    success: true,
    attempts: 1 + obs.enterRetries,
    verified: obs.outcome === 'submitted',
    delivered: deliveredOf(obs.outcome),
    outcome: obs.outcome,
    reason: obs.outcome === 'stuck' && obs.busy ? 'busy' : obs.outcome === 'unknown' ? unknownReason(obs) : undefined,
    method: 'observed',
    boxState,
    enterRetries: obs.enterRetries,
    busy: obs.busy,
    dialog: obs.dialog,
    echoSeen: true,
    echoWaitMs,
    submittedAtMs: obs.submittedAtMs,
    midContent,
    afterContent: obs.afterContent,
    totalMs: now() - t0,
  })
}

/**
 * Send text only (no Enter, no retry)
 * Useful for composing multi-line messages
 */
export async function sendText(
  sessionName: string,
  text: string
): Promise<{ success: boolean; error?: string }> {
  const sc = await checkSession(sessionName)
  if (sc !== 'exists') return { success: false, error: sessionCheckError(sessionName, sc) }

  try {
    await pasteText(sessionName, text)
    return { success: true }
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

/**
 * Send Enter only, then determine whether the message (identified by `msgPrefix`) left the
 * input box within 3s. Observed when the box parses and currently holds the message; legacy
 * otherwise. No re-Enter by default (maxEnterRetries 0). Failure is soft: success=true,
 * delivered=false.
 */
export async function sendEnterWithVerify(
  sessionName: string,
  msgPrefix: string,
  options: Omit<SendOptions, 'postPasteDelay'> = {}
): Promise<SendResult> {
  const {
    maxRetries = 3,
    verifyDelay = 1500,
    checkLength = 30,
    retryDelay = 500,
    skipVerify = false,
    maxEnterRetries = 0,
    pollInterval = 100,
  } = options

  const t0 = now()
  const sc = await checkSession(sessionName)
  if (sc !== 'exists') {
    return {
      success: false, attempts: 0, error: sessionCheckError(sessionName, sc),
      delivered: false, outcome: 'unknown', method: 'none', totalMs: now() - t0,
      ...(sc === 'timeout' ? { reason: 'tmux-timeout' as const } : {}),
    }
  }

  const info = await paneInfo(sessionName)
  const cap = async () => stripStyled(await capturePane(sessionName, 300, true))
  const beforeContent = await cap()
  const cli = resolveCli(options.cli, beforeContent, info.paneCommand)
  const probes = makeProbes(msgPrefix, options.tag)
  const box = cli === 'other' ? null : inputBox(cli, beforeContent)
  const observable = !!box && probes.head.length > 0 && boxHasMessage(box.text, probes)
  // legacy diff must compare like with like (visible pane, no scrollback)
  const legacyBase = observable ? '' : await capturePane(sessionName)

  await sendEnter(sessionName)

  if (skipVerify) {
    return {
      success: true, attempts: 1, verified: false, delivered: null, outcome: 'unknown', method: 'none',
      enterRetries: 0, cli, beforeContent, totalMs: now() - t0,
    }
  }

  if (observable) {
    const obs = await observeAfterEnter({
      sessionName, cap, cli, probes, baseline: baselineCount(cli, beforeContent, probes),
      maxEnterRetries, pollInterval, initial: beforeContent,
    })
    return {
      success: true,
      attempts: 1 + obs.enterRetries,
      verified: obs.outcome === 'submitted',
      delivered: deliveredOf(obs.outcome),
      outcome: obs.outcome,
      reason: obs.outcome === 'stuck' && obs.busy ? 'busy' : obs.outcome === 'unknown' ? unknownReason(obs) : undefined,
      method: 'observed',
      enterRetries: obs.enterRetries,
      busy: obs.busy,
      dialog: obs.dialog,
      echoSeen: true,
      submittedAtMs: obs.submittedAtMs,
      cli,
      beforeContent,
      afterContent: obs.afterContent,
      totalMs: now() - t0,
    }
  }

  // Legacy: re-capture only
  const checkText = msgPrefix.slice(0, checkLength)
  await sleep(verifyDelay)
  let base = legacyBase
  for (let i = 0; i < maxRetries; i++) {
    const afterContent = await capturePane(sessionName)
    if (verifyDelivery(base, afterContent, checkText).verified) {
      return {
        success: true, attempts: i + 1, verified: true, delivered: null, outcome: 'unknown',
        method: 'legacy', enterRetries: 0, cli, beforeContent, afterContent, totalMs: now() - t0,
      }
    }
    base = afterContent
    if (i < maxRetries - 1 && retryDelay > 0) await sleep(retryDelay)
  }
  return {
    success: true, attempts: maxRetries, verified: false, delivered: null, outcome: 'unknown',
    method: 'legacy', enterRetries: 0, cli, beforeContent, totalMs: now() - t0,
  }
}
