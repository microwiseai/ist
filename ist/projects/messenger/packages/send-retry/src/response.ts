/**
 * Response-end wait (capability matrix M7, measured on Windows claude 2026-11-03/04).
 *
 * Opt-in only: the messenger stays fail-fast by default (owner decision 2026-10-20); a caller that
 * asks for it (`sendWithRetry({ waitResponseMs })` or this function) gets a bounded wait.
 *
 * The response has ended when EITHER
 *  A. busy was seen and then the box was idle (readable, not busy, no dialog) on
 *     `stableIdlePolls` (2) polls in a row — the "idle" right after the Enter (≈0.17 s, before
 *     claude starts) never counts, because busy has not been seen yet; or
 *  B. the number of end-of-turn lines ("✻ Sautéed for 1s · done") went up versus the PRE-SEND
 *     capture, and the target is not busy.
 * Never decided from our message text: a long paste shows as `[Pasted text #N +k lines]`, so a
 * text anchor lands on an older turn line and ends at once (0.18 s false end in M7).
 * A dialog (permission prompt) ends the wait as `dialog` — the turn is waiting for a human.
 *
 * Queued messages (target was busy): the running turn ends first, then ours runs. B then needs
 * two new end-of-turn lines, and A only counts once the queued block is gone from above the box.
 */

import { capturePane, sleep } from './tmux.js'
import { type TargetCli, stripStyled, inputBox, detectBusy, dialogOpen, turnDoneCount, queueShown } from './observer.js'

/** Poll interval of the response wait, ms (M7 measured at 100/400/1000 ms; 400 = PoC default) */
export const RESPONSE_POLL_MS = 400
/** Idle polls in a row (after busy) that end the wait */
export const RESPONSE_STABLE_IDLE_POLLS = 2

export type ResponseEnd =
  /** the turn ended (see `by`) */
  | 'done'
  /** a dialog is showing — the turn waits for an answer */
  | 'dialog'
  /** not ended within `timeoutMs` */
  | 'timeout'

export interface ResponseResult {
  end: ResponseEnd
  /** which rule ended it ('done' only) */
  by: 'idle-after-busy' | 'turn-done' | null
  /** the target was seen busy during the wait */
  busySeen: boolean
  /** ms spent waiting */
  waitedMs: number
  /** last capture (styled text stripped) */
  afterContent: string
}

export interface ResponseWaitOptions {
  /** CLI in the pane (default 'claude') */
  cli?: TargetCli
  /** turnDoneCount() of a capture taken BEFORE the message was sent (required for rule B) */
  baselineTurnDone: number
  /** the message was queued behind a running turn (see module header) */
  queued?: boolean
  /** busy was already seen (e.g. during the post-Enter observation) — rule A may fire at once */
  busySeen?: boolean
  /** upper bound, ms */
  timeoutMs: number
  pollInterval?: number
  stableIdlePolls?: number
  /** @internal capture override (tests / callers that already capture) */
  cap?: () => Promise<string>
}

/** Wait, bounded, for the target's turn to end. Capture errors propagate. */
export async function waitForResponse(sessionName: string, o: ResponseWaitOptions): Promise<ResponseResult> {
  const cli = o.cli ?? 'claude'
  const poll = o.pollInterval ?? RESPONSE_POLL_MS
  const stable = o.stableIdlePolls ?? RESPONSE_STABLE_IDLE_POLLS
  const needTurns = o.queued ? 2 : 1
  const cap = o.cap ?? (async () => stripStyled(await capturePane(sessionName, 300, true)))
  const t0 = Date.now()
  let busySeen = o.busySeen ?? false
  let idleRun = 0
  let pane = ''
  const res = (end: ResponseEnd, by: ResponseResult['by'] = null): ResponseResult =>
    ({ end, by, busySeen, waitedMs: Date.now() - t0, afterContent: pane })

  for (;;) {
    pane = await cap()
    if (dialogOpen(cli, pane)) return res('dialog')
    const busy = detectBusy(cli, pane)
    if (busy) { busySeen = true; idleRun = 0 }
    else if (inputBox(cli, pane) && !(o.queued && queueShown(cli, pane))) idleRun++
    else idleRun = 0
    if (!busy && turnDoneCount(pane) >= o.baselineTurnDone + needTurns) return res('done', 'turn-done')
    if (busySeen && idleRun >= stable) return res('done', 'idle-after-busy')
    const left = t0 + o.timeoutMs - Date.now()
    if (left <= 0) return res('timeout')
    await sleep(Math.min(poll, left))
  }
}
