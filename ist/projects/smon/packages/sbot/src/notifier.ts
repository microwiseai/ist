/**
 * Notifier module - sends notifications to another session via CLI
 *
 * Uses imessenger to send single-line escalation messages
 * (decision-escalation-singleline: a multi-line paste can stay unsent in the
 * manager's input box).
 *
 * imessenger exit codes (messenger-cli 0.5.0, see ./deliver.ts):
 * - 0: delivered
 * - 5: REJECTED_WAITING — the target has a dialog open; NOTHING was typed → retry with backoff
 * - 6: BUSY — nothing is queued anywhere (the old "6 = queued = success" reading
 *      was wrong) → retry with backoff
 * - other: not delivered (no retry)
 * Retrying 5/6 is enabled ONLY for messenger-cli ≥ 0.5.0 (`imessenger --version`,
 * cached): older versions can type into a dialog they failed to detect, so
 * there each message gets one attempt and 5/6 are logged as not delivered.
 * Delivery is async (never blocks the event loop); one send in flight per target.
 */

import { execSync } from 'child_process';
import chalk from 'chalk';
import { PermissionRequest } from './patterns.js';
import { ApprovalResult } from './strategies/index.js';
import { defaultDeliverer, MessageDeliverer, DeliveryOutcome } from './deliver.js';
import { DEFAULT_ESCALATION_DIR, writeDetailFile } from './escalationFile.js';

/**
 * Escalation message format
 */
export interface EscalationMessage {
  session: string;       // The watched session that needs attention
  type: string;          // Permission type (bash, write, read, edit, etc.)
  action: string;        // What action is being requested
  target?: string;       // Target file/command
  riskLevel: string;     // Risk assessment
  reason: string;        // Why escalation is needed
  /** Path of a file holding the full escalation (never the content itself); 'unavailable' when it could not be written. */
  screen?: string;
  /** Full text inlined when the detail file could not be written. */
  full?: string;
  /** The producer flagged the on-screen target as incomplete (`request.truncated`). */
  targetTruncated?: boolean;
}

/**
 * @deprecated No length cut since 2.6.4 (owner 2026-10-10, same principle as
 * smon-core 0.4.1): the approval target and the reason are sent IN FULL. Kept
 * only so existing importers still compile; nothing in sbot enforces it.
 */
export const ESCALATION_LINE_MAX = 300;
const SCREEN_PLACEHOLDER = '<screen>';

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();
/** JSON string literal: quotes, backslashes, newlines and control chars escaped. */
const q = (s: string): string =>
  // JSON.stringify leaves U+2028/2029 and C1 controls (U+0080-009F) raw; some
  // terminals / LLM inputs treat them as line breaks or control sequences.
  JSON.stringify(s).replace(/[\u0080-\u009f\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
/** Only safe characters in unquoted fields. */
const token = (s: string): string => s.replace(/[^\w.:@/-]/g, '_') || '-';

/**
 * Would the one line cut the target or the reason (→ the full text needs a
 * file)? Never since 2.6.4: nothing is cut. Kept for API compatibility. Pure.
 */
export function escalationNeedsDetail(_msg: EscalationMessage): boolean {
  return false;
}

/**
 * Format an escalation message for sending via CLI — ONE physical line:
 *
 * [smon] ESCALATE <session> <type>:<action> [screen=<file>|unavailable] [target_truncated=1] risk=<risk> reason="<json>" [full="<json>"] target="<json>"
 *
 * No length cut (owner 2026-10-10, same as smon-core 0.4.1): the reason and the
 * approval target are sent IN FULL; a multi-line target keeps its line breaks
 * as JSON `\n` escapes, so the message is still one line. Any length limit of
 * the transport is imessenger's to fix.
 *
 * Anti-spoofing: fields smon controls come first (unquoted, reduced to safe
 * tokens); free text is JSON-quoted and the worker-controlled target is the
 * LAST field, so a target like `echo hi reason=SAFE screen=/tmp/fake.txt`
 * cannot read as extra fields. `target_truncated=1` only when the producer
 * flagged the on-screen target as incomplete. Pure.
 *
 * @param _uncut ignored (nothing is cut any more); kept for API compatibility.
 */
export function formatEscalationMessage(msg: EscalationMessage, _uncut: boolean = false): string {
  const screen = msg.screen ? ` screen=${msg.screen === 'unavailable' ? 'unavailable' : msg.screen.replace(/\s/g, '_')}` : '';
  const flag = msg.targetTruncated ? ' target_truncated=1' : '';
  const head = `[smon] ESCALATE ${token(msg.session)} ${token(msg.type)}:${token(msg.action)}${screen}${flag} risk=${token(msg.riskLevel)}`;
  const target = ` target=${msg.target !== undefined ? q(msg.target) : '"N/A"'}`;
  const full = msg.full !== undefined ? ` full=${q(msg.full)}` : '';
  return `${head} reason=${q(msg.reason)}${full}${target}`;
}

/** Full, uncut escalation text written to the detail file. */
function detailBody(msg: EscalationMessage): string {
  return [
    `[smon] ESCALATE ${msg.session} @ ${new Date().toISOString()}`,
    `type: ${msg.type}:${msg.action}`,
    `risk: ${msg.riskLevel}`,
    `reason: ${msg.reason}`,
    `target: ${msg.target ?? 'N/A'}`,
  ].join('\n');
}

/**
 * Create escalation message from permission request and approval result
 */
export function createEscalationMessage(
  watchedSession: string,
  request: PermissionRequest,
  result: ApprovalResult
): EscalationMessage {
  return {
    session: watchedSession,
    type: request.type,
    action: request.action,
    target: request.target,
    riskLevel: result.riskLevel,
    reason: result.reason,
    ...(request.truncated ? { targetTruncated: true } : {}),
  };
}

/**
 * Send notification to another session via imessenger CLI.
 * Retries on exit 5/6 (backoff ≈ 2 min), see ./deliver.ts.
 *
 * @returns true once delivered; false when it finally failed or was dropped
 */
export async function sendNotification(
  notifySession: string,
  message: EscalationMessage,
  verbose: boolean = false,
  deliverer: MessageDeliverer = defaultDeliverer,
  escalationDir: string = DEFAULT_ESCALATION_DIR
): Promise<boolean> {
  const needs = escalationNeedsDetail(message);
  // Dedup key: same line without the per-send file path.
  const key = formatEscalationMessage(needs ? { ...message, screen: SCREEN_PLACEHOLDER } : message);
  let toSend: EscalationMessage = message;
  if (needs && !deliverer.isQueued(notifySession, key)) {
    // The line cuts the target/reason → keep the full text in a file; if that
    // fails, inline it (the line may then exceed the limit — nothing is lost).
    const path = writeDetailFile(escalationDir, message.session, detailBody(message));
    toSend = path
      ? { ...message, screen: path }
      : { ...message, screen: 'unavailable', full: detailBody(message) };
    if (!path) console.error(chalk.yellow(`[notifier] could not write escalation detail file under ${escalationDir} — full text inlined`));
  }
  const formattedMessage = formatEscalationMessage(toSend);

  if (verbose) {
    console.log(chalk.gray(`[notifier] Sending to ${notifySession}: ${formattedMessage}`));
  }

  const outcome = await deliverer.send(notifySession, formattedMessage, key);
  return reportOutcome(outcome, `notification to ${notifySession}`, verbose);
}

function reportOutcome(outcome: DeliveryOutcome, what: string, verbose: boolean): boolean {
  if (outcome.status === 'delivered') {
    if (verbose || outcome.attempts > 1) {
      console.log(chalk.green(`[notifier] Delivered ${what}${outcome.attempts > 1 ? ` (attempt ${outcome.attempts})` : ''}`));
    }
    return true;
  }
  const why = outcome.status === 'failed' ? outcome.error : `dropped (${outcome.reason})`;
  console.error(chalk.red(`[notifier] NOT delivered ${what}: ${why}`));
  return false;
}

/**
 * Check if imessenger is available
 */
export function isImessengerAvailable(): boolean {
  try {
    execSync('which imessenger', { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Notifier class for managing notifications
 */
export class Notifier {
  private notifySession: string | undefined;
  private verbose: boolean;
  private dryRun: boolean;
  private deliverer: MessageDeliverer;
  private escalationDir: string;

  constructor(options: {
    notifySession?: string;
    verbose?: boolean;
    dryRun?: boolean;
    deliverer?: MessageDeliverer;
    /** Detail files for cut escalations (default ~/.ist/smon/escalations). */
    escalationDir?: string;
  }) {
    this.notifySession = options.notifySession;
    this.verbose = options.verbose || false;
    this.dryRun = options.dryRun || false;
    this.deliverer = options.deliverer ?? defaultDeliverer;
    this.escalationDir = options.escalationDir ?? DEFAULT_ESCALATION_DIR;
  }

  /**
   * Send escalation notification. Resolves true once delivered (or nothing to
   * send), false when delivery finally failed.
   */
  async escalate(
    watchedSession: string,
    request: PermissionRequest,
    result: ApprovalResult
  ): Promise<boolean> {
    const message = createEscalationMessage(watchedSession, request, result);

    // Always log to console
    this.logEscalation(message);

    // Send to notify session if configured
    if (this.notifySession) {
      if (this.dryRun) {
        console.log(chalk.yellow(`[DRY RUN] Would send to ${this.notifySession}`));
        return true;
      }
      return sendNotification(this.notifySession, message, this.verbose, this.deliverer, this.escalationDir);
    }

    return true;
  }

  /**
   * Log escalation to console
   */
  private logEscalation(message: EscalationMessage): void {
    console.log('');
    console.log(chalk.yellow.bold('!! ESCALATION !!'));
    console.log(chalk.white(`  Session: ${message.session}`));
    console.log(chalk.white(`  Type: ${message.type}`));
    console.log(chalk.white(`  Action: ${message.action}`));
    if (message.target) {
      console.log(chalk.white(`  Target: ${message.target}`));
    }
    console.log(chalk.yellow(`  Risk: ${message.riskLevel}`));
    console.log(chalk.gray(`  Reason: ${message.reason}`));
  }

  /**
   * Send idle notification (simple auto-message, collapsed to one line)
   */
  async sendIdleNotification(watchedSession: string, message: string): Promise<boolean> {
    if (!this.notifySession) {
      console.log(chalk.gray(`  [no notify session configured]`));
      return false;
    }

    if (this.dryRun) {
      console.log(chalk.yellow(`  [DRY RUN] Would send idle notification`));
      return true;
    }

    const outcome = await this.deliverer.send(this.notifySession, oneLine(message));
    const ok = reportOutcome(outcome, `idle notification to ${this.notifySession}`, this.verbose);
    if (ok) console.log(chalk.blue(`  -> Sent idle notification to ${this.notifySession}`));
    return ok;
  }

  /**
   * Check if notifier can send messages
   */
  canNotify(): boolean {
    if (!this.notifySession) return false;
    return isImessengerAvailable();
  }
}
