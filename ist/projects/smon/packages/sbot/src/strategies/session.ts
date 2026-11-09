/**
 * SessionStrategy - AI session 기반 approval
 *
 * approver session을 직접 관리하며 판단 요청/응답 처리
 * - 자동 session 생성 (sbot profile)
 * - 판단 후 context 정리 (/clear)
 * - session lifecycle 관리
 */

import { spawnSync } from 'child_process';
import { readFileSync, writeFileSync, mkdirSync, unlinkSync, readdirSync, statSync } from 'fs';
import { join, isAbsolute, resolve as resolvePath, dirname, basename } from 'path';
import { homedir } from 'os';
import {
  ApprovalStrategy,
  ApprovalContext,
  ApprovalResult,
} from './index.js';
import { parseSbotDecision } from './decisionParser.js';
import { parseClaudePromptOptions, detectPermissionRequest, PermissionRequest } from '../patterns.js';
import { capturePane, sessionExists, listSessions } from '../tmux.js';
import { approverTerminal } from '../terminal.js';
import {
  approverWorkspace,
  approverBlocker,
  approverBlockedReason,
  approverInputHoldsRequest,
  approverInputText,
  approverBusy,
} from '../approverScreen.js';
import { runImessengerSubmit } from '../approverSubmit.js';
import { send as sendMessage } from '@ist/basic-messenger';

/**
 * Approver input-box captures keep escapes (tmux `-e`): the input-box checks
 * drop dim text (Claude Code's auto-suggestion), see approverScreen.screenText.
 */
const ANSI = { ansi: true } as const;
/** Default idle time after the last decision before the approver is stopped. */
export const DEFAULT_APPROVER_IDLE_STOP_MS = 30_000;
/** Fixed wait after `isesh start` for the approver CLI to come up. */
export const APPROVER_INIT_WAIT_MS = 10_000;
/** Delay before the backup Enter after the request is sent. */
export const BACKUP_ENTER_DELAY_MS = 500;
/**
 * Delay (after the backup Enter) before the check that the request /
 * `/clear` left the input box (~3s after send in total).
 *
 * 2.7.0-beta.3 (intended change, replaces the B5 clear-and-resend): a request still in
 * the box (its text or the `[Pasted text #N …]` placeholder) is NOT cleared and
 * resent. Only Enter is pressed again (RETRY_ENTER_DELAYS_MS) — the paste is
 * already in the box, so a late Enter submits it once and nothing is
 * duplicated. Still there after the last Enter → the box is emptied with C-u
 * and `approver-input-stuck` escalates (no resend). Never on a busy approver.
 */
export const SUBMIT_CHECK_DELAY_MS = 2_500;

/**
 * Settle time after a clear key (C-u) before the input box is checked again.
 * C-u, not Esc ×2: Esc does not remove the `[Pasted text …]` placeholder
 * (2026-10-30, sub-mgr / status-mgr approvers), C-u does.
 */
export const CLEAR_INPUT_SETTLE_MS = 500;
/** How many C-u presses clearInputBox tries before giving up. */
export const CLEAR_INPUT_MAX_TRIES = 3;
/**
 * Waits before each extra Enter on a request left in the box (one entry = one
 * extra Enter, each followed by a box check). Under load the TUI can take the
 * Enter before it has processed the paste and drop it; a later Enter submits.
 */
export const RETRY_ENTER_DELAYS_MS: readonly number[] = [1_000, 2_000];
/**
 * While waiting for the decision: how often the approver's input box is looked
 * at, and how many `imessenger submit` calls a request may use. A slow approver
 * can draw the paste after the check in sendRequest (2026-11-07, 400 s+ waiting
 * on a request that was never submitted).
 */
export const SUBMIT_RECHECK_INTERVAL_MS = 5_000;
export const SUBMIT_MAX_ATTEMPTS = 5;

/**
 * Escalation reason for a request that stayed in the approver's input box.
 * `detail` says what the automatic recovery (B5) did.
 */
/**
 * One `send-keys -t <tmuxSession> …` to the approver (formerly
 * `spawnSync('tmux', ['send-keys', '-t', tmuxSession, …])`). Like spawnSync it never
 * throws: resolves 0 on success, 1 on any failure (spawnSync's exit status analogue).
 */
async function approverSend(
  tmuxSession: string,
  keys: string,
  opts: { enter?: boolean; asKeyName?: boolean }
): Promise<number> {
  try {
    await approverTerminal().sendKeys({ session: tmuxSession }, keys, opts);
    return 0;
  } catch {
    return 1;
  }
}

/** A decision for a prompt that is no longer on the target's screen (dropped by the caller). */
const PROMPT_CHANGED_REASON = 'target prompt closed or changed — decision discarded';

function inputStuckReason(tmuxSession: string, when: 'before send' | 'after Enter', detail?: string): string {
  const d = detail ? ` — ${detail}` : '';
  return when === 'after Enter'
    ? `approver-input-stuck: request still in the approver input box after Enter${d} (check ${tmuxSession})`
    : `approver-input-stuck: an earlier sbot request is still in the approver input box — request not sent${d} (check ${tmuxSession})`;
}

/**
 * Directory isesh resolves `-p <name>` profiles from. Overridable via
 * `__setProfilesDir` (test seam) so the inline-profile FS path can be exercised
 * against a temp dir instead of the real home.
 */
let _profilesDir: string | undefined;
/** @internal test seam — do not use in production code. */
export function __setProfilesDir(dir: string | undefined): void {
  _profilesDir = dir;
}
function profilesDir(): string {
  return _profilesDir ?? join(homedir(), '.ist', 'profiles');
}

/**
 * Response-protocol footer auto-appended to every inline/custom profile so the
 * `[SBOT_DECISION] <nonce> ...` echo contract is guaranteed even when the caller
 * only supplied a "personality"/policy body. Mirrors the essentials of the
 * shipped `sbot` profile (nonce echo + one-line decision + optional reason).
 *
 * The decision-verb grammar below is kept in sync with `formatRequest()` (the
 * rich grammar: approve/reject/escalate/abstain/select/multiSelect/text/
 * selectThenText). NOTE: the per-request [PERMISSION REQUEST] message is the
 * AUTHORITATIVE source of the choices available for a given request (it also
 * enumerates any on-screen options to select by index); this footer only
 * guarantees the bot knows the protocol shape when the body author omitted it.
 */
export const INLINE_PROTOCOL_FOOTER = `
## Response protocol (auto-appended — REQUIRED, do not omit)

On [PERMISSION REQUEST], respond IMMEDIATELY. Do not spend much time: decide
quickly, and if you are not sure, answer \`escalate\` right away. The request carries a nonce on a
\`[SBOT_REQ] <nonce>\` line — you MUST echo that exact nonce verbatim in your
decision line so the monitor can tell your fresh decision apart from any older
one still on screen. Copy the nonce verbatim.

Reply on ONE line:
  [SBOT_DECISION] <nonce> <approve | reject | escalate | abstain | select N | multiSelect a,b | text MSG | selectThenText N | MSG>
Optionally add a reason line:
  [SBOT_REASON] <brief reason>

The [PERMISSION REQUEST] message itself is AUTHORITATIVE: it lists the exact
choices for that request (and any on-screen options to select by index). When it
enumerates options, answer by those; the verbs above are the full grammar the
monitor understands.

Example: if the request says \`[SBOT_REQ] req-abc-1\`, reply
\`[SBOT_DECISION] req-abc-1 approve\`.
Output the [SBOT_DECISION] line immediately, no preamble.
`;

const squashWs = (t: string | undefined): string => (t ?? '').replace(/\s+/g, '');

/** Last `n` non-blank lines, whitespace-collapsed (redraw-insensitive). */
function tailSignature(screen: string, n = 8): string {
  return screen
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0)
    .slice(-n)
    .join('\n');
}

/**
 * true when `current` (a fresh capture of the target pane) still shows the
 * prompt that `original`/`request` described: the same dialog tail, or the
 * same request (type + target, whitespace-insensitive) re-detected. A screen
 * with no permission prompt, or a different one, → false.
 * @internal exported for tests
 */
export function samePendingPrompt(original: string, request: PermissionRequest, current: string): boolean {
  if (tailSignature(original) !== '' && tailSignature(original) === tailSignature(current)) return true;
  const now = detectPermissionRequest(current);
  if (!now) return false;
  return now.type === request.type && squashWs(now.target) === squashWs(request.target);
}

/** Permission mode of auto-generated judge profiles: deny tools, never prompt. */
export const JUDGE_PERMISSION_MODE = 'dontAsk';

/**
 * Build the full text of an auto-generated inline sbot profile: the required
 * frontmatter header (permissionMode:dontAsk / detect:false, NO tools) + the
 * caller's prompt body + the protocol footer. Self-contained: no profile
 * inheritance (retired), no sessionRole (an approver has no manager/worker role).
 *
 * 2.6.3 — judgment-only session: a judge only prints `[SBOT_DECISION]` text
 * (14 days, 563 sessions / 699 decisions: 0 tool_use). It must not need
 * bypassPermissions (managed `disableBypassPermissionsMode` rejects it) nor
 * Bash. `dontAsk` refuses every tool that is not pre-approved WITHOUT a
 * permission prompt, so a stray tool call can never park the unattended judge
 * on an approval dialog. (`claude --tools ""` would remove tools entirely, but
 * isesh profiles cannot pass it yet.)
 */
export function buildInlineProfileContent(
  profileName: string,
  promptText: string
): string {
  const frontmatter = [
    '---',
    `name: ${profileName}`,
    'description: sbot inline custom prompt (auto-generated, temporary)',
    `permissionMode: ${JUDGE_PERMISSION_MODE}`,
    'detect: false',
    '---',
  ].join('\n');
  return `${frontmatter}\n\n${promptText.trim()}\n${INLINE_PROTOCOL_FOOTER}`;
}

/**
 * Derive a unique, filesystem-safe profile name from inline prompt text.
 * Deterministic: identical text → identical name (so repeated decide() calls
 * reuse the same temp profile). Shape: `sbot-tmp-<slug>-<hash>`.
 */
export function deriveInlineProfileName(promptText: string): string {
  const slug = promptText
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/g, '');
  // djb2 hash → base36, for collision resistance across different bodies.
  let h = 5381;
  for (let i = 0; i < promptText.length; i++) {
    h = ((h << 5) + h + promptText.charCodeAt(i)) >>> 0;
  }
  const hash = h.toString(36);
  return `sbot-tmp-${slug ? `${slug}-` : ''}${hash}`;
}

/**
 * Write an inline profile (frontmatter + body + protocol footer) into the given
 * profiles directory and return its resolvable profile name + file path.
 */
export function writeInlineProfile(
  dir: string,
  promptText: string
): { profileName: string; filePath: string } {
  const profileName = deriveInlineProfileName(promptText);
  const filePath = join(dir, `${profileName}.md`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(filePath, buildInlineProfileContent(profileName, promptText), 'utf-8');
  return { profileName, filePath };
}

/** Best-effort removal of a temp profile file (never throws). */
export function removeInlineProfile(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch {
    /* best-effort — already gone / not writable */
  }
}

/**
 * Max age before an auto-generated `sbot-tmp-*.md` profile is considered stale
 * and eligible for sweep. A temp profile is only read by isesh at session START;
 * once the approver session is running the file is no longer needed, and normal
 * shutdown removes it via cleanup(). Anything older than this was therefore
 * orphaned by a SIGKILL/crash and is safe to delete. The age gate (mtime-based)
 * keeps the sweep from touching a file a *just-started* active session still
 * needs.
 */
export const STALE_PROFILE_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour

/**
 * Sweep orphaned temp profiles (Medium #4): remove `sbot-tmp-*.md` files older
 * than `maxAgeMs` from `dir`. Best-effort and fully guarded — a missing dir or a
 * racing unlink never throws. Returns the count removed.
 */
export function cleanupStaleInlineProfiles(
  dir: string,
  maxAgeMs: number = STALE_PROFILE_MAX_AGE_MS
): number {
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0; // dir missing / unreadable — nothing to sweep
  }
  const now = Date.now();
  for (const name of entries) {
    if (!/^sbot-tmp-.*\.md$/.test(name)) continue;
    const p = join(dir, name);
    try {
      if (now - statSync(p).mtimeMs > maxAgeMs) {
        unlinkSync(p);
        removed++;
      }
    } catch {
      /* skip: raced unlink / stat failure */
    }
  }
  return removed;
}

/**
 * Run the stale-profile sweep at most once per profiles dir per process, so
 * constructing many SessionStrategy instances doesn't rescan the dir each time.
 */
const _sweptProfileDirs = new Set<string>();
function sweepStaleInlineProfilesOnce(dir: string): void {
  if (_sweptProfileDirs.has(dir)) return;
  _sweptProfileDirs.add(dir);
  const n = cleanupStaleInlineProfiles(dir);
  if (n > 0) {
    console.log(`[SessionStrategy] Swept ${n} stale temp profile(s) from ${dir}`);
  }
}

/** @internal test seam — reset the once-per-dir sweep guard. */
export function __resetStaleSweep(): void {
  _sweptProfileDirs.clear();
}

interface SessionStrategyOptions {
  approverSession?: string;   // 판단을 수행할 session 이름 (auto-generated if not provided)
  managerSession?: string;    // escalate 시 알릴 manager
  /**
   * @deprecated ignored since 2.6.4 — there is no time limit on a decision
   * (owner decision 2026-10-10). The wait ends on the bot's nonce decision,
   * when the approver session is gone, or when the target prompt closes or
   * changes. Kept so existing callers (`--timeout`) still type-check.
   */
  timeout?: number;
  pollInterval?: number;      // polling 간격 (ms)
  contextLines?: number;      // 전송할 컨텍스트 라인 수
  /**
   * @deprecated ignored since 2.6.5 — approvers always start in the fixed
   * neutral folder `~/.ist/sbot/workspace` (approverWorkspace()). Starting in
   * the worker's folder showed Claude's trust dialog, which the request's
   * Enter answered with "No, exit".
   */
  workspace?: string;
  profile?: string;           // approver session profile (default: 'sbot')
  approverCli?: string;       // approver CLI override (claude|codex|cursor|gemini). Unset → isesh default. Profile (permission mode/prompt) is preserved; only the CLI binary changes.
  /**
   * Send `/clear` after each decision. Default false since 2.7.0 (owner policy:
   * no CLI-specific commands). Context is dropped by the idle stop instead, and
   * a stale decision is rejected by the per-request nonce.
   */
  clearAfterDecision?: boolean;
  /**
   * Stop the approver (`isesh stop`) when no new request arrives within this
   * many ms after the last decision ends (any outcome). A request in that window
   * reuses the same session and context, and restarts the timer. The next request
   * after a stop starts a fresh session. Default 30000. 0 disables the stop.
   */
  idleStopMs?: number;
  // Inline custom prompt (WS3, additive). When `customPromptText` is set, a
  // temporary profile is generated on the fly (sbot frontmatter + this body +
  // the auto-appended response protocol) under the profiles dir and used as
  // `-p <name>`; it is deleted on cleanup(). `customProfileFile` points at an
  // existing profile `.md`: if it already lives in the profiles dir it is used
  // by name as-is, otherwise it is copied into a temp profile (protocol ensured)
  // and cleaned up. `customPromptText` takes precedence over `customProfileFile`,
  // and both take precedence over `profile`. When neither is set the legacy
  // `profile` path is used unchanged (backward compatible).
  customPromptText?: string;
  customProfileFile?: string;
}

/**
 * Session-based approval strategy
 *
 * AI session이 컨텍스트를 분석하여 판단
 * sbot profile로 session을 관리하여 일관된 응답 형식 보장
 */
export class SessionStrategy implements ApprovalStrategy {
  readonly name = 'session';

  private options: Required<SessionStrategyOptions>;
  /**
   * Approvers this instance started (`isesh start` succeeded), keyed by
   * approver session name → the target sessions that use it. Was a single
   * boolean, so cleanup() of the first target reset it and every other
   * target's approver was left running (fixed 2.6.7). Keyed by approver name
   * so a shared fixed-name approver (`approverSession` option) is stopped once,
   * after its last target is cleaned up.
   */
  private createdApprovers: Map<string, Set<string>> = new Map();
  private requestCounter: number = 0;

  /**
   * B5: the `/clear` of the previous decision, per approver pane. The next
   * request waits for it, so a paste never lands while `/clear` is still being
   * processed (the old fire-and-forget /clear raced the next request).
   */
  private readonly pendingClear = new Map<string, Promise<boolean>>();
  /**
   * One judgment at a time per approver session (2026-11-07: two judgments of one
   * prompt pasted into the same just-started approver; neither was submitted).
   * The last turn in line per approver name; the next decide() waits for it.
   */
  private readonly approverTurns = new Map<string, Promise<void>>();
  /** An approver being started (isesh start + init wait), shared by every caller meanwhile. */
  private readonly creatingApprovers = new Map<string, Promise<boolean>>();

  constructor(options: SessionStrategyOptions = {}) {
    this.options = {
      approverSession: options.approverSession || '',  // Will be auto-generated
      managerSession: options.managerSession || '',
      timeout: 0, // unused (deprecated): no time limit on a decision
      pollInterval: options.pollInterval || 1000,
      contextLines: options.contextLines || 30,  // 30줄이면 충분
      workspace: approverWorkspace(), // fixed neutral folder; options.workspace ignored (2.6.5)
      profile: options.profile || 'sbot',
      approverCli: options.approverCli || '',
      clearAfterDecision: options.clearAfterDecision ?? false,
      idleStopMs: options.idleStopMs ?? DEFAULT_APPROVER_IDLE_STOP_MS,
      customPromptText: options.customPromptText || '',
      customProfileFile: options.customProfileFile || '',
    };

    // Medium #4: opportunistically sweep temp profiles orphaned by a prior
    // SIGKILL/crash (best-effort, once per profiles dir per process).
    sweepStaleInlineProfilesOnce(profilesDir());

    // Daemon start: stop leftover approvers whose target session is gone.
    void this.sweepOrphanApprovers();
  }

  /** Idle-stop timer per approver session name (armed when its last decision ends). */
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** decide() calls in flight per approver session name (a shared approver can have several). */
  private readonly inflight = new Map<string, number>();

  private beginUse(sessionName: string): void {
    const t = this.idleTimers.get(sessionName);
    if (t) clearTimeout(t);
    this.idleTimers.delete(sessionName);
    this.inflight.set(sessionName, (this.inflight.get(sessionName) ?? 0) + 1);
  }

  /** The last in-flight decision on this approver ended → arm the idle stop. */
  private endUse(sessionName: string): void {
    const n = (this.inflight.get(sessionName) ?? 1) - 1;
    if (n > 0) {
      this.inflight.set(sessionName, n);
      return;
    }
    this.inflight.delete(sessionName);
    const ms = this.options.idleStopMs;
    if (!(ms > 0)) return;
    const timer = setTimeout(() => {
      if (this.idleTimers.get(sessionName) !== timer) return;
      this.idleTimers.delete(sessionName);
      if (this.inflight.get(sessionName)) return; // a new request is running
      console.log(`[SessionStrategy] Approver ${sessionName} idle for ${ms}ms — stopping (context dropped)`);
      this.stopApprover(sessionName);
    }, ms);
    timer.unref?.();
    this.idleTimers.set(sessionName, timer);
  }

  /**
   * Stop leftover `sbot-<target>-approver` sessions whose target session
   * (`ist--<target>`) no longer exists. Runs at construction (daemon start) and
   * on cleanup() (watch release). Ownership: an approver is addressed only
   * through its target's name, and a decision ends once the target is gone
   * (`prompt-changed`), so no live daemon can still need it. Approvers with a
   * live target are never touched here (another daemon may own them), and
   * neither are approvers this instance is using. Best-effort: never throws.
   * Returns the stopped session names.
   */
  async sweepOrphanApprovers(): Promise<string[]> {
    const stopped: string[] = [];
    try {
      for (const tmuxName of await listSessions()) {
        const m = /^ist--sbot-(.+)-approver$/.exec(tmuxName);
        if (!m) continue;
        const sessionName = tmuxName.slice('ist--'.length);
        if (this.inflight.get(sessionName)) continue;
        if (await sessionExists(`ist--${m[1]}`)) continue;
        console.log(`[SessionStrategy] Orphan approver ${sessionName} (target ist--${m[1]} gone) — stopping`);
        this.stopApprover(sessionName);
        stopped.push(sessionName);
      }
    } catch (e) {
      console.log(`[SessionStrategy] orphan approver sweep skipped: ${(e as Error).message}`);
    }
    return stopped;
  }

  /**
   * Auto-generated temp profile bookkeeping (WS3). `resolvedProfile` caches the
   * `-p <name>` value across decide() calls; `tempProfilePath` is the file to
   * unlink on cleanup() (undefined when the legacy/by-name path is used).
   */
  private resolvedProfile?: string;
  private tempProfilePath?: string;

  /**
   * Resolve the profile name to pass to `isesh start -p <name>`.
   *
   * Precedence: customPromptText > customProfileFile > options.profile. The
   * first two may synthesize a temporary profile file under the profiles dir;
   * the result is cached so repeated decide() calls reuse one temp profile.
   */
  private resolveProfileName(): string {
    if (this.resolvedProfile) return this.resolvedProfile;

    const dir = profilesDir();

    // 1) Inline prompt text → synthesize a temp profile.
    if (this.options.customPromptText) {
      const { profileName, filePath } = writeInlineProfile(
        dir,
        this.options.customPromptText
      );
      this.tempProfilePath = filePath;
      this.resolvedProfile = profileName;
      console.log(`[SessionStrategy] Wrote inline temp profile: ${filePath}`);
      return profileName;
    }

    // 2) Custom profile file path.
    if (this.options.customProfileFile) {
      try {
        const abs = isAbsolute(this.options.customProfileFile)
          ? this.options.customProfileFile
          : resolvePath(this.options.customProfileFile);
        // Already a profile in the profiles dir → use by name, no temp/cleanup.
        if (dirname(abs) === dir) {
          this.resolvedProfile = basename(abs).replace(/\.md$/i, '');
          return this.resolvedProfile;
        }
        // Otherwise copy into a temp profile so `-p <name>` can resolve it,
        // ensuring the response protocol is present.
        const raw = readFileSync(abs, 'utf-8');
        const profileName = deriveInlineProfileName(raw);
        const filePath = join(dir, `${profileName}.md`);
        mkdirSync(dir, { recursive: true });
        const content = raw.includes('[SBOT_DECISION]')
          ? raw
          : `${raw.trimEnd()}\n${INLINE_PROTOCOL_FOOTER}`;
        writeFileSync(filePath, content, 'utf-8');
        this.tempProfilePath = filePath;
        this.resolvedProfile = profileName;
        console.log(`[SessionStrategy] Copied custom profile → temp: ${filePath}`);
        return profileName;
      } catch (e) {
        // Medium #3: a bad customProfileFile (missing / unreadable / unwritable
        // dest) must NOT re-throw on every decide(). Warn once, fall back to the
        // named profile, and cache the fallback so subsequent calls don't retry
        // the failing read.
        const fallback = this.options.profile || 'sbot';
        console.warn(
          `[SessionStrategy] customProfileFile '${this.options.customProfileFile}' unusable ` +
            `(${(e as Error).message}); falling back to profile '${fallback}'`
        );
        this.resolvedProfile = fallback;
        return fallback;
      }
    }

    // 3) Legacy: named profile (default 'sbot').
    this.resolvedProfile = this.options.profile;
    return this.resolvedProfile;
  }

  /**
   * Session 이름 생성 (auto-generated)
   */
  private getApproverSessionName(targetSession: string): string {
    if (this.options.approverSession) {
      return this.options.approverSession;
    }
    // ist--worker -> sbot-worker-approver
    const baseName = targetSession.replace(/^ist--/, '');
    return `sbot-${baseName}-approver`;
  }

  /**
   * Approver session 존재 확인 및 생성
   */
  private async ensureApproverSession(targetSession: string): Promise<boolean> {
    const sessionName = this.getApproverSessionName(targetSession);
    // Being started by another call: wait for the same start, init wait included.
    // The session already exists by then, but its CLI is not reading input yet.
    const creating = this.creatingApprovers.get(sessionName);
    if (creating) {
      const ok = await creating;
      if (ok) this.createdApprovers.get(sessionName)?.add(targetSession);
      return ok;
    }
    const started = this.startApproverSession(targetSession, sessionName);
    this.creatingApprovers.set(sessionName, started);
    try {
      return await started;
    } finally {
      if (this.creatingApprovers.get(sessionName) === started) this.creatingApprovers.delete(sessionName);
    }
  }

  private async startApproverSession(targetSession: string, sessionName: string): Promise<boolean> {
    const tmuxSession = `ist--${sessionName}`;

    // 이미 존재하면 OK
    if (await sessionExists(tmuxSession)) {
      // A shared approver we started: record this target as a user too.
      this.createdApprovers.get(sessionName)?.add(targetSession);
      return true;
    }

    // isesh로 session 생성
    console.log(`[SessionStrategy] Creating approver session: ${sessionName}`);
    // Keep `-p <profile>` (carries the permission mode — `dontAsk` for generated
    // judge profiles, 2.6.3 — + the sbot system prompt, translated per-CLI by
    // the adapter's buildArgs). No bypass / tool flags are added here. `--cli`
    // only overrides which CLI binary runs; when unset, isesh keeps its default
    // resolution + auto-fallback (backward compatible).
    // isesh flag contract: `-w <path>` = workspace, `-d` = detach (NO argument).
    // Bug (defect 5): previously `-d, <workspace>` — passed the workspace as the
    // (arg-less) detach flag's value, so the approver never received its
    // workspace (and detach was effectively mis-parsed). Fixed: `-w <workspace>`
    // for the workspace + a standalone `-d` to start detached/background.
    // Resolve the profile name (may synthesize a temp inline profile file).
    const profile = this.resolveProfileName();
    const result = spawnSync('isesh', [
      'start',
      sessionName,
      '-p', profile,
      '-w', this.options.workspace,
      '-d',
      ...(this.options.approverCli ? ['--cli', this.options.approverCli] : []),
    ], { encoding: 'utf-8' });

    if (result.status === 0) {
      const users = this.createdApprovers.get(sessionName) ?? new Set<string>();
      users.add(targetSession);
      this.createdApprovers.set(sessionName, users);
      console.log(`[SessionStrategy] Approver session created with profile: ${profile}`);
      // 세션 초기화 대기 (Claude 시작에 시간이 걸림)
      // async sleep — was sleepSync (a busy-wait `while(Date.now()<end){}` that
      // pinned a CPU core and blocked the event loop for 10s per session create).
      console.log(`[SessionStrategy] Waiting for session initialization...`);
      await this.sleep(APPROVER_INIT_WAIT_MS);
      return true;
    }

    console.error(`[SessionStrategy] Failed to create approver session: ${result.stderr}`);
    return false;
  }

  /**
   * 판단 후 context 정리
   */
  /**
   * Sends `/clear` + Enter, then checks the input box ONCE: text left there
   * (the `/clear` itself or an sbot request) is only logged — no extra keys.
   * Resolves true when the box looked clear (or no check was possible).
   */
  private async clearApproverContext(targetSession: string): Promise<boolean> {
    if (!this.options.clearAfterDecision) return true;

    const sessionName = this.getApproverSessionName(targetSession);
    const tmuxSession = `ist--${sessionName}`;

    console.log(`[SessionStrategy] Clearing approver context`);

    // /clear 명령 전송 (tmux argv: send-keys -t <tmuxSession> /clear Enter)
    await approverSend(tmuxSession, '/clear', { enter: true });

    await this.sleep(SUBMIT_CHECK_DELAY_MS);
    const screen = await capturePane(tmuxSession, 0, 0, 0, ANSI); // dim ghost text ≠ input
    const box = approverInputText(screen) ?? '';
    if (box.includes('/clear') || approverInputHoldsRequest(screen)) {
      console.warn(
        `[SessionStrategy] /clear left text in the approver input box of ${tmuxSession} ` +
          `(not resent): ${JSON.stringify(box.slice(0, 120))}`
      );
      return false;
    }
    return true;
  }

  async decide(context: ApprovalContext): Promise<ApprovalResult> {
    // Idle stop: a request cancels the approver's idle timer; when the last
    // in-flight decision ends — whatever the outcome (decision, escalate,
    // failure, throw) — the timer is armed again.
    const approverName = this.getApproverSessionName(context.targetSession);
    this.beginUse(approverName);
    const turn = await this.takeApproverTurn(approverName);
    try {
      // Waited behind another judgment: the prompt may be gone by now. Then
      // nothing is sent, the same way as a prompt that changed while judging.
      if (turn.waited && !(await this.targetPromptStillPending(context))) {
        return { decision: 'escalate', reason: PROMPT_CHANGED_REASON, riskLevel: 'moderate', discarded: true };
      }
      return await this.decideOnApprover(context);
    } finally {
      turn.release();
      this.endUse(approverName);
    }
  }

  /**
   * Wait until no other judgment uses this approver, then hold it. `release`
   * must always be called (it lets the next one in). No time limit on the wait,
   * like the judgment itself.
   */
  private async takeApproverTurn(sessionName: string): Promise<{ waited: boolean; release: () => void }> {
    const before = this.approverTurns.get(sessionName);
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    const mine = before ? before.then(() => done) : done;
    this.approverTurns.set(sessionName, mine);
    if (before) await before;
    return {
      waited: !!before,
      release: () => {
        release();
        if (this.approverTurns.get(sessionName) === mine) this.approverTurns.delete(sessionName);
      },
    };
  }

  private async decideOnApprover(context: ApprovalContext): Promise<ApprovalResult> {
    const { targetSession } = context;

    // approver session 확인/생성
    if (!(await this.ensureApproverSession(targetSession))) {
      return {
        decision: 'escalate',
        reason: 'Failed to create approver session',
        riskLevel: 'moderate',
      };
    }

    // Per-request nonce: guards against matching a *stale* [SBOT_DECISION] left
    // in the approver's scrollback from a previous round (/clear does not
    // guarantee immediate scrollback wipe). The bot must echo this nonce, and
    // checkForResponse only accepts a decision carrying it.
    const nonce = this.nextNonce();

    // Never type into a dialog: a trust dialog (default `❯ No, exit`) or any
    // other dialog on the approver pane would take the request's Enter. Not
    // auto-accepted — no keys at all (not even /clear); a human resolves it.
    const approverTmux = `ist--${this.getApproverSessionName(targetSession)}`;
    // B5: the previous decision's /clear must finish before the next paste.
    await this.pendingClear.get(approverTmux)?.catch(() => false);
    const preScreen = await capturePane(approverTmux, 0, 0, 0, ANSI); // visible pane; dim ghost text ≠ input
    const blocker = approverBlocker(preScreen);
    if (blocker) {
      return {
        decision: 'escalate',
        reason: approverBlockedReason(blocker, approverTmux),
        riskLevel: 'moderate',
      };
    }
    // An earlier request left unsubmitted in the box: pasting on top of it
    // would stack requests (and its Enter could submit the stale one).
    // Clear it (C-u) unless the approver is busy, then go on.
    if (approverInputHoldsRequest(preScreen)) {
      if (approverBusy(preScreen)) {
        return { decision: 'escalate', reason: inputStuckReason(approverTmux, 'before send', 'approver busy, not cleared'), riskLevel: 'moderate' };
      }
      if (!(await this.clearInputBox(approverTmux))) {
        return { decision: 'escalate', reason: inputStuckReason(approverTmux, 'before send', 'C-u did not clear it'), riskLevel: 'moderate' };
      }
      console.warn(`[SessionStrategy] cleared a stale request from the input box of ${approverTmux} (C-u) — sending`);
    }

    // approver session에 요청 전송
    const message = this.formatRequest(context, nonce);
    const sent = await this.sendRequest(context, message, nonce);
    if (sent === 'stuck') {
      // 2.7.0-beta.3: press Enter again (no clear, no resend). Never on a busy pane.
      const stuck = await this.retryEnter(approverTmux, nonce);
      if (stuck) {
        return { decision: 'escalate', reason: inputStuckReason(approverTmux, 'after Enter', stuck), riskLevel: 'moderate' };
      }
    }
    if (sent === 'failed') {
      return {
        decision: 'escalate',
        reason: 'Failed to send request to approver session',
        riskLevel: 'moderate',
      };
    }

    // 4. 응답 대기 (nonce 붙은 결정만 인정). No time limit (2.6.4).
    const response = await this.waitForResponse(context, message, nonce);
    if (typeof response === 'object' && 'inputStuck' in response) {
      return { decision: 'escalate', reason: inputStuckReason(approverTmux, 'after Enter', response.inputStuck), riskLevel: 'moderate' };
    }

    // 5. context 정리 (응답 성공/실패 관계없이). The one input-box check after
    // /clear only logs, so it does not hold up the decision.
    const clearing = this.clearApproverContext(targetSession).catch(() => false);
    this.pendingClear.set(approverTmux, clearing);
    void clearing.finally(() => { if (this.pendingClear.get(approverTmux) === clearing) this.pendingClear.delete(approverTmux); });

    if (response === 'approver-gone') {
      return {
        decision: 'escalate',
        reason: 'approver session gone',
        riskLevel: 'moderate',
      };
    }
    if (response === 'prompt-changed') {
      // The prompt this decision was for is no longer on screen. Never act on
      // it: `discarded` tells the caller to drop the result; the decision is
      // the fail-safe `escalate` (never fires keys) for callers that ignore it.
      return {
        decision: 'escalate',
        reason: PROMPT_CHANGED_REASON,
        riskLevel: 'moderate',
        discarded: true,
      };
    }

    return response;
  }

  /**
   * approver session에 판단 요청 전송
   * @ist/basic-messenger 사용 (메시지 + Enter 전송)
   */
  private async sendRequest(
    context: ApprovalContext,
    message: string,
    nonce: string
  ): Promise<'sent' | 'failed' | 'stuck'> {
    const sessionName = this.getApproverSessionName(context.targetSession);
    const tmuxSession = `ist--${sessionName}`;

    console.log(`[SessionStrategy] Sending to: ${sessionName}`);
    console.log(`[SessionStrategy] Message length: ${message.length}`);

    // @ist/basic-messenger로 메시지 전송 (submit: true = Enter 포함)
    const result = await sendMessage(sessionName, message, { submit: true });
    console.log(`[SessionStrategy] Send result:`, result);

    // Ensure Enter is sent (backup in case basic-messenger fails)
    if (!result.success) return 'failed';

    await this.sleep(BACKUP_ENTER_DELAY_MS);
    console.log(`[SessionStrategy] Sending backup Enter to: ${tmuxSession}`);
    const enterStatus = await approverSend(tmuxSession, 'Enter', { asKeyName: true });
    console.log(`[SessionStrategy] Enter result: status=${enterStatus}`);

    // Check that the request left the input box (2026-10-20: a cold approver
    // kept the paste in the box for 8–9 min). The caller recovers once (B5).
    await this.sleep(SUBMIT_CHECK_DELAY_MS);
    if (approverInputHoldsRequest(await capturePane(tmuxSession, 0, 0, 0, ANSI), nonce)) {
      console.warn(`[SessionStrategy] Request ${nonce} still in the input box of ${tmuxSession} — escalating`);
      return 'stuck';
    }
    return 'sent';
  }

  /**
   * 요청 메시지 포맷
   *
   * `[SBOT_REQ] <nonce>` carries a per-request nonce the bot must echo back in
   * its `[SBOT_DECISION] <nonce> <decision>` line (see sbot profile). This lets
   * checkForResponse reject a stale decision from a previous round.
   */
  private formatRequest(context: ApprovalContext, nonce: string): string {
    const { targetSession, content, request } = context;

    // 컨텍스트에서 마지막 N줄만 추출
    const lines = content.split('\n');
    const contextLines = lines.slice(-this.options.contextLines).join('\n');

    // WS4 Track2: enumerate the on-screen prompt options (reusing the detection
    // asset parseClaudePromptOptions) so the bot can answer by INDEX. Only added
    // when options actually parse — otherwise the legacy binary flow is unchanged.
    const structure = parseClaudePromptOptions(content);
    const optionsBlock =
      structure && structure.options.length > 0
        ? `\nOptions (${structure.kind}):\n` +
          structure.options.map((o) => ` ${o.index}) ${o.label}`).join('\n') +
          '\n'
        : '';

    return `[PERMISSION REQUEST]
[SBOT_REQ] ${nonce}
Session: ${targetSession}
Type: ${request.type}
Target: ${request.target || 'N/A'}
Manager: ${this.options.managerSession || 'N/A'}

Context (last ${this.options.contextLines} lines):
---
${contextLines}
---
${optionsBlock}
Decide now — do not spend much time. Judge quickly; if you are not sure,
answer escalate immediately. Reply on ONE line, echoing THIS request's nonce (the value after
[SBOT_REQ] above, i.e. ${nonce}) in place of <nonce>:
  [SBOT_DECISION] <nonce> <approve | reject | escalate | abstain | select N | multiSelect a,b | text MSG | selectThenText N | MSG>
Optionally add a reason line: [SBOT_REASON] <why>

Examples of the CHOICE part (replace <nonce> with ${nonce}, and N/a,b/MSG with real values):
  approve            accept the default / proceed
  reject             decline
  escalate           defer to a human
  abstain            no decision
  select 2           choose option 2 above
  multiSelect 1,3    choose several options
  text ...           free-text reply
  selectThenText 2 | ...   choose an option then add a message`;
  }

  /**
   * Generate a unique per-request nonce (monotonic counter + timestamp).
   * Kept short and regex-safe (base36 digits + hyphen).
   */
  private nextNonce(): string {
    this.requestCounter += 1;
    return `req-${Date.now().toString(36)}-${this.requestCounter.toString(36)}`;
  }

  /**
   * approver session의 응답 대기
   */
  /**
   * No time limit (owner decision 2026-10-10): elapsed time never escalates.
   * The loop ends only when
   *   (a) the bot's decision carrying this request's nonce arrives,
   *   (b) the approver session no longer exists → 'approver-gone', or
   *   (c) the prompt being judged closed or changed → 'prompt-changed'
   *       (the result would apply to a different prompt: discard it), or
   *   (d) the request stayed in the input box after every submit → { inputStuck }.
   * (d) is about submitting, not time: a request that was submitted, or that
   * never shows up in the box, waits as long as it takes.
   */
  private async waitForResponse(
    context: ApprovalContext,
    message: string,
    nonce: string
  ): Promise<ApprovalResult | 'approver-gone' | 'prompt-changed' | { inputStuck: string }> {
    const sessionName = this.getApproverSessionName(context.targetSession);
    const tmuxSession = `ist--${sessionName}`;
    let sinceBoxCheck = 0;
    let attempts = 0;
    let lastExit: number | null = null;
    let submitted = false;

    for (;;) {
      const response = await this.checkForResponse(tmuxSession, nonce);
      if (response) {
        return response;
      }
      if (!(await sessionExists(tmuxSession))) {
        return 'approver-gone';
      }
      if (!(await this.targetPromptStillPending(context))) {
        return 'prompt-changed';
      }

      if (!submitted && sinceBoxCheck >= SUBMIT_RECHECK_INTERVAL_MS) {
        sinceBoxCheck = 0;
        // No Enter while the bot works: the box content may be queued behind its turn.
        const screen = await capturePane(tmuxSession, 0, 0, 0, ANSI);
        if (approverInputHoldsRequest(screen, nonce) && !approverBusy(screen)) {
          if (attempts >= SUBMIT_MAX_ATTEMPTS) {
            const cleaned = await this.clearInputBox(tmuxSession);
            return { inputStuck: `imessenger submit tried ${attempts} time(s), last exit ${lastExit ?? 'none'}, still in the box, not resent; input box ${cleaned ? 'cleared (C-u)' : 'NOT cleared'}` };
          }
          attempts++;
          const r = await runImessengerSubmit(sessionName, message);
          lastExit = r.exitCode;
          submitted = r.exitCode === 0;
          const outcome = submitted ? 'submitted' : `not submitted (exit ${r.exitCode ?? 'none'}${r.error ? `: ${r.error}` : ''})`;
          console.warn(`[SessionStrategy] request ${nonce} found in the input box of ${tmuxSession}, imessenger submit ${attempts}/${SUBMIT_MAX_ATTEMPTS}: ${outcome}`);
        }
      }

      await this.sleep(this.options.pollInterval);
      sinceBoxCheck += this.options.pollInterval;
    }
  }

  /**
   * Is the prompt the bot is judging still the one on the target's screen?
   * Same request (type + whitespace-insensitive target) re-detected on a fresh
   * capture, or — when detection differs (provider / scrollback) — an
   * unchanged dialog tail. A target session that no longer exists, or a
   * screen without a permission prompt, means the prompt closed.
   */
  private async targetPromptStillPending(context: ApprovalContext): Promise<boolean> {
    const now = await capturePane(context.targetSession, 0, 0, 50);
    if (!now || !now.trim()) {
      // Capture failed: closed only when the session itself is gone.
      return await sessionExists(context.targetSession);
    }
    return samePendingPrompt(context.content, context.request, now);
  }

  /**
   * approver session 출력에서 응답 확인
   *
   * Only a `[SBOT_DECISION] <nonce> <decision>` line carrying the *current*
   * request nonce is accepted. A decision from a previous round (still in the
   * scrollback after /clear) carries a different nonce and is ignored — this
   * closes the stale-decision false-match hole.
   */
  private async checkForResponse(tmuxSession: string, nonce: string): Promise<ApprovalResult | null> {
    const content = await capturePane(tmuxSession, 0, 0, 50);  // window 0, pane 0, 50 lines
    if (!content) return null;

    // WS4 Track2: delegate to the rich `[SBOT_DECISION]` parser. It preserves the
    // nonce-anchored stale-decision guard and the [SBOT_REASON]/riskLevel rules,
    // parses the legacy 4 verbs identically, AND recognizes the rich grammar
    // (select/multiSelect/text/selectThenText) — attaching `structured` while
    // projecting `decision` to the legacy 4-verb value (rich selections → approve).
    const parsed = parseSbotDecision(content, nonce);
    if (!parsed) return null;

    return {
      decision: parsed.decision,
      reason: parsed.reason,
      riskLevel: parsed.riskLevel,
      structured: parsed.structured,
    };
  }

  /**
   * A request is still in the approver's input box after the send + backup
   * Enter. Press Enter again (RETRY_ENTER_DELAYS_MS), checking the box after
   * each. Nothing is cleared or resent, so a late submit cannot duplicate the
   * request. Resolves null when the request left the box, or the escalation
   * detail when it did not (the box is then emptied with C-u so the NEXT
   * request is not blocked). A busy pane gets no keys at all.
   *
   * The box is checked again FIRST (2026-11-03, sesh-mgr-beta3 approver,
   * claude-code v2.1.317): a lagging TUI applies the queued paste + Enter
   * 5–7 s after the send. When it submits between the sendRequest check and
   * this one, the pane is busy with OUR request: that is a submit, not a
   * reason to escalate.
   */
  private async retryEnter(tmuxSession: string, nonce: string): Promise<string | null> {
    const first = await capturePane(tmuxSession, 0, 0, 0, ANSI);
    if (!approverInputHoldsRequest(first, nonce)) {
      console.warn(`[SessionStrategy] request ${nonce} left the input box of ${tmuxSession} late (no extra Enter needed)`);
      return null;
    }
    if (approverBusy(first)) {
      return 'approver busy, no extra Enter';
    }
    for (const delay of RETRY_ENTER_DELAYS_MS) {
      await this.sleep(delay);
      await approverSend(tmuxSession, 'Enter', { asKeyName: true });
      await this.sleep(SUBMIT_CHECK_DELAY_MS);
      const screen = await capturePane(tmuxSession, 0, 0, 0, ANSI);
      if (!approverInputHoldsRequest(screen, nonce)) {
        console.warn(`[SessionStrategy] request ${nonce} submitted in ${tmuxSession} after an extra Enter`);
        return null;
      }
      if (approverBusy(screen)) return 'approver busy, no further Enter';
    }
    const cleaned = await this.clearInputBox(tmuxSession);
    return `Enter pressed ${RETRY_ENTER_DELAYS_MS.length} more time(s), still in the box, not resent; input box ${cleaned ? 'cleared (C-u)' : 'NOT cleared'}`;
  }

  /**
   * Empty the approver's input box with C-u (kill to start of line). Esc ×2 is
   * not used: it leaves the `[Pasted text #N …]` placeholder in place, and on an
   * empty box it opens the rewind menu. Up to CLEAR_INPUT_MAX_TRIES presses (a
   * multi-line box may need more than one). A dialog left open afterwards gets
   * one Escape. Resolves true when the box no longer holds a request and no
   * dialog is open. Callers never call this on a busy pane.
   */
  private async clearInputBox(tmuxSession: string): Promise<boolean> {
    let screen = '';
    for (let i = 0; i < CLEAR_INPUT_MAX_TRIES; i++) {
      await approverSend(tmuxSession, 'C-u', { asKeyName: true });
      await this.sleep(CLEAR_INPUT_SETTLE_MS);
      screen = await capturePane(tmuxSession, 0, 0, 0, ANSI);
      if (!approverInputHoldsRequest(screen)) break;
    }
    if (approverBlocker(screen)) {
      await approverSend(tmuxSession, 'Escape', { asKeyName: true });
      await this.sleep(CLEAR_INPUT_SETTLE_MS);
      screen = await capturePane(tmuxSession, 0, 0, 0, ANSI);
    }
    return !approverInputHoldsRequest(screen) && !approverBlocker(screen);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Approver session 정리 (종료)
   */
  cleanup(targetSession: string): void {
    // Remove any auto-generated temp profile first (best-effort) — done even if
    // no session was created, since resolveProfileName() may have written the
    // file before a spawn failure.
    if (this.tempProfilePath) {
      console.log(`[SessionStrategy] Removing inline temp profile: ${this.tempProfilePath}`);
      removeInlineProfile(this.tempProfilePath);
      this.tempProfilePath = undefined;
    }

    // Watch release: also stop leftover approvers whose target is gone.
    void this.sweepOrphanApprovers();

    const sessionName = this.getApproverSessionName(targetSession);
    const users = this.createdApprovers.get(sessionName);
    if (!users) {
      // Reused (not started by us) but used by us and waiting for its idle
      // stop: stop it now rather than leaving it to the timer (daemon shutdown).
      if (this.idleTimers.has(sessionName)) this.stopApprover(sessionName);
      return; // not started by us, or already stopped
    }

    users.delete(targetSession);
    // Shared approver still used by another target → keep it running.
    if (users.size > 0) return;

    this.stopApprover(sessionName);
  }

  /**
   * Stop every approver this instance started (shutdown, or a shared-pool
   * owner recycling its worker). Idempotent.
   */
  cleanupAll(): void {
    if (this.tempProfilePath) {
      console.log(`[SessionStrategy] Removing inline temp profile: ${this.tempProfilePath}`);
      removeInlineProfile(this.tempProfilePath);
      this.tempProfilePath = undefined;
    }
    for (const sessionName of [...this.createdApprovers.keys()]) {
      this.stopApprover(sessionName);
    }
    // Daemon shutdown: an approver waiting for its idle stop (including one this
    // instance reused but did not start) is stopped now, not left running.
    for (const sessionName of [...this.idleTimers.keys()]) {
      this.stopApprover(sessionName);
    }
  }

  private stopApprover(sessionName: string): void {
    const timer = this.idleTimers.get(sessionName);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(sessionName);
    console.log(`[SessionStrategy] Stopping approver session: ${sessionName}`);
    spawnSync('isesh', ['stop', sessionName], { encoding: 'utf-8' });
    this.createdApprovers.delete(sessionName);
  }

  /**
   * Get approver session name for external use
   */
  getApproverSession(targetSession: string): string {
    return this.getApproverSessionName(targetSession);
  }
}
