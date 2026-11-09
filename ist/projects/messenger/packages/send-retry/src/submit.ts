/**
 * submitIfBox — press Enter ONCE, and only if the target's input box holds exactly our message.
 *
 * For callers (smon, `imessenger submit`) that already pasted a message earlier and found it
 * still sitting in the box. One decision, no waiting, no retries, at most one Enter per call.
 * The message text is needed (not just a hash): the box shows wrapped text or a paste
 * placeholder, so matching uses the same normalisation/probes as send. Nothing is stored.
 *
 * Decision (each step without Enter on failure):
 *  1. dialog on screen                              → 'dialog'
 *  2. no readable input box (unknown CLI / NOBOX)   → 'unobservable'
 *  3. box ≠ exactly our message                     → 'mismatch' (boxState empty|other|extra)
 *     box empty but our message is in the QUEUE      → 'queued' (already delivered)
 *  4. re-capture twice (~50ms apart); every capture must pass 1–3 again
 *  5. Enter once → observe ≤ 3s (OBSERVE_MS; no re-Enter, no extension when busy) →
 *     'submitted' | 'queued' | 'stuck' (reason 'busy' if the target was busy, else 'stuck') |
 *     'unknown' (no box readable at the end: reason 'dialog-after-enter' or 'unobservable')
 *
 * Worst case ≈ 3.5s. Never waits for the target.
 *
 * Not atomic: a dialog or human keystroke in the tens of ms between the last capture and the
 * Enter can't be prevented (the double re-capture keeps that window small).
 */

import { checkSession, capturePane, paneInfo, sendEnter, sleep } from './tmux.js'
import {
  type TargetCli, type BoxMatch, makeProbes, inputBox, matchBox, queuedHasMessage, baselineCount,
  stripStyled,
} from './observer.js'
import { resolveCli } from './cli.js'
import { observeAfterEnter, dialogOpen, unknownReason } from './send-retry.js'

export type SubmitOutcome =
  /** Enter pressed and our text left the box (verified) */
  | 'submitted'
  /** our text is in the target's queue (busy) — already delivered; Enter not needed / not repeated */
  | 'queued'
  /** Enter pressed, our text is still in the box */
  | 'stuck'
  /** the box doesn't hold exactly our message — nothing pressed */
  | 'mismatch'
  /** a dialog is open — nothing pressed */
  | 'dialog'
  /** no readable input box (not claude/codex, or unparseable and no dialog) — nothing pressed */
  | 'unobservable'
  /**
   * Enter pressed, then no input box was readable at the end of the observation (a dialog —
   * reason 'dialog-after-enter' — or a redraw — reason 'unobservable'): can't tell. Not 'stuck'.
   */
  | 'unknown'

export type SubmitBoxState = BoxMatch | 'queued'

export interface SubmitOptions {
  /**
   * Target CLI kind, if the caller knows it (session metadata, e.g. sesh config `cli`). Given →
   * detection is skipped; absent (or not one of the three) → detected as before. (0.5.1)
   */
  cli?: TargetCli
  /** extra captures right before Enter that must all agree (default 2) */
  preEnterChecks?: number
  /** gap between those captures, ms (default 50) */
  preEnterIntervalMs?: number
  /** observation poll interval, ms (default 100) */
  pollInterval?: number
}

export interface SubmitResult {
  outcome: SubmitOutcome
  /** box content relative to our message at decision time (absent when no box was read) */
  boxState?: SubmitBoxState
  /** whether Enter was sent (at most once) */
  enterPressed: boolean
  /** 'verified' = submitted; 'sent' = queued; 'typed' = Enter pressed but text still in the box */
  stage?: 'verified' | 'sent' | 'typed'
  cli: TargetCli
  method: 'observed'
  /** a dialog was seen (before deciding, or after the Enter) */
  dialog: boolean
  /** target was busy while observing after the Enter */
  busy: boolean
  /**
   * 'no-session' | 'tmux-timeout' | 'dialog-open' | 'box-mismatch' | 'unobservable' | 'stuck' | 'busy' |
   * 'dialog-after-enter' (outcome 'unknown')
   */
  reason?: string
  /** total time of the call, ms */
  waitMs: number
  /** ms after the Enter when our text was first seen out of the box */
  submittedAtMs?: number | null
}

type Verdict =
  | { kind: 'ok'; cli: TargetCli; pane: string }
  | { kind: 'stop'; outcome: SubmitOutcome; boxState?: SubmitBoxState; cli: TargetCli; reason: string }

function judge(pane: string, paneCommand: string | null, text: string, givenCli: TargetCli | undefined): Verdict {
  const cli = resolveCli(givenCli, pane, paneCommand)
  if (dialogOpen(cli, pane)) return { kind: 'stop', outcome: 'dialog', cli, reason: 'dialog-open' }
  const box = cli === 'other' ? null : inputBox(cli, pane)
  if (!box) return { kind: 'stop', outcome: 'unobservable', cli, reason: 'unobservable' }
  const m = matchBox(cli, box.text, text)
  if (m === 'ours') return { kind: 'ok', cli, pane }
  if (m === 'empty' && queuedHasMessage(box.above, makeProbes(text))) {
    return { kind: 'stop', outcome: 'queued', boxState: 'queued', cli, reason: 'queued' }
  }
  return { kind: 'stop', outcome: 'mismatch', boxState: m, cli, reason: 'box-mismatch' }
}

export async function submitIfBox(sessionName: string, text: string, opts: SubmitOptions = {}): Promise<SubmitResult> {
  const { preEnterChecks = 2, preEnterIntervalMs = 50, pollInterval = 100 } = opts
  const t0 = Date.now()
  const base = { method: 'observed' as const, busy: false }

  const sc = await checkSession(sessionName)
  if (sc !== 'exists') {
    // 'tmux-timeout': has-session timed out — the session may exist (QA N2)
    return { ...base, outcome: 'unobservable', enterPressed: false, cli: 'other', dialog: false, reason: sc === 'timeout' ? 'tmux-timeout' : 'no-session', waitMs: Date.now() - t0 }
  }
  const info = await paneInfo(sessionName)
  const cap = async () => stripStyled(await capturePane(sessionName, Math.max(300, text.split('\n').length + 100), true))

  const stop = (v: Extract<Verdict, { kind: 'stop' }>): SubmitResult => ({
    ...base,
    outcome: v.outcome,
    boxState: v.boxState,
    enterPressed: false,
    stage: v.outcome === 'queued' ? 'sent' : undefined,
    cli: v.cli,
    dialog: v.outcome === 'dialog',
    reason: v.reason === 'queued' ? undefined : v.reason,
    waitMs: Date.now() - t0,
  })

  const before = await cap()
  let v = judge(before, info.paneCommand, text, opts.cli)
  if (v.kind === 'stop') return stop(v)
  const cli = v.cli
  for (let i = 0; i < preEnterChecks; i++) {
    await sleep(preEnterIntervalMs)
    v = judge(await cap(), info.paneCommand, text, opts.cli)
    if (v.kind === 'stop') return stop(v)
  }

  const probes = makeProbes(text)
  const baseline = baselineCount(cli, before, probes)
  await sendEnter(sessionName)
  const obs = await observeAfterEnter({
    sessionName, cap, cli, probes, baseline, maxEnterRetries: 0, pollInterval, initial: v.pane,
  })

  const outcome: SubmitOutcome =
    obs.outcome === 'submitted' ? 'submitted' : obs.outcome === 'queued' ? 'queued'
      : obs.outcome === 'unknown' ? 'unknown' : 'stuck'
  return {
    ...base,
    outcome,
    boxState: 'ours',
    enterPressed: true,
    // unknown: Enter pressed but where the text went is not known → no stage claimed
    stage: outcome === 'submitted' ? 'verified' : outcome === 'queued' ? 'sent' : outcome === 'stuck' ? 'typed' : undefined,
    cli,
    dialog: obs.dialog,
    busy: obs.busy,
    reason: outcome === 'stuck' ? (obs.busy ? 'busy' : 'stuck') : outcome === 'unknown' ? unknownReason(obs) : undefined,
    waitMs: Date.now() - t0,
    submittedAtMs: obs.submittedAtMs,
  }
}
