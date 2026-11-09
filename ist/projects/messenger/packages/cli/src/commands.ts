/**
 * Input commands (send, cancel, key, approve, approve-key) with their event-log
 * line. Each command runs inside ONE `eventLog.scope` (via:'cli', event = command
 * name) and returns its exit code; the caller exits only after the scope has
 * written its line (see cli.ts). Nothing here calls process.exit.
 *
 * Everything that touches tmux / the detector is injected (CommandDeps), so the
 * logging contract is unit-testable without tmux.
 *
 * Log contract (README "Event log"):
 *  - ok  = exit code 0. Failure reasons: bad-args, no-session, guard-blocked,
 *          no-dialog, expect-mismatch, stuck, lost, dialog-open, error:<summary>.
 *  - send: stage typed|sent|verified (deliveryOf), attempts, holds, method, outcome,
 *          delivered, enterRetries, ready, readyWaitMs, echoSeen, dialog.
 *  - key / approve / approve-key: dialog, expect, expectMatched.
 */

import { createHash } from 'crypto'
import { parseSendArgs, parseApproveArgs, parseCancelArgs, parseSubmitArgs, scanLogMeta, LOG_VALUES, SEND_LOG_VALUES, SUBMIT_VALUES, SEND_USAGE, APPROVE_USAGE, CANCEL_USAGE, SUBMIT_USAGE } from './args.js'
import { parseApproveKeyArgs, approveKeyOps } from './approveKey.js'
import { checkSendAllowed, approveGuarded, EXIT_REJECTED_WAITING, EXIT_NO_DIALOG, type WaitingChecker, type GuardResult } from './sendGuard.js'
import { parseKeyArgs, runKeys, findOptionLine, KEY_USAGE, KEY_VALUES, EXIT_EXPECT_MISMATCH, DEPRECATION_WARNING, type KeyDeps, type RunResult, type ConfirmFailure } from './keyCommand.js'
import { recheckDialog, stableCapture, cleanupLeftover, dialogFingerprint, type ScreenDeps, type RecheckResult } from './dialogRecheck.js'
import { LockTimeout, type HeldLock } from './inputLock.js'
import { screenSig, parseCommandBlock, commandContains, type CommandBlock } from './dialogParse.js'
import {
  decideGate, escalationsFor, sessionAliases, EXIT_GATE_DENIED, APPROVERS_KEY,
  type GateDecision, type Identity, type LiveRead, type ApprovalConfig, type StableAllow,
} from './escalationGate.js'
import type { ConsumeResult } from './gateIo.js'
import type { SessionCli } from './sessionMeta.js'

/** send: target busy (input lock held by another process past the wait) */
export const EXIT_BUSY = 6
/**
 * Max wait for the per-target input lock. send / submit hold it while they watch delivery
 * (≤ ~30s), so waiting behind them takes longer. IST_MESSENGER_LOCK_WAIT_MS overrides all.
 */
export const LOCK_TIMEOUT_MS: Record<string, number> = { send: 45_000, submit: 45_000, default: 3_000 }

/** Lock wait for a command: $IST_MESSENGER_LOCK_WAIT_MS (positive integer ms) or the default. */
export function lockTimeoutMs(command: string, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.IST_MESSENGER_LOCK_WAIT_MS
  if (raw !== undefined && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim())
    if (Number.isSafeInteger(n) && n > 0) return n
  }
  return LOCK_TIMEOUT_MS[command] ?? LOCK_TIMEOUT_MS.default
}

export const EXIT_SUCCESS = 0
export const EXIT_ERROR = 1
/** send: typed but observed NOT delivered (stuck in the input box / lost). submit: stuck. */
export const EXIT_NOT_DELIVERED = 3
/** submit: the input box no longer holds exactly our text (empty / other / extra) */
export const EXIT_BOX_MISMATCH = 9

/** Escapes sent by `cancel` (passed explicitly so the log knows the keys). */
export const CANCEL_ESCAPES = 2

export const INPUT_COMMANDS = ['send', 'submit', 'cancel', 'key', 'approve', 'approve-key'] as const
export type InputCommand = (typeof INPUT_COMMANDS)[number]

export function isInputCommand(c: string): c is InputCommand {
  return (INPUT_COMMANDS as readonly string[]).includes(c)
}

// ── Injected dependencies ───────────────────────────────────────────────────

/** Subset of @ist/basic-messenger EventRecord used here. */
export interface LogRec {
  set(fields: Record<string, unknown>): void
  fail(reason: string): void
  succeed(): void
  addText(text: string): void
  addKeys(...keys: string[]): void
}

/** Subset of @ist/basic-messenger EventScopeContext used here. */
export interface LogCtx {
  event: string
  via: 'cli'
  to: string | null
  from?: string
  fromSrc?: 'flag'
  /** Always resolved by the CLI (never left to the lib, whose 'self' guess would name the CLI itself) */
  caller: string | null
  callerSrc: 'flag' | 'env' | 'parent' | null
  kind?: string
  /** @ist/messenger-cli version (the lib's `ver` is basic-messenger's) */
  cliVer: string | null
}

/** Inputs for the caller resolution (injected for tests). */
export interface CallerSources {
  env: NodeJS.ProcessEnv
  /** '<pkg>@<ver>' guessed from the parent's cmdline (guessIstCaller), or null */
  parentGuess(): string | null
}

export interface ResolvedSession {
  name: string
  tmuxSession: string
}

/** Subset of @ist/send-retry ≥0.5.0 SendResult used here. */
export interface SendRetryResult {
  /** tmux commands worked — NOT proof of delivery */
  success: boolean
  /** observed/none: Enters sent; legacy: verify captures */
  attempts?: number
  /** unreliable for method 'legacy'; use delivered/method */
  verified?: boolean
  error?: string
  /** true submitted/queued, false stuck/lost/not-ready, null unknown (legacy / skipVerify / unobservable) */
  delivered?: boolean | null
  /**
   * queued: in the busy target's queue — delivered, not yet run.
   * not-ready (0.5.0): no input box / booting — nothing pasted, no Enter. (send-retry 0.5.0–0.5.1
   * also refused a box holding other text with reason 'box-occupied'; ≥0.5.2 pastes onto it.)
   */
  outcome?: 'submitted' | 'queued' | 'stuck' | 'lost' | 'not-ready' | 'unknown'
  /** ≥0.5: target was busy after our Enter (no re-Enter then) */
  busy?: boolean
  /** 'box-occupied': never returned by send-retry ≥0.5.2 (kept for type compatibility) */
  reason?: 'dialog-open' | 'no-echo' | 'not-ready' | 'busy' | 'box-occupied' | 'dialog-after-enter' | 'unobservable' | 'tmux-timeout'
  /** 0.5.0: what the input box held relative to our text before pasting */
  boxState?: 'ours' | 'empty' | 'other' | 'extra'
  /** 0.5.0: the box already held exactly our text — not pasted again, Enter pressed once */
  reusedBox?: boolean
  method?: 'observed' | 'legacy' | 'none'
  enterRetries?: number
  echoSeen?: boolean
  repasteCount?: number
  ready?: boolean | null
  readyWaitMs?: number | null
}

/** Subset of @ist/send-retry ≥0.5.0 submitIfBox result used here. */
export interface SubmitResult {
  /** unknown (0.5.0): Enter pressed, then no input box readable (dialog-after-enter / unobservable) */
  outcome: 'submitted' | 'queued' | 'stuck' | 'mismatch' | 'dialog' | 'unobservable' | 'unknown'
  boxState?: 'ours' | 'empty' | 'other' | 'extra' | 'queued'
  enterPressed: boolean
  /** verified = submitted, sent = queued, typed = stuck */
  stage?: 'verified' | 'sent' | 'typed'
  cli?: string
  method?: string
  dialog?: boolean
  /** target was busy while observing after the Enter */
  busy?: boolean
  /** 'no-session' | 'tmux-timeout' | 'dialog-open' | 'box-mismatch' | 'unobservable' | 'stuck' | 'busy' | 'dialog-after-enter' */
  reason?: string
  waitMs?: number
}

export interface CommandDeps {
  resolve(target: string): Promise<ResolvedSession | null>
  /** @ist/send-retry submitIfBox: own tmux calls → the CLI accounts the Enter. */
  submitIfBox(tmuxSession: string, text: string, opts: { cli?: SessionCli }): Promise<SubmitResult>
  /** sesh config `cli` of the session (sessionMeta.ts); null = not set → send-retry detects */
  sessionCli(name: string): SessionCli | null
  /** Whole stdin as UTF-8 ('' when stdin is a terminal or empty). */
  readStdin(): Promise<string>
  /** Whole file as UTF-8 (send --file); rejects when it cannot be read */
  readFile(path: string): Promise<string>
  isSessionWaiting: WaitingChecker
  /** @ist/send-retry: own tmux calls → NOT accounted by the lib; we account. */
  sendWithRetry(tmuxSession: string, text: string, opts: { skipVerify: boolean; cli?: SessionCli }): Promise<SendRetryResult>
  /** Escape × N via basic's primitives (cancel.ts): basic accounts each Escape itself. */
  cancelOnly(tmuxSession: string, opts: { escapeCount: number }): Promise<{ success: boolean; error?: string }>
  /** @ist/basic-messenger tmux input primitives: account themselves inside a scope. */
  tmux: {
    sendKeys(s: string, text: string): Promise<void>
    sendText(s: string, text: string): Promise<void>
    sendKey(s: string, key: string): Promise<void>
    sendEnter(s: string): Promise<void>
  }
  /** Raw execFile key runner (keyCommand.ts): NOT accounted by the lib; we account. */
  keyDeps(tmuxSession: string): KeyDeps
  /** Visible pane text (dialog re-check) */
  capture(tmuxSession: string): Promise<string>
  /** send-retry detectDialog */
  detectDialog(pane: string): boolean
  /** Text of the input box (send-retry claudeBox), null if none */
  boxText(pane: string): string | null
  sleep(ms: number): Promise<void>
  /** Per-target input lock (inputLock.ts); throws LockTimeout */
  lock(tmuxSession: string, opts: { timeoutMs: number; cmd: string }): Promise<HeldLock>
  /** Escalation gate system access (gateIo.ts) */
  gate: {
    /** smon live files, merged (fresh only) */
    live(): LiveRead
    /** Caller identity from the process tree (pane ancestry / smon daemon) */
    identity(): Promise<Identity>
    /** istate global approval-approvers; null when missing / unreadable / malformed */
    config(): Promise<ApprovalConfig | null>
    /** Mark a stableAllow entry used */
    consume(entry: StableAllow, now: number): Promise<ConsumeResult>
    now(): number
  }
  callerSources: CallerSources
  /** @ist/messenger-cli version, recorded as `cliVer` */
  cliVer: string | null
  /** eventLog.scope */
  scope<T>(ctx: LogCtx, fn: (rec: LogRec) => Promise<T>): Promise<T>
  out(line: string): void
  err(line: string): void
}

// ── Helpers ─────────────────────────────────────────────────────────────────

interface Outcome {
  code: number
  /** Required when code !== 0 */
  reason?: string
  /** submit --json: what to report besides exit/reason */
  submit?: { outcome: string | null; boxState: string | null; stage: string | null }
}

const ok = (): Outcome => ({ code: EXIT_SUCCESS })
const fail = (code: number, reason: string): Outcome => ({ code, reason })

/** 'error:' + "<code>: <first line of message>", ≤200 chars in total. */
export function errorReason(e: unknown): string {
  let s: string
  try {
    const x = e as { code?: unknown; message?: unknown }
    const msg = String(x?.message ?? e).split('\n')[0]
    const code = x?.code != null && x.code !== '' ? `${x.code}: ` : ''
    s = code + msg
  } catch {
    s = 'unknown'
  }
  return ('error:' + s).slice(0, 200)
}

/** send-retry / cancel report a missing session as 'Session "x" does not exist'. */
function libFailure(error: string | undefined): string {
  if (error && /does not exist/.test(error)) return 'no-session'
  return errorReason(new Error(error || 'failed'))
}

function usage(deps: CommandDeps, lines: string[]): Outcome {
  for (const l of lines.filter((x, i, a) => a.indexOf(x) === i)) deps.err(l)
  return fail(EXIT_ERROR, 'bad-args')
}

/** Per run (keyed by its log record): the command and the locks to release when it ends. */
interface RunState {
  command: InputCommand
  held: HeldLock[]
}
const runs = new WeakMap<LogRec, RunState>()

/**
 * Resolve the target, then take its input lock (released when runCommand ends). Every input
 * command calls this before touching the session, so the lock covers guard + input.
 */
async function resolveOrFail(deps: CommandDeps, rec: LogRec, target: string): Promise<ResolvedSession | Outcome> {
  const session = await deps.resolve(target)
  if (!session) {
    deps.err(`Session '${target}' not found`)
    return fail(EXIT_ERROR, 'no-session')
  }
  if (session.tmuxSession !== target) rec.set({ toTmux: session.tmuxSession })
  const run = runs.get(rec)
  if (run) {
    const timeoutMs = lockTimeoutMs(run.command)
    try {
      const held = await deps.lock(session.tmuxSession, { timeoutMs, cmd: run.command })
      run.held.push(held)
      rec.set({ lockWaitMs: held.waitMs })
    } catch (e) {
      if (!(e instanceof LockTimeout)) throw e
      rec.set({ lockWaitMs: e.waitMs })
      deps.err(`Session '${target}' is busy: another imessenger command is typing into it` +
        `${e.holder ? ` (pid ${e.holder.pid}, ${e.holder.cmd})` : ''}; waited ${Math.round(e.waitMs / 100) / 10}s, nothing sent`)
      return fail(EXIT_BUSY, 'lock-timeout')
    }
  }
  return session
}

/** The target's CLI from its sesh config (logged as targetCli); null = send-retry detects it. */
function targetCli(deps: CommandDeps, rec: LogRec, session: ResolvedSession): SessionCli | null {
  let cli: SessionCli | null = null
  try { cli = deps.sessionCli(session.name) } catch { cli = null }
  if (cli) rec.set({ targetCli: cli })
  return cli
}

const isOutcome = (x: ResolvedSession | Outcome): x is Outcome => 'code' in x

export interface GuardOptions {
  verb?: string
  command: 'key' | 'approve' | 'approve-key'
  /** key --expect-command: checked on the start screen (exit 8, nothing sent) */
  expectCommand?: string
  /** Only Escape keys: never gated (reject / close) */
  rejectOnly?: boolean
}

export interface GuardedResult {
  refused?: Outcome
  /** Start screen (null when it could not be captured) */
  baseline: string | null
  /** The escalation gate's decision (allowed) */
  gate?: GateDecision & { allow: true }
}

/**
 * Approval/key guard (in this order, all before any key):
 *  1. start screen (always, also with --force)
 *  2. --expect-command on the start screen → exit 8 expect-command-mismatch
 *  3. escalation gate (escalationGate.ts) → exit 10 (--force does NOT skip it)
 *  4. open-dialog guard (detector, then screen) → exit 7; the ONLY check --force skips
 *  5. re-check right before the keys (dialogRecheck.ts) → exit 7 dialog-closed / dialog-changed
 * Records `dialog`, `dialogRecheck`, the gate fields; prints the refusal.
 * Runs with the target's input lock held (resolveOrFail). When `send` returns a string (the
 * literal text it typed, e.g. '1'), a leftover of exactly that text in the input box (the dialog
 * had closed) is deleted afterwards (cleanupLeftover → exit 7 dialog-closed).
 * `send` gets the last re-check screen (null when the re-check was skipped).
 */
async function guardedSend(
  deps: CommandDeps,
  rec: LogRec,
  target: string,
  session: ResolvedSession,
  force: boolean,
  send: (pane: string | null, baseline: string | null) => Promise<string | void>,
  opts: GuardOptions
): Promise<GuardedResult> {
  const verb = opts.verb ?? 'approve'
  const screen: ScreenDeps = {
    capture: () => deps.capture(session.tmuxSession),
    detectDialog: deps.detectDialog,
    sleep: deps.sleep,
  }
  // 1. Start screen: after the lock, once the screen is stable, before the (slow) guard (also with --force)
  let baseline: string | null = null
  try { baseline = (await stableCapture(screen)).pane } catch { baseline = null }
  const { sig, block } = screenSig(baseline)

  // 2. --expect-command on the start screen
  if (opts.expectCommand !== undefined) {
    rec.set({ expectCommand: opts.expectCommand })
    if (!block || !commandContains(block.command, opts.expectCommand)) {
      rec.set({ expectCommandMatched: false })
      for (const l of expectCommandMessages(target, block, opts.expectCommand)) deps.err(l)
      return { baseline, refused: fail(EXIT_EXPECT_MISMATCH, 'expect-command-mismatch') }
    }
  }

  // 3. Escalation gate
  const decision = await runGate(deps, rec, session, baseline, sig, block, opts)
  if (!decision.allow) {
    for (const l of decision.messages) deps.err(l)
    return { baseline, refused: fail(EXIT_GATE_DENIED, decision.reason) }
  }

  // 4 + 5. Open-dialog guard (--force skips it), then the re-check right before the keys
  let rc: RecheckResult | undefined
  let pressed: string | void = undefined
  const guard: GuardResult = await approveGuarded(target, session, deps.isSessionWaiting, async () => {
    rc = await recheckDialog(baseline, screen)
    if (rc.result === 'closed' || rc.result === 'changed') return
    pressed = await send(rc.pane, baseline)
  }, { force, verb, refuseStartup: opts.command !== 'key' })
  rec.set({ dialog: guard.dialog })
  if (!guard.allowed) {
    for (const line of guard.messages) deps.err(line)
    if (guard.reason === 'startup-dialog') rec.set({ guardSource: guard.source ?? null, guardReason: guard.reason })
    return { baseline, refused: fail(guard.exitCode ?? EXIT_NO_DIALOG, guard.ended ? 'no-session' : guard.reason === 'startup-dialog' ? 'startup-dialog' : 'no-dialog') }
  }
  if (rc) rec.set({ dialogRecheck: rc.result })
  if (rc?.result === 'closed') {
    deps.err(`Cannot ${verb}: the dialog in session '${target}' closed before the keys were sent; no keys sent`)
    return { baseline, refused: fail(EXIT_NO_DIALOG, 'dialog-closed') }
  }
  if (rc?.result === 'changed') {
    deps.err(`Cannot ${verb}: a different dialog is now open in session '${target}'; no keys sent`)
    deps.err('  Read the screen again before answering it')
    return { baseline, refused: fail(EXIT_NO_DIALOG, 'dialog-changed') }
  }
  // Not with --force: the caller chose to type without a dialog check (0.8.0 behavior kept)
  if (!force && typeof pressed === 'string' && pressed !== '') {
    const kd = deps.keyDeps(session.tmuxSession)
    const cleanup = await cleanupLeftover(pressed, {
      ...screen,
      boxText: deps.boxText,
      backspace: async (n) => {
        for (let i = 0; i < n; i++) {
          await kd.pressKey('BSpace')
          if (!kd.selfAccounting) rec.addKeys('BSpace')
        }
      },
    })
    rec.set({ cleanup })
    if (cleanup === 'removed') {
      deps.err(`The dialog in session '${target}' had closed: '${pressed}' landed in the input box and was deleted`)
      return { baseline, refused: fail(EXIT_NO_DIALOG, 'dialog-closed') }
    }
    if (cleanup === 'skipped-mixed') {
      // Ambiguous (the key may have answered the dialog and the box text just contains it): warn only
      deps.err(`Warning: the input box of session '${target}' contains '${pressed}' together with other text; left as is`)
    }
  }
  return { baseline, gate: decision }
}

function expectCommandMessages(target: string, block: CommandBlock | null, expect: string): string[] {
  const out = [`Expect mismatch in session '${target}': the dialog's command does not contain "${expect}"; no keys sent`]
  if (!block) out.push('  No command block on screen (not a command dialog, or no dialog)')
  else {
    out.push(`  Command${block.partial ? ' (top scrolled off, only the tail is visible)' : ''}:`)
    for (const l of block.command.split('\n')) out.push(`    ${l}`)
  }
  return out
}

/**
 * Escalation gate (escalationGate.ts) with the injected system access. Identity and the approvers
 * key are read only when the decision needs them. Records the gate fields on the log line.
 */
async function runGate(
  deps: CommandDeps,
  rec: LogRec,
  session: ResolvedSession,
  baseline: string | null,
  sig: string | null,
  block: CommandBlock | null,
  opts: GuardOptions
): Promise<GateDecision> {
  const now = deps.gate.now()
  const live = deps.gate.live()
  const aliases = sessionAliases(session)
  const escalations = escalationsFor(live, aliases)
  const dialogKind = block ? 'command' : baseline !== null && deps.detectDialog(baseline) ? 'other' : 'none'
  const rejectOnly = !!opts.rejectOnly
  const needed = !rejectOnly && (live.status === 'fresh' ? escalations.length > 0 : dialogKind === 'command')
  const identity: Identity = needed ? await deps.gate.identity() : { kind: 'unknown', session: null, src: null }
  const config = needed ? await deps.gate.config() : null
  const d = decideGate({
    command: opts.command, live, escalations, dialogKind, screenSig: sig, identity, config, aliases,
    hasExpectCommand: opts.expectCommand !== undefined, rejectOnly, now,
  })
  rec.set({
    gate: d.allow ? d.gate : 'refused',
    liveState: live.status,
    ...(sig ? { screenSig: sig } : {}),
    ...(d.escalationId !== undefined ? { escalationId: d.escalationId } : {}),
    ...(d.verdict !== undefined ? { verdict: d.verdict } : {}),
    ...(needed ? { identity: identity.kind === 'smon' ? 'smon' : identity.session, identitySrc: identity.src } : {}),
    ...(identity.paneEnvMismatch ? { paneEnvMismatch: identity.paneEnvMismatch } : {}),
  })
  return d
}

/** After the confirming key went out: mark the stableAllow entry used (warn on failure; exit stays 0). */
async function consumeIfNeeded(deps: CommandDeps, rec: LogRec, decision: GuardedResult['gate']): Promise<void> {
  if (!decision?.consume) return
  const r = await deps.gate.consume(decision.consume, deps.gate.now())
  rec.set({ stableAllowConsumed: r.ok, ...(r.ok ? {} : { stableAllowError: r.error }) })
  if (!r.ok) {
    deps.err(`Warning: the keys were sent, but the stableAllow entry (${decision.consume.session} ${decision.consume.sig}) could not be marked used: ${r.error}`)
    deps.err(`  Remove it from istate global '${APPROVERS_KEY}' by hand`)
  }
}

// ── Commands ────────────────────────────────────────────────────────────────

async function send(args: string[], deps: CommandDeps, rec: LogRec): Promise<Outcome> {
  // Always present on send lines (overwritten below as delivery progresses)
  rec.set({ attempts: 0, holds: 0 })
  const parsed = parseSendArgs(args)
  if ('error' in parsed) return usage(deps, [parsed.error, SEND_USAGE])
  const { target, skipVerify } = parsed
  let message = parsed.message
  if (parsed.file !== undefined) {
    // Read before the lock: a slow pipe must not hold the target
    const m = await readMessageFile(deps, parsed.file)
    if ('error' in m) return usage(deps, [m.error, SEND_USAGE])
    message = m.text
  }

  const session = await resolveOrFail(deps, rec, target)
  if (isOutcome(session)) return session

  // Refuse to type into an open permission/selection dialog (exit 5).
  const guard = await checkSendAllowed(target, session, deps.isSessionWaiting)
  rec.set({ dialog: guard.dialog })
  if (!guard.allowed) {
    for (const line of guard.messages) deps.err(line)
    if (!guard.ended) rec.set({ guardSource: guard.source ?? null, guardReason: guard.reason ?? null })
    return fail(guard.exitCode ?? EXIT_REJECTED_WAITING, guard.ended ? 'no-session' : 'guard-blocked')
  }

  const cli = targetCli(deps, rec, session)
  const result = await deps.sendWithRetry(session.tmuxSession, message, { skipVerify, ...(cli ? { cli } : {}) })
  if (!result.success) {
    // send-retry fails only before typing anything (session check)
    deps.err(`Failed to send: ${result.error}`)
    return fail(EXIT_ERROR, libFailure(result.error))
  }

  const d = deliveryOf(result)
  for (let i = 0; i < d.pastes; i++) rec.addText(message)
  if (d.enters > 0) rec.addKeys(...Array(d.enters).fill('Enter'))
  rec.set({
    ...(d.stage ? { stage: d.stage } : {}),
    attempts: result.attempts ?? 0,
    method: result.method ?? 'legacy',
    outcome: result.outcome ?? 'unknown',
    delivered: result.delivered ?? null,
    enterRetries: result.enterRetries ?? 0,
    ready: result.ready ?? null,
    readyWaitMs: result.readyWaitMs ?? null,
    echoSeen: result.echoSeen ?? null,
    ...(result.busy !== undefined ? { busy: result.busy } : {}),
    ...(result.repasteCount ? { repasteCount: result.repasteCount } : {}),
    ...(result.boxState !== undefined ? { boxState: result.boxState } : {}),
    ...(result.reusedBox ? { reusedBox: true } : {}),
  })

  if (result.delivered === false) {
    for (const line of notDeliveredMessages(target, result)) deps.err(line)
    return fail(EXIT_NOT_DELIVERED, d.failReason)
  }
  deps.out(result.outcome === 'queued' ? `Queued at ${target} (target busy)` : `Sent to ${target}`)
  return ok()
}

/** send --file: max message size (bytes, UTF-8) */
export const SEND_FILE_MAX_BYTES = 1024 * 1024

/**
 * send --file <path|->: the message text. Trailing line breaks are dropped (a file / `echo` ends
 * with one; it would only add an empty line). Empty or too large → usage error, nothing sent.
 */
async function readMessageFile(deps: CommandDeps, file: string): Promise<{ text: string } | { error: string }> {
  let raw: string
  try {
    raw = file === '-' ? await deps.readStdin() : await deps.readFile(file)
  } catch (e) {
    return { error: `Cannot read --file ${file}: ${e instanceof Error ? e.message : String(e)}; nothing sent` }
  }
  const text = raw.replace(/[\r\n]+$/, '')
  if (text.trim() === '') return { error: `--file ${file === '-' ? '- (stdin)' : file} is empty; nothing sent` }
  if (Buffer.byteLength(text, 'utf-8') > SEND_FILE_MAX_BYTES) return { error: `--file ${file}: message larger than ${SEND_FILE_MAX_BYTES} bytes; nothing sent` }
  return { text }
}

export type SendStage = 'typed' | 'sent' | 'verified'

export interface Delivery {
  /** How far delivery got; undefined = nothing typed */
  stage?: SendStage
  /** Times the message text was pasted */
  pastes: number
  /** Enters pressed */
  enters: number
  /** Log reason when delivered === false */
  failReason: 'stuck' | 'lost' | 'dialog-open' | 'not-ready'
}

/**
 * Map a send-retry result to the log's stage / injected text+keys.
 *  - verified: observed, and our text left the input box (outcome submitted). Only then.
 *  - sent:     Enter pressed, delivery not confirmed (legacy, --skip-verify, observed unknown,
 *              or the text vanished without showing in the transcript: lost after Enter).
 *  - typed:    pasted but not submitted (stuck in the box after every Enter, or never echoed
 *              so no Enter was pressed).
 *  - (none):   nothing typed (a dialog was open, or not-ready: no input box).
 * reusedBox (0.5.0): the box already held exactly our text → not pasted again, one Enter.
 * A result without `method` (send-retry < 0.4) is treated as legacy.
 */
export function deliveryOf(r: SendRetryResult): Delivery {
  const method = r.method ?? 'legacy'
  const pastes = r.reusedBox ? 0 : 1 + (r.repasteCount ?? 0)
  const failReason: Delivery['failReason'] = r.reason === 'dialog-open' ? 'dialog-open'
    : r.outcome === 'not-ready' ? 'not-ready' : r.outcome === 'stuck' ? 'stuck' : 'lost'
  if (r.reason === 'dialog-open' || r.outcome === 'not-ready') return { pastes: 0, enters: 0, failReason }
  if (r.reason === 'no-echo') return { stage: 'typed', pastes, enters: 0, failReason }
  // legacy: attempts are verify captures; Enter is pressed exactly once
  if (method === 'legacy') return { stage: 'sent', pastes: 1, enters: 1, failReason }
  const enters = Math.max(1, r.attempts ?? 1)
  if (method === 'none') return { stage: 'sent', pastes, enters, failReason }
  if (r.outcome === 'submitted') return { stage: 'verified', pastes, enters, failReason }
  // in the target's queue: delivered but not yet run — never 'verified'
  if (r.outcome === 'queued') return { stage: 'sent', pastes, enters, failReason }
  if (r.outcome === 'stuck') return { stage: 'typed', pastes, enters, failReason }
  return { stage: 'sent', pastes, enters, failReason }
}

/** stderr lines for delivered === false (replaces "Sent to"). */
export function notDeliveredMessages(target: string, r: SendRetryResult): string[] {
  if (r.reason === 'dialog-open') {
    return [`Not delivered to ${target}: a dialog is open in the session; nothing typed`]
  }
  if (r.outcome === 'stuck') {
    return [
      `Not delivered to ${target}: the message is still in the input box (Enter pressed ${r.attempts ?? 1} time(s), not accepted)`,
      `  To press Enter only if the box still holds exactly this message:`,
      `  printf '%s' "<message>" | imessenger submit ${target} --text-stdin`,
    ]
  }
  if (r.reason === 'no-echo') {
    return [`Not delivered to ${target}: the message never appeared in the input box; Enter not pressed`]
  }
  if (r.outcome === 'not-ready') {
    return [`Not delivered to ${target}: the session cannot take input yet (no input box / starting up); nothing typed`]
  }
  return [`Not delivered to ${target}: the message left the input box but was not seen in the session (lost)`]
}

/** First 12 hex chars of sha256(text) — the same value the event log writes as sha12. */
export function sha12Of(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex').slice(0, 12)
}

const SUBMIT_EXIT: Record<SubmitResult['outcome'], { code: number; reason?: string }> = {
  submitted: { code: EXIT_SUCCESS },
  // in the target's queue (busy): delivered, Enter not needed / not repeated
  queued: { code: EXIT_SUCCESS },
  stuck: { code: EXIT_NOT_DELIVERED, reason: 'stuck' },
  dialog: { code: EXIT_REJECTED_WAITING, reason: 'dialog-open' },
  mismatch: { code: EXIT_BOX_MISMATCH, reason: 'box-mismatch' },
  unobservable: { code: EXIT_ERROR, reason: 'unobservable' },
  // Enter pressed, then no box readable: delivery not confirmed (like send's observed 'unknown': exit 0)
  unknown: { code: EXIT_SUCCESS },
}

/**
 * submit <session> --text-stdin: press Enter once, only if the input box holds exactly the
 * text from stdin (send-retry submitIfBox). No retries, no waiting, nothing typed.
 */
async function submitInner(args: string[], deps: CommandDeps, rec: LogRec): Promise<Outcome> {
  const parsed = parseSubmitArgs(args)
  if ('error' in parsed) return usage(deps, [parsed.error, SUBMIT_USAGE])
  const { target, sha12 } = parsed

  const text = await deps.readStdin()
  if (text === '') return usage(deps, ['No text on stdin (submit --text-stdin needs the original message)', SUBMIT_USAGE])
  // len/sha12 of the original (checked, not typed); keys stays [] unless Enter is pressed
  rec.addText(text)
  rec.addKeys()
  if (sha12 !== undefined && sha12Of(text) !== sha12) {
    deps.err(`--sha12 ${sha12} does not match the stdin text (sha12 ${sha12Of(text)}); nothing pressed`)
    return fail(EXIT_ERROR, 'sha-mismatch')
  }

  const session = await resolveOrFail(deps, rec, target)
  if (isOutcome(session)) return session

  // Same dialog guard as send (detector server, then screen): never press Enter into a dialog
  const guard = await checkSendAllowed(target, session, deps.isSessionWaiting)
  rec.set({ dialog: guard.dialog })
  if (!guard.allowed) {
    for (const line of guard.messages) deps.err(line)
    if (guard.ended) return { ...fail(EXIT_ERROR, 'no-session'), submit: { outcome: 'unobservable', boxState: null, stage: null } }
    return { ...fail(EXIT_REJECTED_WAITING, 'dialog-open'), submit: { outcome: 'dialog', boxState: null, stage: null } }
  }

  const cli = targetCli(deps, rec, session)
  const r = await deps.submitIfBox(session.tmuxSession, text, cli ? { cli } : {})
  if (r.enterPressed) rec.addKeys('Enter')
  rec.set({
    outcome: r.outcome,
    ...(r.boxState !== undefined ? { boxState: r.boxState } : {}),
    ...(r.stage !== undefined ? { stage: r.stage } : {}),
    ...(r.dialog !== undefined ? { dialog: r.dialog } : {}),
    ...(r.busy !== undefined ? { busy: r.busy } : {}),
    ...(r.method !== undefined ? { method: r.method } : {}),
  })
  const info = { outcome: r.outcome, boxState: r.boxState ?? null, stage: r.stage ?? null }
  // The session vanished between resolve and the check: reported as unobservable + no-session
  const m = r.outcome === 'unobservable' && r.reason === 'no-session'
    ? { code: EXIT_ERROR, reason: 'no-session' }
    : SUBMIT_EXIT[r.outcome] ?? { code: EXIT_ERROR, reason: errorReason(new Error(`unknown outcome ${r.outcome}`)) }

  if (m.code === EXIT_SUCCESS) {
    // --json: stdout carries only the JSON line
    if (r.outcome === 'unknown') {
      deps.err(`Enter pressed in ${target}, but the input box could not be read afterwards (${r.reason === 'dialog-after-enter' ? 'a dialog opened' : 'screen redraw'}); delivery not confirmed`)
    }
    if (!parsed.json) deps.out(r.outcome === 'queued' ? `Queued at ${target} (target busy)` : r.outcome === 'unknown' ? `Enter pressed in ${target} (not confirmed)` : `Submitted to ${target}`)
    return { code: EXIT_SUCCESS, submit: info }
  }
  if (m.reason === 'no-session') {
    deps.err(`Session '${target}' not found`)
    return { ...fail(m.code, m.reason), submit: info }
  }
  const why: Record<string, string> = {
    stuck: 'Enter pressed, but the text is still in the input box',
    dialog: 'a dialog is open; nothing pressed',
    mismatch: `the input box does not hold exactly this text (${r.boxState ?? 'unknown'}); nothing pressed`,
    unobservable: "the session's input box cannot be read; nothing pressed",
  }
  deps.err(`Not submitted to ${target}: ${why[r.outcome] ?? r.outcome}`)
  return { ...fail(m.code, m.reason!), submit: info }
}

async function submit(args: string[], deps: CommandDeps, rec: LogRec): Promise<Outcome> {
  const dash = args.indexOf('--')
  const json = (dash < 0 ? args : args.slice(0, dash)).includes('--json')
  let o: Outcome
  try {
    o = await submitInner(args, deps, rec)
  } catch (e) {
    deps.err(`Error: ${e instanceof Error ? e.message : String(e)}`)
    o = fail(EXIT_ERROR, errorReason(e))
  }
  if (json) {
    const s = o.submit ?? { outcome: null, boxState: null, stage: null }
    deps.out(JSON.stringify({ outcome: s.outcome, boxState: s.boxState, stage: s.stage, exit: o.code, reason: o.reason ?? null }))
  }
  return o
}

async function cancel(args: string[], deps: CommandDeps, rec: LogRec): Promise<Outcome> {
  const parsed = parseCancelArgs(args)
  if ('error' in parsed) {
    if (parsed.error !== CANCEL_USAGE) return usage(deps, [parsed.error, CANCEL_USAGE])
    if (args.filter((a) => !a.startsWith('--')).length > 1) {
      return usage(deps, [
        'Error: cancel no longer accepts a message argument.',
        '  Use: imessenger cancel <session>, then imessenger send <session> <message>',
      ])
    }
    return usage(deps, [CANCEL_USAGE, '  Sends Escape to interrupt the session'])
  }
  const target = parsed.target
  const session = await resolveOrFail(deps, rec, target)
  if (isOutcome(session)) return session

  const result = await deps.cancelOnly(session.tmuxSession, { escapeCount: CANCEL_ESCAPES })
  if (!result.success) {
    // keys: the Escapes basic accounted before the failure (if any)
    deps.err(`Failed to cancel: ${result.error}`)
    return fail(EXIT_ERROR, libFailure(result.error))
  }
  deps.out(`Canceled ${target}`)
  return ok()
}

async function key(args: string[], deps: CommandDeps, rec: LogRec): Promise<Outcome> {
  const parsed = parseKeyArgs(args)
  if ('error' in parsed) {
    return usage(deps, [parsed.error, KEY_USAGE, "  Run 'imessenger help' for key names and --expect rules"])
  }
  const { session: target, tokens, expect, expectCommand, force } = parsed
  if (expect !== undefined) rec.set({ expect })

  const session = await resolveOrFail(deps, rec, target)
  if (isOutcome(session)) return session

  // execFile runner: account each key/text after tmux accepted it
  const raw = deps.keyDeps(session.tmuxSession)
  const counted: KeyDeps = raw.selfAccounting ? raw : {
    ...raw,
    pressKey: async (k) => { await raw.pressKey(k); rec.addKeys(k) },
    typeText: async (t) => { await raw.typeText(t); rec.addText(t) },
  }

  // T2: right before the confirming key, the dialog must still be the one on the start screen
  // (fingerprint pin, always on) and its command must still contain --expect-command.
  let fp0: string | null = null
  const confirmCheck = (pane: string): ConfirmFailure | null => {
    if (fp0 !== null) {
      if (!deps.detectDialog(pane)) {
        return { exitCode: EXIT_NO_DIALOG, reason: 'dialog-closed', messages: [`Cannot send keys: the dialog in session '${target}' closed before the confirming key`] }
      }
      if (dialogFingerprint(pane) !== fp0) {
        return { exitCode: EXIT_NO_DIALOG, reason: 'dialog-changed', messages: [`Cannot send keys: a different dialog is now open in session '${target}' (before the confirming key)`, '  Read the screen again before answering it'] }
      }
    }
    if (expectCommand !== undefined) {
      const b = parseCommandBlock(pane)
      if (!b || !commandContains(b.command, expectCommand)) {
        return { exitCode: EXIT_EXPECT_MISMATCH, reason: 'expect-command-mismatch', messages: expectCommandMessages(target, b, expectCommand).map((l) => l.replace('; no keys sent', ' (before the confirming key)')) }
      }
    }
    return null
  }

  let result: RunResult | undefined
  const g = await guardedSend(deps, rec, target, session, force, async (_pane, baseline) => {
    fp0 = baseline !== null && deps.detectDialog(baseline) ? dialogFingerprint(baseline) : null
    result = await runKeys(tokens, counted, target, { expect, confirmCheck })
    // Only literal text (e.g. '2'), all sent: a leftover in the box can be cleaned up
    if (result.ok && tokens.every((t) => t.kind === 'text')) return tokens.map((t) => t.value).join('')
  }, {
    verb: 'send keys',
    command: 'key',
    ...(expectCommand !== undefined ? { expectCommand } : {}),
    rejectOnly: tokens.every((t) => t.kind === 'key' && t.value === 'Escape'),
  })
  if (g.refused) return g.refused

  if (!result!.ok) {
    for (const line of result!.messages) deps.err(line)
    if (result!.alreadySent?.length) rec.set({ alreadySent: result!.alreadySent })
    if (result!.reason === 'expect-command-mismatch') {
      rec.set({ expectCommandMatched: false })
      return fail(result!.exitCode, 'expect-command-mismatch')
    }
    if (result!.reason === 'dialog-closed' || result!.reason === 'dialog-changed') {
      rec.set({ dialogConfirm: result!.reason === 'dialog-closed' ? 'closed' : 'changed' })
      return fail(result!.exitCode, result!.reason)
    }
    if (result!.exitCode === EXIT_EXPECT_MISMATCH) {
      rec.set({ expectMatched: false })
      return fail(result!.exitCode, 'expect-mismatch')
    }
    return fail(result!.exitCode, errorReason(new Error(result!.messages[0] ?? `exit ${result!.exitCode}`)))
  }
  if (expect !== undefined) rec.set({ expectMatched: true })
  if (expectCommand !== undefined) rec.set({ expectCommandMatched: true })
  await consumeIfNeeded(deps, rec, g.gate)
  const desc = tokens.map((t) => (t.kind === 'key' ? t.value : JSON.stringify(t.value))).join(' ')
  deps.out(`Sent keys ${desc} to ${target}`)
  return ok()
}

async function approve(args: string[], deps: CommandDeps, rec: LogRec): Promise<Outcome> {
  deps.err(DEPRECATION_WARNING('approve'))
  const parsed = parseApproveArgs(args)
  if ('error' in parsed) {
    return usage(deps, [parsed.error, APPROVE_USAGE, '  Refuses (exit 7) unless a dialog is open; --force skips that check'])
  }
  const { target, option, force } = parsed
  const session = await resolveOrFail(deps, rec, target)
  if (isOutcome(session)) return session

  // A numeric option is ALWAYS answered by PRESSING the digit(s) as keys: no paste, no Enter
  // (0.7.2). Pasting it (basic ≥0.3.1 pastes bracketed) is ignored by Claude Code's dialog, and a
  // trailing Enter then confirmed the FOCUSED option (1. Yes) whatever N was.
  // Without --force the option line "N." must be on the re-checked screen; --force only skips
  // that check. basic tmux primitives account keys / text + Enter themselves (inside the scope).
  let how = 'paste-enter' as 'digit-key' | 'paste-enter' | 'no-option' // set inside the callback
  const { refused } = await guardedSend(deps, rec, target, session, force, async (pane) => {
    if (/^\d+$/.test(option)) {
      if (!force && (pane === null || findOptionLine(pane, Number(option)) === undefined)) {
        how = 'no-option' // never confirm a different (focused) option with Enter
        return
      }
      how = 'digit-key'
      for (const d of option) await deps.tmux.sendKey(session.tmuxSession, d)
      return option // if the dialog had closed, the digit landed in the box: cleanup may remove it
    }
    await deps.tmux.sendKeys(session.tmuxSession, option)
  }, { command: 'approve' })
  if (refused) return refused
  if (how === 'no-option') {
    deps.err(`Option ${option} is not on the dialog in ${target}: nothing sent. Read the screen and use \`imessenger key\`, or --force.`)
    return fail(EXIT_NO_DIALOG, 'no-option')
  }
  if (how === 'digit-key') rec.set({ enterOmitted: true })
  deps.out(`Sent approval '${option}'${how === 'digit-key' ? ' (key press, no Enter)' : ''} to ${target}`)
  return ok()
}

async function approveKey(args: string[], deps: CommandDeps, rec: LogRec): Promise<Outcome> {
  deps.err(DEPRECATION_WARNING('approve-key'))
  const plan = parseApproveKeyArgs(args)
  if ('error' in plan) {
    return usage(deps, [
      plan.error,
      '  default: literal keys, no Enter   --enter: append Enter   --named: keys is a tmux key name (e.g. Escape)',
      '  --force: send even if no open dialog is detected (otherwise refused with exit 7)',
    ])
  }
  const session = await resolveOrFail(deps, rec, plan.session)
  if (isOutcome(session)) return session

  // basic tmux primitives account themselves (inside the scope)
  const { refused } = await guardedSend(deps, rec, plan.session, session, !!plan.force, async () => {
    for (const op of approveKeyOps(plan)) {
      if (op.op === 'text') await deps.tmux.sendText(session.tmuxSession, op.arg)
      else if (op.op === 'key') await deps.tmux.sendKey(session.tmuxSession, op.arg)
      else await deps.tmux.sendEnter(session.tmuxSession)
    }
    // Literal text without Enter: a leftover in the box can be cleaned up
    if (!plan.named && !plan.withEnter) return plan.keys
  }, { command: 'approve-key', rejectOnly: plan.named && plan.keys === 'Escape' && !plan.withEnter })
  if (refused) return refused
  const desc = `${plan.named ? 'key' : 'text'} '${plan.keys}'${plan.withEnter ? ' + Enter' : ''}`
  deps.out(`Sent approval ${desc} to ${plan.session}`)
  return ok()
}

const HANDLERS: Record<InputCommand, (args: string[], deps: CommandDeps, rec: LogRec) => Promise<Outcome>> = {
  send,
  submit,
  cancel,
  key,
  approve,
  'approve-key': approveKey,
}

const VALUE_OPTIONS: Record<InputCommand, string[]> = {
  send: SEND_LOG_VALUES,
  submit: SUBMIT_VALUES,
  cancel: LOG_VALUES,
  key: KEY_VALUES,
  approve: LOG_VALUES,
  'approve-key': LOG_VALUES,
}

/** caller = --caller > IST_MESSENGER_CALLER > parent process guess > null */
export function resolveCaller(flag: string | undefined, src: CallerSources): Pick<LogCtx, 'caller' | 'callerSrc'> {
  if (flag !== undefined && flag !== '') return { caller: flag, callerSrc: 'flag' }
  const env = src.env.IST_MESSENGER_CALLER
  if (env) return { caller: env, callerSrc: 'env' }
  let p: string | null = null
  try { p = src.parentGuess() } catch { p = null }
  if (p) return { caller: p, callerSrc: 'parent' }
  return { caller: null, callerSrc: null }
}

/**
 * Scope context. from: --from (fromSrc 'flag'); otherwise left out so the lib
 * resolves IST_MESSENGER_FROM (env) > tmux session > null. caller: resolved here.
 */
export function buildCtx(command: InputCommand, args: string[], callerSources: CallerSources, cliVer: string | null = null): LogCtx {
  const meta = scanLogMeta(args, VALUE_OPTIONS[command])
  const ctx: LogCtx = { event: command, via: 'cli', to: meta.target ?? null, ...resolveCaller(meta.caller, callerSources), cliVer }
  if (meta.from !== undefined && meta.from !== '') {
    ctx.from = meta.from
    ctx.fromSrc = 'flag'
  }
  if (command === 'send' && meta.kind !== undefined && meta.kind !== '') ctx.kind = meta.kind
  return ctx
}

/**
 * Run one input command inside one event-log scope and return its exit code.
 * The line is written when the scope ends, i.e. before this resolves, so the
 * caller may process.exit() right after.
 */
export async function runCommand(command: InputCommand, args: string[], deps: CommandDeps): Promise<number> {
  return deps.scope(buildCtx(command, args, deps.callerSources, deps.cliVer), async (rec) => {
    const run: RunState = { command, held: [] }
    runs.set(rec, run)
    let outcome: Outcome
    try {
      outcome = await HANDLERS[command](args, deps, rec)
    } catch (e) {
      deps.err(`Error: ${e instanceof Error ? e.message : String(e)}`)
      outcome = fail(EXIT_ERROR, errorReason(e))
    } finally {
      for (const h of run.held.splice(0)) {
        try { h.release() } catch { /* best effort */ }
      }
      runs.delete(rec)
    }
    // ok ⇔ exit code 0 (also overrides a lib primitive's own failure mark)
    if (outcome.code === EXIT_SUCCESS) rec.succeed()
    else rec.fail(outcome.reason ?? `error:exit ${outcome.code}`)
    return outcome.code
  })
}
