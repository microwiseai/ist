/**
 * stall — Layer 2 stall backstop (pure decision logic).
 *
 * Problem: smon only reacts (handlePermission) when the detection-server
 * classifies a session as 'waiting'. If the server never flags an unrecognized
 * UI, the session can sit in a silent, indefinite stall with no auto-approve and
 * no escalation (the 'waiting'-gated safety net never fires).
 *
 * This backstop watches for a screen that has NOT changed for a while while the
 * agent is alive and NOT in any state the CLI adapter recognizes. That specific
 * combination — static + alive + adapter-says-nothing — is the signature of an
 * unknown UI the server missed. It only ever emits a single, non-committal
 * escalation (never blocks, never sends keys).
 *
 * This module is PURE (no I/O) so the state machine — reset / re-arm / throttle /
 * conservative gating — is fully unit-testable. The monitor performs the I/O
 * (capture screen, liveness, adapter re-check) and applies the outcome.
 */

/**
 * CLI-adapter re-check of a screen, injected by the consumer (smon-cli) so
 * smon-core stays independent of @ist/sbot. All-false = "adapter recognizes
 * nothing" = candidate unknown-static state.
 */
export interface StallEvaluation {
  /** Adapter thinks the CLI is actively working (isToolRunning || isThinking). */
  active: boolean
  /** Adapter recognizes a permission/question prompt on screen. */
  promptLike: boolean
  /** Adapter recognizes a clean idle/stopped state (ready for input). */
  cleanIdle: boolean
}

/**
 * Returns the adapter re-check, or null when the session's CLI cannot be
 * evaluated (no registered provider) — in which case the backstop DEFERS
 * (stays off) rather than risk a blind false positive. So only adapter-backed
 * sessions (e.g. codex) are eligible to trigger the stall alert.
 */
export type StallEvaluator = (session: string, screen: string) => StallEvaluation | null

export interface StallSignals {
  now: number
  /** Hash of the currently-captured screen. */
  screenHash: string
  /** Previously-recorded screen hash (null on first observation). */
  prevHash: string | null
  /** When the screen last changed (null on first observation). */
  screenChangeAt: number | null
  /** When we last emitted a stall alert for the current static episode (null = none). */
  lastAlert: number | null
  /** Stall threshold in ms; <= 0 disables the backstop entirely (opt-in). */
  stallThreshold: number
  /** Is the agent process alive? */
  alive: boolean
  /** Server's primary status ('idle' | 'active' | 'waiting' | ...), if known. */
  serverPrimary: string | undefined
  /** Adapter re-check, or null when no evaluator is injected (backstop stays off). */
  evaluation: StallEvaluation | null
}

export type StallOutcome =
  /** Backstop disabled (threshold <= 0). */
  | { kind: 'disabled' }
  /** Screen changed (or first sight) → record new hash/changeAt, clear any alert. */
  | { kind: 'reset'; changeAt: number }
  /** Static but conditions not (yet) met to alert. */
  | { kind: 'hold'; reason: string }
  /** Fire ONE conservative escalation and record lastAlert. */
  | { kind: 'alert'; staticForMs: number }

/**
 * Decide the stall outcome from the gathered signals. Pure.
 *
 * Conservative AND: alert only when the screen has been static past the
 * threshold AND we haven't already alerted this episode AND the agent is alive
 * AND the server isn't already handling it as 'waiting' AND an adapter evaluator
 * is present AND the adapter recognizes NONE of {active, promptLike, cleanIdle}.
 */
export function evaluateStall(s: StallSignals): StallOutcome {
  if (s.stallThreshold <= 0) return { kind: 'disabled' }

  // First observation or the screen changed → reset the static-timer and re-arm.
  if (s.prevHash === null || s.screenHash !== s.prevHash) {
    return { kind: 'reset', changeAt: s.now }
  }

  const staticForMs = s.screenChangeAt != null ? s.now - s.screenChangeAt : 0
  if (staticForMs < s.stallThreshold) return { kind: 'hold', reason: 'below-threshold' }

  // One alert per static episode (re-armed on screen change via 'reset').
  if (s.lastAlert !== null) return { kind: 'hold', reason: 'already-alerted' }

  if (!s.alive) return { kind: 'hold', reason: 'agent-not-alive' }

  // The 'waiting' path is already handled by the approval/safety-net flow.
  if (s.serverPrimary === 'waiting') return { kind: 'hold', reason: 'server-waiting' }

  // No adapter evaluator → keep the backstop off (avoid blind false positives).
  if (!s.evaluation) return { kind: 'hold', reason: 'no-evaluator' }

  // If the adapter recognizes the state, defer — this backstop targets ONLY
  // states no adapter recognizes (the unknown-UI gap).
  const e = s.evaluation
  if (e.active) return { kind: 'hold', reason: 'adapter-active' }
  if (e.promptLike) return { kind: 'hold', reason: 'adapter-prompt' }
  if (e.cleanIdle) return { kind: 'hold', reason: 'adapter-clean-idle' }

  return { kind: 'alert', staticForMs }
}

/** Cheap, stable string hash (djb2) — avoids storing full screens per session. */
export function hashScreen(screen: string): string {
  let h = 5381
  for (let i = 0; i < screen.length; i++) {
    h = ((h << 5) + h + screen.charCodeAt(i)) | 0
  }
  return (h >>> 0).toString(36)
}
