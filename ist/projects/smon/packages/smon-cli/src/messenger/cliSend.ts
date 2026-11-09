/**
 * The one way smon-cli runs the imessenger CLI (`imessenger send`), with the
 * sender recorded for the messenger event log (~/.ist/logs/messenger-events):
 *
 *   - env IST_MESSENGER_CALLER=smon-cli, IST_MESSENGER_FROM=smon:<id>
 *   - NO `--from` flag: the CLI accepts it on `send` only — cancel / key /
 *     approve / approve-key reject it ("Unsupported option", exit 1, nothing
 *     sent) — so the sender is passed by env on every imessenger command.
 *
 * The values are explicit and always set, so a daemon started from a manager's
 * pane never lets the inherited TMUX env make the manager look like the sender.
 *
 * Exit code 3 = "not delivered" (the text may already sit in the input box) —
 * callers must not retry it, or the same text piles up.
 */
import { execFileSync } from 'child_process'

export const MESSENGER_CALLER = 'smon-cli'
/** A new `send` may wait for the session to become ready (delivery survey: 30s was too short). */
export const MESSENGER_TIMEOUT_MS = 60_000
export const EXIT_UNDELIVERED = 3

/** `smon:<id>` — e.g. smon:<watch name>, smon:<manager> (self-watch), smon:gatekeeper. */
export function smonFrom(id: string): string {
  return `smon:${id}`
}

/** Name of a watch daemon (no own name exists): `watch-<notify target>`, or `watch`. Pure. */
export function watchNameFor(notifySession: string | undefined | null): string {
  return notifySession ? `watch-${notifySession}` : 'watch'
}

/** Sender for a watch daemon's input: a self-watch target is reported as its manager. */
export function watchFrom(o: { watchName: string; selfWatchManager?: string | null }): string {
  return smonFrom(o.selfWatchManager || o.watchName)
}

/** Child env: the explicit caller/from win over anything inherited. Pure. */
export function messengerEnv(from: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, IST_MESSENGER_CALLER: MESSENGER_CALLER, IST_MESSENGER_FROM: from }
}

/**
 * Daemon-wide sender: sets IST_MESSENGER_FROM / IST_MESSENGER_CALLER on the
 * process env (overwriting inherited values), so spawns that pass no env of
 * their own — smon-core's notifier `imessenger send` ([IDLE], escalations) —
 * carry the group sender instead of falling back to the inherited TMUX pane.
 * smon-approval still overrides FROM per call (self-watch → smon:<manager>).
 */
export function applyDaemonMessengerEnv(from: string, env: NodeJS.ProcessEnv = process.env): void {
  env.IST_MESSENGER_FROM = from
  env.IST_MESSENGER_CALLER = MESSENGER_CALLER
}

/** `imessenger send` argv — no new flags (the sender travels in env only). Pure. */
export function sendArgs(to: string, text: string): string[] {
  return ['send', to, text]
}

export type ExecFile = (file: string, args: string[], opts: { timeout: number; stdio: Array<'ignore' | 'pipe'>; env: NodeJS.ProcessEnv }) => unknown

/** Run `imessenger send <to> <text>` with the sender in env; throws on failure (see isUndelivered). */
export function imessengerSend(to: string, text: string, from: string, exec: ExecFile = execFileSync as unknown as ExecFile): void {
  exec('imessenger', sendArgs(to, text), {
    timeout: MESSENGER_TIMEOUT_MS,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: messengerEnv(from),
  })
}

/**
 * True when imessenger was killed by our timeout (ETIMEDOUT / SIGTERM): the
 * outcome is UNCERTAIN (it may have typed the text already) → never retry, log only.
 */
export function isTimedOut(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false
  const x = e as { code?: unknown; signal?: unknown }
  return x.code === 'ETIMEDOUT' || x.signal === 'SIGTERM'
}

/** Failure kind of an imessengerSend throw: 'undelivered' (exit 3) / 'uncertain' (timeout) never retried. */
export function sendFailureKind(e: unknown): 'undelivered' | 'uncertain' | 'fail' {
  return isUndelivered(e) ? 'undelivered' : isTimedOut(e) ? 'uncertain' : 'fail'
}

/** True when the error is imessenger's exit code 3 (not delivered → do not retry). */
export function isUndelivered(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { status?: unknown }).status === EXIT_UNDELIVERED
}
