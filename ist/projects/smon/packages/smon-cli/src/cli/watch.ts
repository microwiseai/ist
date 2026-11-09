/**
 * watch command - Watch sessions and notify manager on events
 *
 * Combines smon-core (Monitor, Notifier) with smon-approval (Approver)
 */

import { spawn, spawnSync } from 'child_process'
import { mkdirSync, openSync, existsSync, writeFileSync, unlinkSync, readFileSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { Command } from 'commander'
import { getDetectionServer, getToken } from '@ist/connection-config'
import { SessionMonitor, Notifier, isPromptScreen, hasIdleInputBox, capturePane, normalizeSessionName, MessageDeliverer, managerLine, managerLineKey, writeDetailFile, DEFAULT_ESCALATION_DIR } from '@ist/smon-core'
import {
  Approver,
  AutoApproveRules,
  parseEscalationDetail,
  formatEscalationNotice,
  extractPromptRegion,
  DEFAULT_ESCALATION_DETAIL,
  setMessengerFrom,
  type EscalationDetailMode,
} from '@ist/smon-approval'
import { applyDaemonMessengerEnv, watchFrom, watchNameFor } from '../messenger/cliSend.js'
import { SessionStrategy, ApprovalStrategy } from '@ist/sbot'
import { createAuditLogger } from '@ist/smon-audit'
import { createAuditedHandler, resolveAuditRequest, type AuditedHandler } from './auditedHandler.js'
import { createManagerGuardHandler } from './managerGuard.js'
import { createKeyConfirmGuard } from './keyConfirmGuard.js'
import { createTargetVerdict } from './targetVerdict.js'
import type { ApprovalHandler } from '@ist/smon-core'
import { createCliNeutralSessionContextResolver } from './sessionContext.js'
import { PassbookProvider } from '../passbook/provider.js'
// WS4 Track3 wiring: rich-response firing. respond() assembles a StructuredResponse
// + per-CLI Keymap into tmux ops delivered by createBasicMessengerDriver (over
// @ist/basic-messenger >=0.2.2 sendKey/sendEscape). getKeymapFor falls back to the
// built-in claude keymap for unknown/adapter-less cliTypes.
//
// @ist/smon-responder is an OPTIONAL dependency (needed only on the rich-response
// path). We keep *type-only* references here — `typeof import(...)` is erased at
// compile time and creates NO runtime import — and load the module lazily at
// runtime via loadStructuredResponder(). When it is absent or unloadable (not
// installed / not entitled), smon still boots and runs: the Approver degrades RICH
// decisions to human escalation ('rich-response:no-responder'). The deterministic
// gate, bot strategy, and legacy single-key approval paths are unaffected.
type ResponderModule = typeof import('@ist/smon-responder')
type RespondFn = ResponderModule['respond']
type GetKeymapForFn = ResponderModule['getKeymapFor']
type ResponderDriver = Parameters<RespondFn>[3]
type StructuredResponse = Parameters<RespondFn>[1]
import { Collector, Logger } from '@ist/smon-debugger'
import { startRetention } from './logRetention.js'
import { buildEpisodeCapturer, type EpisodeCapture, type MonitorPromptCapture } from './episodeHook.js'
import { saveState, cleanupState, listRunningInstances, takeOwnLogFile, findDuplicateWatchers, isExplicitlyWatchedElsewhere, SMON_CLI_VERSION, SMON_SAFETY_FEATURES, type SmonState, type SmonWatchEntries } from '../state/index.js'
import {
  splitWatchArgs,
  createLiveLister,
  createWatchSet,
  createStopConfirmer,
  tmuxIo,
  registrationFor,
  legacySessions,
  ownerElsewhere,
  formatWatchChange,
  exitReason,
  type LiveView,
  type WatchSet,
  type ReconcileResult,
} from './watchSet.js'
import { createSessionClaims } from './sessionClaim.js'
import { startEventLog } from './eventWiring.js'
import { loadAllowPatterns } from './allow.js'
import { loadSmonConfig, KNOWN_APPROVER_CLIS, resolveLongJudgmentNotice, formatLongJudgmentNotice, resolveStuckThresholds } from './config.js'
import {
  readApproverTrust,
  approverTrustWarning,
  usesClaudeApprover,
  listApproverPanes,
  findStaleApprovers,
  type ApproverTrust,
  type ApproverPane,
} from './approverTrust.js'
import { createNotifyOnlyPolicy, createWatchMatcher, parseNotifyOnlyConfig } from './notifyOnly.js'
import { expandPattern } from './sessionPatterns.js'
import {
  resolvePromptCaptureEnabled,
  promptCaptureDirOverride,
  buildPromptEnricher,
  resolvePromptCaptureRawTail,
  checkConfigFile,
} from './promptCaptureWiring.js'
import { loadPromptCore } from './promptCore.js'
import { runTokenPreflight } from './tokenPreflight.js'
import { parseRole, planRoles, resolveSelfWatchOption, resolveSelfWatch, allowsManagerOnly, type RolePlan } from './roles.js'
import { createSelfWatchLock, isValidSelfWatchSession, selfWatchHolder } from './selfWatchLock.js'
import { resolveSession } from './callerGuard.js'
import { createSelfWatchController, type SelfWatchController } from './selfWatchController.js'
import { createApproveOnlyHandler, approveOnlyStartupWarning, warnUnsentNotices } from './approveOnlyHandler.js'
import { createSelfWatchEscalator, isValidEscalateTo, type SelfWatchEscalator } from './selfWatchEscalation.js'
import {
  getSessionCliType,
  registerProvidersForSessions,
  extractCanonicalRequest,
  resolveApprovalKey,
  evaluateStallSignals,
} from './patternProvider.js'

// Server aliases for --server shorthand
const SERVER_ALIASES: Record<string, string> = {
  local: 'ws://localhost:3100/ws',
  remote: 'wss://api.ism.microwiseai.com',
}

/**
 * Resolve server alias to URL, or return as-is if not an alias
 */
function resolveServer(value: string): string {
  return SERVER_ALIASES[value] || value
}

/**
 * Get display label for server URL (alias name if matched, empty otherwise)
 */
function getServerAlias(url: string): string | null {
  for (const [alias, aliasUrl] of Object.entries(SERVER_ALIASES)) {
    if (aliasUrl === url) return alias
  }
  return null
}

// Debugger singleton state
const DEBUGGER_LOCK_FILE = join(homedir(), '.ist', 'smon-debug', 'debugger.lock')

function isDebuggerRunning(): boolean {
  if (!existsSync(DEBUGGER_LOCK_FILE)) {
    return false
  }
  try {
    const pid = parseInt(readFileSync(DEBUGGER_LOCK_FILE, 'utf-8').trim(), 10)
    // Check if process is still running
    process.kill(pid, 0)
    return true
  } catch {
    // Process not running, clean up stale lock
    try { unlinkSync(DEBUGGER_LOCK_FILE) } catch {}
    return false
  }
}

// detector-agent (@ist/detector-agent) PID file
const DETECTOR_AGENT_PID_FILE = join(homedir(), '.ist', 'detection-agent.pid')

/**
 * Check if the local detector-agent daemon is running.
 * smon relies on detector-agent to capture tmux sessions and push to the server.
 * Returns false if the PID file is missing or the process is stale (not running).
 */
export function isDetectorAgentRunning(): boolean {
  if (!existsSync(DETECTOR_AGENT_PID_FILE)) {
    return false
  }
  try {
    const pid = parseInt(readFileSync(DETECTOR_AGENT_PID_FILE, 'utf-8').trim(), 10)
    // Check if process is still running (throws if not)
    process.kill(pid, 0)
    return true
  } catch {
    // Process not running (stale PID file) or unreadable
    return false
  }
}

/**
 * Ensure the local detector-agent daemon is running, auto-starting it if needed.
 *
 * smon only works when detector-agent captures tmux sessions and pushes to the
 * server. Previously we only warned. Now we try to bring it up automatically:
 *
 *   1. If it's already running → skip (never double-start; `detector-agent start`
 *      itself refuses when a live PID file exists, but we short-circuit first).
 *   2. Otherwise run `detector-agent start`, which forks a detached daemon that
 *      writes ~/.ist/detection-agent.pid, then exits. The binary is resolved via
 *      PATH (the `detector-agent` shim → @ist/detector-agent). ENOENT / non-zero
 *      launch → warn and continue (non-fatal).
 *   3. Poll isDetectorAgentRunning() for up to ~5s (the daemon child writes the
 *      PID file a beat after the launcher returns). Up → true; timeout → warn.
 *
 * Returns true if the agent is confirmed running, false if we gave up (caller
 * continues regardless — this is best-effort, never fatal). Called once in the
 * parent before daemon/foreground spawn, so both modes are covered.
 */
export async function ensureDetectorAgentRunning(): Promise<boolean> {
  // 1. Already up → nothing to do (avoid duplicate starts).
  if (isDetectorAgentRunning()) {
    return true
  }

  console.error('detector-agent is not running — starting it automatically...')

  // 2. Launch `detector-agent start` (detached daemon launcher; exits quickly).
  try {
    const result = spawnSync('detector-agent', ['start'], {
      stdio: 'ignore',
    })
    if (result.error) {
      const code = (result.error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        console.error('⚠️  detector-agent binary not found on PATH — cannot auto-start.')
        console.error('   Install it, then run:  detector-agent start')
      } else {
        console.error(`⚠️  Failed to launch detector-agent: ${result.error.message}`)
      }
      console.error('   (Continuing anyway, but no events will be detected until detector-agent is running.)')
      return false
    }
  } catch (e) {
    console.error(`⚠️  Failed to launch detector-agent: ${e instanceof Error ? e.message : String(e)}`)
    console.error('   (Continuing anyway, but no events will be detected until detector-agent is running.)')
    return false
  }

  // 3. Poll for the daemon to come up (PID file written by the detached child).
  const MAX_WAIT_MS = 5000
  const POLL_MS = 300
  const deadline = Date.now() + MAX_WAIT_MS
  while (Date.now() < deadline) {
    if (isDetectorAgentRunning()) {
      console.error('✓ detector-agent started.')
      return true
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }

  // One last check after the loop (covers a start landing right at the deadline).
  if (isDetectorAgentRunning()) {
    console.error('✓ detector-agent started.')
    return true
  }

  console.error('⚠️  detector-agent did not come up within 5s.')
  console.error('   (Continuing anyway, but no events will be detected until detector-agent is running.)')
  return false
}

function lockDebugger(): void {
  mkdirSync(join(homedir(), '.ist', 'smon-debug'), { recursive: true })
  writeFileSync(DEBUGGER_LOCK_FILE, String(process.pid))
}

function unlockDebugger(): void {
  try { unlinkSync(DEBUGGER_LOCK_FILE) } catch {}
}

const SMON_LOG_DIR = join(homedir(), '.ist', 'smon', 'logs')

// IST_SESSION: auto-set when running inside a session
const IST_SESSION = process.env.IST_SESSION

// expandPattern lives in sessionPatterns.ts (shared with `smon status --json`).
export { expandPattern }

/**
 * Register watch command
 */
export function registerWatchCommand(program: Command): void {
  const watchCmd = program
    .command('watch')
    .description('Watch sessions and notify manager on events')
    .argument('[sessions...]', "Session names or patterns (* wildcard). A name is one-shot: it must be running (and not owned by another daemon), and it leaves the watch when it stops. A pattern is live: every running match is watched, stopped ones are removed, new ones added; it lives as long as the notify manager. Earliest registration owns a session. May be omitted with --self-watch -n <manager> (or config 'selfWatch' true) — manager-only self-watch")
    .option('-n, --notify <session>', 'Manager session to notify (auto-detected from IST_SESSION if available)')
    .option('-i, --interval <ms>', 'Polling interval in milliseconds', '1500')
    .option('-v, --verbose', 'Verbose output', false)
    .option('--dry-run', 'Show what would be done without acting', false)
    .option('-d, --daemon', 'Run in background (daemon mode)', false)
    .option('-s, --strategy <type>', 'Entry level: gate-only (L1, Tier D only) | gate-then-bot (L2, bot on ambiguous cases — recommended) | bot-first (L3, bot on every request; denylist still pre-blocks) | notify-only (= --notify-only). Aliases: deterministic→gate-only, session/bot→gate-then-bot')
    .option('--notify-only', "Never send keys to the watched sessions: no auto-approve/reject/rich response/inbox delivery — every waiting prompt is only reported to the manager (with the would-be verdict). Per-session alternative honored by ANY watch daemon: isesh state set smon.notifyOnly true --session <s>. Precedence: this flag > session marker > config 'notifyOnly' > off. A marker file that exists but is corrupt/invalid fails closed (notify-only). Scope: only keys sent by smon are blocked — a direct `imessenger send` from another agent/person still types into the session")
    .option('--role <role>', "Role of the listed sessions: both (default: auto-approve + notify) | approve (send the approval key ONLY on a deterministic rule match; anything else → do nothing, no notice, no bot) | notify (state notices only, never keys = --notify-only). The notify target itself is never notified: if listed it runs as approve", 'both')
    .option('--self-watch', 'Opt in: also watch the notify target (-n manager), by ONE daemon per manager (lock), while this daemon watches at least one notifying session — or the manager ALONE when no other session is given (`smon watch --self-watch -n <manager>`; a manager without workers). Follows the daemon --strategy (rules, then the bot under bot/bot-first); nothing is notified for it — undecided prompts stay on screen. Manager guard (never auto-approved, left for the human): `imessenger key <S> …` whose chosen option on S\'s screen is a persistent grant (don\'t ask again / always / remember) or exits the session, or that cannot be resolved (capture failed, arrows without --expect, multi-key) or uses --force; deprecated `imessenger approve <S> N` (N ≥ 2); `tmux send-keys`. Every other imessenger / isesh command is judged normally. Precedence: --self-watch / --no-self-watch > config selfWatch (smon config set selfWatch true) > off (default)')
    .option('--no-self-watch', "Self-watch off for this daemon, even if config 'selfWatch' is true")
    .option('--profile <name>', 'Profile for bot (Tier B) session', 'sbot')
    .option('--approver-prompt <text>', 'Inline custom prompt text for the Tier B bot (generates a temp profile). Takes precedence over --approver-profile-file and --profile. Ignored under --strategy deterministic (bot unused).')
    .option('--approver-profile-file <path>', 'Path to a custom approver profile .md for the Tier B bot. Takes precedence over --profile. Ignored under --strategy deterministic (bot unused).')
    .option('--approver-cli <type>', 'Tier B approver CLI: claude|codex|cursor|gemini (default: isesh default resolution)')
    .option('--timeout <ms>', 'Tier B bot decision timeout (default: 40000)', '40000')
    .option('--allow <patterns...>', 'Tier D autoApproveRules (regex, matched on command/path). Merged with ~/.ist/smon/allow-patterns.json')
    .option('--circuit-threshold <n>', 'Auto-approvals within window before circuit trips OPEN', '3')
    .option('--circuit-window <ms>', 'Circuit breaker sliding window (default: 30000)', '30000')
    .option('--circuit-cooldown <ms>', 'Circuit OPEN cooldown before auto-approval resumes (default: 300000)', '300000')
    .option('--no-require-visible-menu', 'Allow auto-approval even without a visible menu (default: require)')
    .option('--stall-threshold <seconds>', 'Layer 2 stall backstop: escalate (notify only) if a non-waiting screen stays static this long while the agent is alive and the adapter recognizes no known state. 0 = off (opt-in). Suggested: 180', '0')
    .option('--prompt-capture', 'Force-enable question-screen capture for this daemon even if config promptCapture.enabled=false')
    .option('--no-prompt-capture', 'Disable automatic question-screen capture for this daemon (~/.ist/smon/prompts/YYYY-MM-DD.jsonl). Precedence: --[no-]prompt-capture > config promptCapture.enabled > default on. Config is read at daemon start — restart the daemon after `smon config set promptCapture.enabled …`.')
    .option('--no-notify-idle', 'Disable settled-idle notifications ("Ready for input" when a watched worker finishes a task and settles). Debounced + re-armed per task cycle; on by default.')
    .option('--server <url>', 'Server URL or alias (local, remote). Default: from config or connection-config')
    .option('--allow-expired-token', 'Start even if the IST session token (JWT exp, decoded locally) has expired. Default: refuse (exit 1) — an expired token means blind monitoring. smon then escalates once and reconnects by itself after `detector-agent login`.', false)
    .option('--long-judgment-notice <ms>', "Send the manager ONE info notice per prompt once an sbot (Tier B) judgment has been running this long (never an escalation; the worker stays 'waiting:judging' in smon status). 0 = off. Precedence: this flag > config 'longJudgmentNoticeMs' > 300000 (5 min)")
    .option('--escalation-detail <mode>', "Screen carried by escalation notices: line (one line, legacy) | prompt (whole question block, tail fallback — default) | full (visible screen) | tail:N. Precedence: this flag > config 'escalationDetail' > prompt")

  watchCmd.action(async (sessionPatternsArg: string[] | undefined, options) => {
    const sessionPatterns: string[] = sessionPatternsArg ?? []
    // Resolve server: explicit --server > config.json > connection-config default
    // The *Source fields decide what a daemon child gets in its argv: only values
    // the user typed (source 'cli'); config / default values are re-read by the
    // child at its own start (buildDaemonArgs).
    if (options.server) {
      options.server = resolveServer(options.server)
      options.serverSource = 'cli'
    } else {
      const configForServer = loadSmonConfig()
      if (configForServer.defaultServer) {
        options.server = resolveServer(configForServer.defaultServer)
        options.serverSource = 'config'
      } else {
        options.server = getDetectionServer()
        options.serverSource = 'default'
      }
    }

    // Resolve strategy: explicit --strategy > config.json > 'deterministic' (안전한 기본값).
    // The source decides whether a daemon child gets `-s` (explicit only) — a
    // config default is re-read by the child at its own start (buildDaemonArgs).
    const st = resolveStrategy(options.strategy, loadSmonConfig().defaultStrategy)
    options.strategy = st.strategy
    options.strategySource = st.source

    // Notify-only (CLI): --notify-only, or the --strategy/config alias
    // 'notify-only'. It forces gate-only (no bot is ever consulted for a
    // notify-only daemon, so none is spawned).
    applyNotifyOnlyStrategyAlias(options)

    // Resolve Tier B approver CLI: explicit --approver-cli > config.json.
    // Unset → left undefined so isesh keeps its default resolution + fallback.
    if (options.approverCli) {
      options.approverCliSource = 'cli'
    } else {
      options.approverCli = loadSmonConfig().approverCli
      options.approverCliSource = options.approverCli ? 'config' : 'default'
    }

    // Resolve escalation detail: explicit --escalation-detail > config.json > 'prompt'.
    const esc = resolveEscalationDetail(options.escalationDetail, loadSmonConfig().escalationDetail)
    if (esc.error) {
      console.error(`Error: ${esc.error}`)
      process.exit(1)
    }
    if (esc.warning) console.error(`Warning: ${esc.warning}`)
    options.escalationDetail = esc.mode
    options.escalationDetailSource = esc.source

    // Long sbot judgment notice: --long-judgment-notice > config > core default (5 min).
    const ljn = resolveLongJudgmentNotice(options.longJudgmentNotice, loadSmonConfig().longJudgmentNoticeMs)
    if (ljn.error) {
      console.error(`Error: ${ljn.error}`)
      process.exit(1)
    }
    if (ljn.warning) console.error(`Warning: ${ljn.warning}`)
    options.longJudgmentNoticeMs = ljn.ms
    options.longJudgmentNoticeSource = ljn.source

    // sbot over-judging escalation (owner 2026-10-24): config judgmentTimeoutMs (default 120000, 0 = off).
    // Bot judging time only; human waiting time is never escalated. Ignored by smon-core < 0.4.4.
    const jt = resolveStuckThresholds(loadSmonConfig())
    for (const w of jt.warnings.filter((x) => x.includes('judgmentTimeoutMs'))) console.error(`Warning: ${w}`)
    options.judgmentTimeoutMs = jt.judgmentTimeoutMs
    options.judgmentTimeoutSource = jt.source.judgmentTimeoutMs

    // Token preflight: decode the IST JWT exp locally (claims only, no signature
    // verification). Expired → refuse (exit 1) unless --allow-expired-token;
    // ≤3 days / undecodable / missing → warn only. Runs before the agent auto-start
    // and daemon spawn so the refusal is visible in the caller's terminal.
    const tokenOk = await runTokenPreflight({
      allowExpired: options.allowExpiredToken === true,
      getToken: () => getToken(),
    })
    if (!tokenOk) {
      process.exit(1)
    }

    // Auto-start detector-agent if it's not running (best-effort, non-fatal).
    // smon only works when detector-agent captures sessions and pushes to the server.
    // Runs once here so both daemon and foreground modes are covered (parent starts
    // it before spawn); ensureDetectorAgentRunning() skips if already up.
    await ensureDetectorAgentRunning()

    // Session role (approve | notify | both).
    const role = parseRole(options.role)
    if (!role) {
      console.error(`Error: --role must be one of: approve, notify, both (got '${String(options.role)}')`)
      process.exit(1)
    }
    options.role = role

    // Resolve notifySession: explicit -n option > IST_SESSION env. Required unless
    // every watched session runs with role approve (checked after expansion).
    const notifySession: string | undefined = options.notify || IST_SESSION

    // Explicit names are ONE-SHOT (must be running now); wildcard patterns are
    // remembered and matched live against running sessions by the daemon (no
    // startup expansion, never a stopped session).
    const split = splitWatchArgs(sessionPatterns)
    const wildcardPatterns = split.patterns
    const check = await checkRegistration(split.explicit, notifySession)
    for (const line of check.messages) console.error(line)
    if (check.fatal) process.exit(1)
    const sessions: string[] = check.accepted

    // Self-watch: --self-watch / --no-self-watch (explicit, per commander's value
    // source) > config selfWatch > off. Normalized onto options.selfWatch (boolean)
    // so everything downstream sees the effective value.
    const sw = resolveSelfWatch({
      cliValue: options.selfWatch,
      explicit: watchCmd.getOptionValueSource('selfWatch') === 'cli',
      configValue: (loadSmonConfig() as { selfWatch?: unknown }).selfWatch,
    })
    if (sw.warning) console.warn(`[WARN] ${sw.warning}`)
    options.selfWatch = sw.selfWatch
    options.selfWatchSource = sw.source

    const entryCount = sessions.length + wildcardPatterns.length
    if (entryCount === 0 && check.rejected.length > 0) {
      console.error('Error: nothing left to watch — every explicit session was rejected (not running)')
      process.exit(1)
    }
    // No sessions is allowed only for a manager-only self-watch (--self-watch -n M, or config selfWatch=true).
    const managerOnly = allowsManagerOnly({ sessionCount: entryCount, selfWatch: sw.selfWatch, notifySession, role })
    if (entryCount === 0 && !managerOnly) {
      console.error("Error: No sessions specified (to watch only a manager without workers: smon watch --self-watch -n <manager>, or set 'smon config set selfWatch true')")
      process.exit(1)
    }

    const rolePlan = planRoles({ sessions, patterns: wildcardPatterns, role, notifySession, selfWatch: sw.selfWatch })
    if (rolePlan.needsNotify && !notifySession) {
      console.error('Error: --notify option required (or set IST_SESSION environment variable) — only --role approve runs without a notify target')
      process.exit(1)
    }

    // Check for duplicate monitoring (before daemon spawn!)
    // Only sessions this daemon will actually watch (the notify target may be dropped by planRoles).
    // Explicit sessions: only another EXPLICIT watcher is a duplicate — a daemon that merely
    // self-watches the session yields (its lock releases → standby) (B1).
    // A manager-only daemon has nothing else to do: refuse it while M is already watched
    // (explicitly or by another daemon's active self-watch) instead of idling on standby.
    const duplicates = findDuplicateWatchers(
      [...rolePlan.groups.both, ...rolePlan.groups.notify, ...rolePlan.groups.approve],
      managerOnly && rolePlan.selfWatch ? rolePlan.selfWatch : null,
    )

    if (duplicates.length > 0) {
      console.error('\n  Duplicate monitoring detected!\n')
      const seen = new Set<number>()
      for (const { session, pid } of duplicates) {
        if (!seen.has(pid)) {
          console.error(`  PID ${pid} is already watching: ${session}`)
          seen.add(pid)
        }
      }
      console.error('\nUse "smon stop <pid>" to stop existing instance first.')
      console.error('Or use "smon stop --all" to stop all instances.\n')
      process.exit(1)
    }

    // Handle daemon mode - spawn detached child process
    if (options.daemon) {
      // QA MED-7: the daemon's own warnings go to its log only — repeat them
      // on the launching terminal so whoever starts `-d` actually sees them.
      for (const w of roleStartupWarnings(rolePlan)) console.log(w)
      // The daemon itself sends the manager the one notice; repeat the warning here.
      for (const w of approverStartupWarnings(options)) console.log(w)
      // Only accepted entries reach the daemon (rejected explicit names are not stored).
      spawnDaemon([...sessions, ...wildcardPatterns], notifySession, options)
      return
    }

    await runMonitor(sessions, wildcardPatterns, notifySession, options)
  })
}

/**
 * Registration check of `smon watch` (before the daemon starts):
 *   - an explicit session that is not running is REJECTED (not stored) — one-shot
 *     entries only ever name a running session; to wait for one use a pattern;
 *   - the notify manager must be running (the daemon lives only as long as it).
 * A failed enumeration (tmux error) cannot verify anything: accept with a warning.
 */
export async function checkRegistration(
  explicit: string[],
  notifySession: string | undefined,
  getLive: () => Promise<LiveView | null> = () => createLiveLister({ ttlMs: 0 }).get(),
  ownedBy: (session: string) => number | null = (s) => {
    try { return ownerElsewhere(s, process.pid, Number.POSITIVE_INFINITY, listRunningInstances()) } catch { return null }
  },
): Promise<{ accepted: string[]; rejected: string[]; messages: string[]; fatal: boolean }> {
  if (explicit.length === 0 && !notifySession) return { accepted: [], rejected: [], messages: [], fatal: false }
  const messages: string[] = []
  const rejected: string[] = []
  // Owner addendum 2026-10-25: a later EXPLICIT request for a session that another
  // daemon already owns (explicit entry or matching pattern — earliest registration
  // wins) is refused. A daemon that only self-watches it does not own it.
  for (const s of explicit) {
    const pid = ownedBy(s)
    if (pid !== null) {
      rejected.push(s)
      messages.push(`Rejected: '${s}' is already owned by smon PID ${pid} (earlier registration, explicit or pattern) — not stored. 'smon status' shows the owner.`)
    }
  }
  const remaining = explicit.filter((s) => !rejected.includes(s))
  const live = await getLive()
  if (!live) {
    return {
      accepted: remaining, rejected, fatal: false,
      messages: [...messages, 'Warning: could not list running sessions (tmux) — registration not verified'],
    }
  }
  if (notifySession && !live.isRunning(notifySession)) {
    messages.push(`Error: notify manager '${notifySession}' is not running — a watch lives only as long as its manager`)
    return { accepted: [], rejected, messages, fatal: true }
  }
  for (const s of remaining) {
    if (live.isRunning(s)) continue
    rejected.push(s)
    messages.push(`Rejected: '${s}' is not running — an explicit session must be running when it is registered (not stored). To pick it up when it starts, use a pattern, e.g. '${s}*'.`)
  }
  return { accepted: explicit.filter((s) => !rejected.includes(s)), rejected, messages, fatal: false }
}

/**
 * Role warnings shown on the launching terminal (daemon mode): approve-only
 * sessions are silent by design, and --self-watch sends keys to the manager.
 */
export function roleStartupWarnings(plan: RolePlan): string[] {
  const out: string[] = []
  if (plan.groups.approve.length > 0) out.push(approveOnlyStartupWarning(plan.groups.approve))
  if (plan.selfWatch) {
    out.push(`[WARN] --self-watch: ${plan.selfWatch} (the notify target) will also be watched — rules + bot per --strategy, nothing is notified for it (undecided prompts stay on screen); 'imessenger key <S> …' choosing a persistent-grant / exit option on S's screen (or unresolvable, or --force), deprecated 'imessenger approve <S> N' (N ≥ 2) and 'tmux send-keys' always go to the human.`)
  }
  return out
}

export type StrategySource = 'explicit' | 'config-default' | 'built-in-default'

/**
 * Strategy precedence: explicit -s/--strategy > config.json defaultStrategy >
 * 'deterministic'. Pure.
 */
export function resolveStrategy(explicit: unknown, configDefault: unknown): { strategy: string; source: StrategySource } {
  if (typeof explicit === 'string' && explicit.trim()) return { strategy: explicit, source: 'explicit' }
  if (typeof configDefault === 'string' && configDefault.trim()) return { strategy: configDefault, source: 'config-default' }
  return { strategy: 'deterministic', source: 'built-in-default' }
}

/**
 * Spawn daemon process
 */
function spawnDaemon(
  sessionPatterns: string[],
  notifySession: string | undefined,
  options: Record<string, any>
): void {
  const args = buildDaemonArgs(sessionPatterns, notifySession, options)
  spawnDetached(args, sessionPatterns, notifySession, options)
}

/**
 * argv of the daemon child (`watch …` without --daemon). Pure.
 *
 * `-s` is passed ONLY when the user gave -s/--strategy: a strategy that came
 * from config.json must not be frozen into the child's argv, or a later restart
 * that copies the argv keeps an old default forever. Without `-s` the child
 * reads config.json at its own start.
 */
export function buildDaemonArgs(
  sessionPatterns: string[],
  notifySession: string | undefined,
  options: Record<string, any>
): string[] {
  const args = ['watch', ...sessionPatterns]
  if (notifySession) args.push('-n', notifySession)
  if (options.role && options.role !== 'both') args.push('--role', options.role)
  // Self-watch reaches the child argv only when the user typed it (like -s): a
  // config selfWatch is re-read by the child at its own start. An explicit
  // --no-self-watch is forwarded so the child does not fall back to config.
  // (No source = direct caller: legacy behaviour, forward a true value.)
  const swTyped = options.selfWatchSource === 'cli' || options.selfWatchSource === undefined
  if (swTyped && resolveSelfWatchOption(options.selfWatch)) args.push('--self-watch')
  else if (options.selfWatchSource === 'cli' && options.selfWatch === false) args.push('--no-self-watch')
  if (options.interval !== '1500') {
    args.push('-i', options.interval)
  }
  if (options.verbose) {
    args.push('-v')
  }
  if (options.dryRun) {
    args.push('--dry-run')
  }
  if (options.strategySource === 'explicit' && options.strategy) {
    args.push('-s', options.strategy)
  }
  if (options.profile !== 'sbot') {
    args.push('--profile', options.profile)
  }
  if (options.approverCliSource === 'cli' && options.approverCli) {
    args.push('--approver-cli', options.approverCli)
  }
  if (options.approverPrompt) {
    args.push('--approver-prompt', options.approverPrompt)
  }
  if (options.approverProfileFile) {
    args.push('--approver-profile-file', options.approverProfileFile)
  }
  if (options.timeout !== '40000') {
    args.push('--timeout', options.timeout)
  }
  if (options.allow && options.allow.length > 0) {
    args.push('--allow', ...options.allow)
  }
  if (options.serverSource === 'cli' && options.server) {
    args.push('--server', options.server)
  }
  if (options.stallThreshold && options.stallThreshold !== '0') {
    args.push('--stall-threshold', options.stallThreshold)
  }
  if (options.notifyOnly === true) {
    args.push('--notify-only')
  }
  // Only a value the user typed; a config / default mode is re-read by the child.
  if (options.escalationDetailSource === 'cli' && options.escalationDetail) {
    args.push('--escalation-detail', options.escalationDetail)
  }
  if (options.longJudgmentNoticeSource === 'cli' && typeof options.longJudgmentNoticeMs === 'number') {
    args.push('--long-judgment-notice', String(options.longJudgmentNoticeMs))
  }
  // Commander sets notifyIdle=false only when --no-notify-idle was passed.
  if (options.notifyIdle === false) {
    args.push('--no-notify-idle')
  }
  // Commander sets promptCapture=false only when --no-prompt-capture was passed.
  if (options.allowExpiredToken === true) {
    args.push('--allow-expired-token')
  }
  if (options.promptCapture === false) {
    args.push('--no-prompt-capture')
  } else if (options.promptCapture === true) {
    args.push('--prompt-capture')
  }
  return args
}

function spawnDetached(
  args: string[],
  sessionPatterns: string[],
  notifySession: string | undefined,
  options: Record<string, any>
): void {
  // Ensure log directory exists
  mkdirSync(SMON_LOG_DIR, { recursive: true })

  // Create log file with timestamp
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  const logPath = join(SMON_LOG_DIR, `smon-${timestamp}.log`)
  const logFd = openSync(logPath, 'a')

  // Spawn detached child
  const child = spawn(process.execPath, [process.argv[1], ...args], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    // The child records its own log path in its state file (smon status).
    env: { ...process.env, SMON_LOG_FILE: logPath },
  })

  child.unref()

  console.log(`smon started in daemon mode (PID: ${child.pid})`)
  console.log(`Sessions: ${sessionPatterns.join(', ')}`)
  console.log(`Notify:   ${notifySession ?? '(none — role approve)'}${!options.notify && IST_SESSION ? ' (auto-detected from IST_SESSION)' : ''}`)
  console.log(`Log:      ${logPath}`)
  console.log('\nUse "smon status" to check, "smon stop" to terminate')
  process.exit(0)
}

/**
 * Fold the 'notify-only' strategy alias into the --notify-only flag. When the
 * daemon is notify-only (flag or alias) the entry level is forced to gate-only:
 * the bot would never be consulted, so it must not be spawned either.
 * Returns whether the daemon-level flag is on.
 */
export function applyNotifyOnlyStrategyAlias(options: Record<string, any>): boolean {
  if (String(options.strategy ?? '').toLowerCase() === 'notify-only') {
    options.notifyOnly = true
  }
  if (options.notifyOnly === true) {
    options.strategy = 'gate-only'
  }
  return options.notifyOnly === true
}

/**
 * Resolve the escalation-detail mode. Precedence: CLI flag > config.json >
 * default ('prompt'). An invalid CLI value is an error (the operator typed it);
 * an invalid config value only warns and falls back to the default so a stale
 * config can never stop the watch daemon.
 */
export function resolveEscalationDetail(
  cliValue: unknown,
  configValue: unknown
): { mode: EscalationDetailMode; source: 'cli' | 'config' | 'default'; error?: string; warning?: string } {
  if (cliValue !== undefined && cliValue !== null && cliValue !== '') {
    const mode = parseEscalationDetail(cliValue)
    if (!mode) {
      return {
        mode: DEFAULT_ESCALATION_DETAIL,
        source: 'cli',
        error: `--escalation-detail must be one of: line, prompt, full, tail:N (got "${String(cliValue)}")`,
      }
    }
    return { mode, source: 'cli' }
  }
  if (configValue !== undefined && configValue !== null && configValue !== '') {
    const mode = parseEscalationDetail(configValue)
    if (mode) return { mode, source: 'config' }
    return {
      mode: DEFAULT_ESCALATION_DETAIL,
      source: 'default',
      warning: `ignoring invalid config escalationDetail "${String(configValue)}" — using '${DEFAULT_ESCALATION_DETAIL}'`,
    }
  }
  return { mode: DEFAULT_ESCALATION_DETAIL, source: 'default' }
}

/**
 * WS3 Tier B entry mode derived from --strategy.
 *   'gate'      → L1 gate-only: Tier D only; NO_MATCH → human. Bot never runs.
 *   'bot'       → L2 gate-then-bot: Tier D first; NO_MATCH → bot. (recommended)
 *   'bot-first' → L3 bot-first: bot routed ahead of Tier D MATCH (denylist still
 *                 pre-blocks). Bot is consulted on (almost) every request.
 */
export type StrategyMode = 'gate' | 'bot' | 'bot-first'

/**
 * Normalize the --strategy value to a Tier B entry mode (3-value, WS3).
 *   'gate-only'     | 'deterministic'      | 'gate' → 'gate'      (L1)
 *   'gate-then-bot' | 'session' | 'bot'             → 'bot'       (L2)
 *   'bot-first'                                     → 'bot-first' (L3)
 * Legacy aliases ('deterministic'→gate-only, 'session'/'bot'→gate-then-bot) are
 * accepted for backward compatibility. Unknown/empty → 'gate' (safe default).
 */
export function normalizeStrategyMode(s: string | undefined): StrategyMode {
  const v = (s || '').toLowerCase()
  switch (v) {
    case 'bot-first':
      return 'bot-first'
    case 'gate-then-bot':
    case 'session':
    case 'bot':
      return 'bot'
    case 'gate-only':
    case 'deterministic':
    case 'gate':
    default:
      return 'gate'
  }
}

/**
 * WS4 Track3 — assemble the `structuredResponder` callback the Approver injects.
 * Pure composition: `(session, response, cliType) => respond(session, response,
 * getKeymapFor(cliType), driver)`. `respond`/`getKeymapFor`/`driver` are passed in
 * (supplied by loadStructuredResponder from the lazily-loaded @ist/smon-responder,
 * or by tests). Kept pure/synchronous so it stays trivially unit-testable.
 */
export function buildStructuredResponder(
  driver: ResponderDriver,
  deps: { respond: RespondFn; getKeymapFor: GetKeymapForFn }
) {
  return (
    session: string,
    response: StructuredResponse,
    cliType?: string
  ) => deps.respond(session, response, deps.getKeymapFor(cliType), driver)
}

/** One-time guard so the "responder unavailable" warning is logged at most once. */
let responderUnavailableWarned = false

/**
 * Lazily load the OPTIONAL @ist/smon-responder and assemble the structuredResponder
 * the Approver injects for RICH decisions (select/multiSelect/text/selectThenText).
 *
 * Returns `undefined` when the package is absent or fails to load (e.g. not
 * installed / not entitled in the registry). In that case the Approver fails SAFE:
 * RICH decisions escalate to a human ('rich-response:no-responder'), while the
 * deterministic Tier D gate, Tier B bot strategy, and legacy single-key approval
 * paths keep working unchanged. Never throws — smon must boot even without responder.
 *
 * `importer` is injectable for tests; it defaults to the real dynamic import.
 */
export async function loadStructuredResponder(
  importer: () => Promise<ResponderModule> = () => import('@ist/smon-responder')
): Promise<ReturnType<typeof buildStructuredResponder> | undefined> {
  try {
    const mod = await importer()
    // Build the tmux driver only after the module resolves (its @ist/basic-messenger
    // import is lazy + memoized inside the responder).
    const driver = mod.createBasicMessengerDriver()
    return buildStructuredResponder(driver, { respond: mod.respond, getKeymapFor: mod.getKeymapFor })
  } catch (err) {
    if (!responderUnavailableWarned) {
      responderUnavailableWarned = true
      const cause = err instanceof Error ? err.message : String(err)
      console.error(
        '⚠️  @ist/smon-responder not available — rich structured responses disabled. ' +
        'RICH bot decisions will escalate to a human (deterministic gate + notifications still active). ' +
        `(${cause})`
      )
    }
    return undefined
  }
}

/**
 * Map a Tier B entry mode onto the Approver's canonical 3-level `entryLevel`.
 */
export function strategyModeToEntryLevel(
  mode: StrategyMode
): 'gate-only' | 'gate-then-bot' | 'bot-first' {
  switch (mode) {
    case 'bot-first':
      return 'bot-first'
    case 'bot':
      return 'gate-then-bot'
    case 'gate':
    default:
      return 'gate-only'
  }
}

/**
 * Run monitor in foreground.
 * Exported for the wiring unit test (verifies the Approver is constructed with an
 * injected `structuredResponder`); not part of the CLI's public surface.
 */
/**
 * sbot approver setup check at `smon watch` start (read-only). null when the
 * daemon does not consult a Claude approver (gate-only, notify-only, other CLI).
 *   lines  → terminal warnings (trust not confirmed; approvers in an old folder)
 *   notice → the ONE manager notice for this daemon start (null when trusted and none stale)
 */
export function approverStartupCheck(
  options: Record<string, any>,
  deps: { trust?: () => ApproverTrust; panes?: () => ApproverPane[] } = {},
): { trust: ApproverTrust; lines: string[]; notice: string | null } | null {
  // role notify sends no keys (no bot); role approve uses the gate only, except a self-watch
  // (which follows the daemon strategy).
  const notifyOnly = options.notifyOnly === true || options.role === 'notify' ||
    (options.role === 'approve' && options.selfWatch !== true) ||
    String(options.strategy ?? '').trim().toLowerCase() === 'notify-only'
  if (!usesClaudeApprover({ mode: normalizeStrategyMode(options.strategy), notifyOnly, approverCli: options.approverCli })) return null
  const trust = (deps.trust ?? readApproverTrust)()
  const stale = findStaleApprovers((deps.panes ?? listApproverPanes)(), trust.workspace)
  const lines: string[] = []
  const parts: string[] = []
  const warning = approverTrustWarning(trust)
  if (warning) {
    lines.push(`⚠️  sbot approver: ${warning}`)
    parts.push(warning)
  }
  if (stale.length > 0) {
    lines.push(`⚠️  sbot approver: ${stale.length} approver session(s) run outside ${trust.workspace} (started by sbot < 2.6.5) — restart each (sbot starts a fresh one in the approver folder on the next judgment):`)
    for (const a of stale) lines.push(`     ${a.restart}    (cwd ${a.cwd})`)
    parts.push(`${stale.length} approver session(s) were started by an older sbot outside ${trust.workspace} — restart: ${stale.map((a) => a.restart).join('; ')}`)
  }
  return { trust, lines, notice: parts.length > 0 ? parts.join(' | ') : null }
}

/** Terminal lines of approverStartupCheck (for the `-d` parent). Never throws. */
export function approverStartupWarnings(options: Record<string, any>): string[] {
  try {
    return approverStartupCheck(options)?.lines ?? []
  } catch {
    return []
  }
}

/** Live-state role of an approve pipeline's sessions: the self-watched manager or approve-only. Pure. */
export function approvePipelineLiveRole(selfWatch?: boolean): 'self-watch' | 'approve' {
  return selfWatch === true ? 'self-watch' : 'approve'
}

export async function runMonitor(
  allSessions: string[],
  allPatterns: string[],
  notifySessionArg: string | undefined,
  options: Record<string, any>
): Promise<void> {
  // Own daemon log path (from the `-d` parent); take it before anything is spawned.
  const ownLogFile = takeOwnLogFile()
  // ── Session roles: partition into the primary group (CLI role both|notify)
  //    and the approve-only group; self-watch of the notify target is added
  //    later under a lock. Each session lives in exactly ONE monitor.
  const rolePlan: RolePlan = planRoles({
    sessions: allSessions,
    patterns: allPatterns,
    role: parseRole(options.role) ?? 'both',
    notifySession: notifySessionArg,
    selfWatch: resolveSelfWatchOption(options.selfWatch),
  })
  const primaryRole = rolePlan.role === 'approve' ? null : rolePlan.role
  const sessions: string[] = primaryRole ? rolePlan.groups[primaryRole] : []
  const patterns: string[] = primaryRole ? allPatterns : []
  const approveSessions: string[] = rolePlan.groups.approve
  const hasPrimary = sessions.length > 0 || patterns.some((p) => p.includes('*'))
  // The user's own --notify-only (or strategy alias) blocks keys for EVERY group,
  // approve-only/self-watch included. `--role notify` sends no keys to ANY
  // session: planRoles keeps the manager out of every group and disables
  // self-watch, and (defence in depth) approve pipelines are notify-only too.
  const userNotifyOnly = options.notifyOnly === true
  const noKeysAtAll = userNotifyOnly || primaryRole === 'notify'
  if (primaryRole === 'notify') options.notifyOnly = true
  const notifySession: string = notifySessionArg ?? ''

  // ── Pattern-based live watch: registration time (first registration wins
  //    across daemons), shared live-session listing, per-session claims.
  const registeredAt = Date.now()
  const pollMs = parseInt(options.interval, 10) || 1500
  const liveLister = createLiveLister({ ttlMs: Math.min(500, Math.floor(pollMs / 2)) })
  let instancesCache: { at: number; list: SmonState[] } | null = null
  let instancesSeq = -1
  const instancesNow = (): SmonState[] => {
    const now = Date.now()
    // Reset on each new listing (see sourceFor); the age bound covers callers outside a poll.
    if (!instancesCache || now - instancesCache.at > pollMs) {
      let list: SmonState[] = []
      try { list = listRunningInstances() } catch { list = [] }
      instancesCache = { at: now, list }
    }
    return instancesCache.list
  }
  // Owner by registration, or (MED-2) another daemon still self-watching that
  // manager: a claimer never acts until the self-watcher has yielded.
  const ownerOf = (s: string): number | null =>
    ownerElsewhere(s, process.pid, registeredAt, instancesNow()) ?? selfWatchHolder(s)
  const claims = createSessionClaims({ ownerElsewhere: ownerOf, log: (m) => console.error(m) })
  const approvePatterns: string[] = rolePlan.role === 'approve' ? allPatterns.filter((p) => p.includes('*')) : []
  // Stop confirmation for exit-on-manager-stop and one-shot drops (HIGH-1).
  const stopConfirmer = createStopConfirmer({ hasSession: (n) => tmuxIo.has(n) })
  // Approvals / judgments in flight per session (MED-1): such a session is not
  // yielded until the decision finished.
  const inFlight = new Map<string, number>()
  const isBusy = (s: string): boolean => (inFlight.get(s) ?? 0) > 0
  /** A claim-managed session whose claim this daemon does not hold: never act on it. */
  const claimLost = (s: string): boolean => claims.known(s) && !claims.isHeld(s)
  const newWatchSet = (explicit: string[], pats: string[]): WatchSet => createWatchSet({
    explicit,
    patterns: pats,
    registeredAt,
    exclude: notifySessionArg,
    claim: (s) => claims.claim(s),
    release: (s) => claims.release(s),
    ownerOf,
    confirmStopped: (s, live) => stopConfirmer.confirm(s, live),
    busy: isBusy,
  })
  /** Wrap an approval handler: skip when the claim is not held; count in-flight decisions. */
  const trackClaimed = <H extends { handlePermission: (...a: any[]) => Promise<any> }>(h: H): H =>
    new Proxy(h, {
      get(target, prop, recv) {
        if (prop !== 'handlePermission') {
          const v = Reflect.get(target, prop, recv)
          return typeof v === 'function' ? v.bind(target) : v
        }
        return async (session: string, ...rest: any[]) => {
          if (claimLost(session)) {
            console.log(`[CLAIM] ${session}: claim not held by this daemon — prompt left to the owner`)
            return { action: 'skipped', reason: 'claim-not-held', consecutiveApproves: 0 }
          }
          inFlight.set(session, (inFlight.get(session) ?? 0) + 1)
          try {
            const r = await target.handlePermission(session, ...rest)
            // Claim lost while deciding: no escalation / notice from a non-owner
            // (keys were already blocked at fire time, see notifyOnlyAtFire).
            if (claimLost(session)) {
              console.log(`[CLAIM] ${session}: claim lost during the decision — result (${r?.action}) dropped`)
              return { action: 'skipped', reason: 'claim-not-held', consecutiveApproves: 0 }
            }
            return r
          } finally {
            const n = (inFlight.get(session) ?? 1) - 1
            if (n <= 0) inFlight.delete(session)
            else inFlight.set(session, n)
          }
        }
      },
    })

  // MED-1: registration time is taken and the state (with entries) is written
  // BEFORE the first await, so other daemons see this registration at once.
  // `smon sync` signals daemons whose state carries `entries`: the SIGUSR2
  // handler goes in before that first write (the default action would kill us).
  let onSync: () => void = () => {}
  process.on('SIGUSR2', () => onSync())
  try {
    const early = [...rolePlan.groups.both, ...rolePlan.groups.notify, ...rolePlan.groups.approve]
    saveState({
      sessions: early, // nothing watched yet; explicit entries listed for 0.10.4 readers (MED-A)
      ...(allPatterns.some((p) => p.includes('*')) ? { patterns: allPatterns.filter((p) => p.includes('*')) } : {}),
      notifySession,
      interval: pollMs,
      version: SMON_CLI_VERSION,
      features: [...SMON_SAFETY_FEATURES],
      roles: {
        primary: primaryRole,
        approve: [...rolePlan.groups.approve],
        ...(rolePlan.selfWatch ? { selfWatch: { session: rolePlan.selfWatch, status: 'standby' as const } } : {}),
      },
      entries: {
        patterns: allPatterns.filter((p) => p.includes('*')).map((pattern) => ({ pattern, registeredAt, sessions: [] })),
        explicit: early.map((session) => ({ session, registeredAt, watching: false })),
      },
    })
  } catch (e) {
    console.error(`[WATCH] could not write the early daemon state: ${(e as Error)?.message ?? e}`)
  }

  // Event log (@ist/smon-events, see eventWiring.ts): watch.start now, live-file
  // derived events every poll, flushed synchronously on process 'exit'.
  const eventLog = startEventLog({
    sessions: [...rolePlan.groups.both, ...rolePlan.groups.notify, ...rolePlan.groups.approve],
    patterns: allPatterns,
    notify: notifySession,
    selfWatch: rolePlan.selfWatch ?? null,
    selfWatchEscalateTo: loadSmonConfig().selfWatchEscalateTo,
    strategy: options.strategy,
    version: SMON_CLI_VERSION,
    intervalMs: pollMs,
  })

  // Messenger sender (IST_MESSENGER_FROM) of every input this daemon types:
  // the worker / approve-only groups → smon:watch-<manager>, the self-watched
  // manager → smon:<manager>. Each Approver gets its own messengerFrom (one
  // process holds both kinds); the process default covers the Responder path.
  const watchName = watchNameFor(notifySession)
  const groupFrom = watchFrom({ watchName })
  // Keys to the manager (lock-guarded self-watch, or the manager listed into the
  // approve-only group) → smon:<manager>; keys to workers → smon:watch-<manager>.
  const managerSession = notifySession ? normalizeSessionName(notifySession) : ''
  const selfWatchFrom = watchFrom({ watchName, selfWatchManager: managerSession || rolePlan.selfWatch })
  setMessengerFrom(groupFrom)
  // smon-core's notifier spawns `imessenger send` with the inherited env: make
  // that env name the group sender (set before any monitor is built/started).
  applyDaemonMessengerEnv(groupFrom)

  // ── Tier D: deterministic auto-approve rules (--allow + allow-patterns.json) ──
  // The runtime regex rules feed the Tier D gate inside the Approver. File
  // schema/path (~/.ist/smon/allow-patterns.json) is unchanged (backward-compat).
  const filePatterns = loadAllowPatterns()
  const initialAllow: string[] = options.allow || []
  const mergedPatterns = [...new Set([...initialAllow, ...filePatterns])]
  const autoApproveRules = new AutoApproveRules(mergedPatterns)

  // ── Tier B: bot strategy + WS3 entry level. ──
  //   'gate'      (L1 gate-only)     → no bot (Tier D only; NO_MATCH → human)
  //   'bot'       (L2 gate-then-bot) → SessionStrategy bot on NO_MATCH
  //   'bot-first' (L3 bot-first)     → SessionStrategy bot routed ahead of Tier D
  applyNotifyOnlyStrategyAlias(options)
  const mode = normalizeStrategyMode(options.strategy)
  const entryLevel = strategyModeToEntryLevel(mode)
  let botStrategy: ApprovalStrategy | undefined
  if (mode === 'bot' || mode === 'bot-first') {
    // Light validation (only when the bot is actually used): reject obvious
    // typos; otherwise defer to isesh. Unset → isesh default CLI + fallback.
    // KNOWN_APPROVER_CLIS is shared with `config set approverCli` (config.ts).
    if (options.approverCli && !(KNOWN_APPROVER_CLIS as readonly string[]).includes(options.approverCli)) {
      console.error(`Error: --approver-cli must be one of: ${KNOWN_APPROVER_CLIS.join(', ')} (got '${options.approverCli}')`)
      process.exit(1)
    }
    botStrategy = new SessionStrategy({
      managerSession: notifySession,
      profile: options.profile,
      workspace: process.cwd(),
      timeout: parseInt(options.timeout, 10),
      approverCli: options.approverCli,
      // WS3 inline custom prompt (additive). SessionStrategy precedence:
      // customPromptText > customProfileFile > profile. Empty/unset → legacy
      // profile path unchanged.
      customPromptText: options.approverPrompt,
      customProfileFile: options.approverProfileFile,
    })
  } else if (options.approverPrompt || options.approverProfileFile) {
    // gate-only (L1) never consults the bot, so a custom prompt/profile has no
    // effect. Warn instead of silently dropping it.
    console.error(
      '⚠️  --approver-prompt/--approver-profile-file ignored under --strategy deterministic (gate-only): the Tier B bot is not used.'
    )
  }

  // ── de-Claude provider wiring (milestone 1) ──
  // Register a per-cliType pattern provider (from each session's published CLI
  // adapter) into sbot's detection registry BEFORE creating the Approver /
  // SessionMonitor. Detection then dispatches by session cliType. Sessions
  // whose cliType is unknown or lacks an installed adapter keep sbot's built-in
  // (Claude-oriented) fallback patterns — isolated to that path (S3).
  // Approve-only sessions and the self-watched manager get their adapter too,
  // so their gate/bot/manager-guard path is CLI-neutral (codex etc.), not Claude-only.
  const providerReport = await registerProvidersForSessions([
    ...sessions,
    ...rolePlan.groups.approve,
    ...(rolePlan.selfWatch ? [rolePlan.selfWatch] : []),
  ])
  if (providerReport.registered.length > 0) {
    console.log(`Providers: ${providerReport.registered.join(', ')} (adapter-backed detection)`) // eslint-disable-line
  }
  if (providerReport.fallback.length > 0) {
    console.log(`Fallback: ${providerReport.fallback.join(', ')} (built-in patterns — no adapter)`) // eslint-disable-line
  }

  // Create Notifier for Approver (same config as Monitor's internal notifier)
  const notifier = new Notifier({
    notifySession,
    dryRun: options.dryRun,
    verbose: options.verbose,
  })

  // Create Approver: Tier D gate (autoApproveRules) + optional Tier B (bot).
  // cliTypeResolver lets the Approver dispatch detection to the session's
  // adapter provider registered above.
  // WS4 Track3: rich-response firer, from the OPTIONAL @ist/smon-responder loaded
  // lazily here. `undefined` when responder is unavailable → Approver escalates RICH
  // decisions to a human (fail-safe). The Approver invokes this only for RICH
  // decisions (multiSelect/text/selectThenText/select), AFTER its Layer A'/circuit
  // hard-guards.
  const structuredResponder = await loadStructuredResponder()

  // Resolved in the watch action (CLI > config > default); direct callers of
  // runMonitor (tests) fall back to the default.
  const escalationDetail: EscalationDetailMode =
    parseEscalationDetail(options.escalationDetail) ?? DEFAULT_ESCALATION_DETAIL

  // Notify-only policy: CLI flag > session marker (smon.notifyOnly) > config >
  // off. Shared by the Approver (every keystroke) and the monitor (inbox).
  const smonConfig = loadSmonConfig()
  const notifyOnlyConfig = parseNotifyOnlyConfig((smonConfig as { notifyOnly?: unknown }).notifyOnly)
  const notifyOnlyPolicy = createNotifyOnlyPolicy({
    cliFlag: options.notifyOnly === true,
    configValue: notifyOnlyConfig,
    isWatched: createWatchMatcher(sessions, patterns),
    log: (m) => notifier.log(m),
  })
  const daemonNotifyOnly: 'cli' | 'config' | false =
    options.notifyOnly === true ? 'cli' : notifyOnlyConfig === true ? 'config' : false

  // Session workspace (isesh) + own scratchpad for Tier D write targets —
  // shared by every Approver in this daemon (workers, approve-only, self-watch).
  const sessionContextResolver = createCliNeutralSessionContextResolver()

  // passbook (design §2): per-session view of ~/.ist/smon/passbook.json + the old
  // allow-patterns as fleet pass, identity from isesh metadata; hot-reloaded
  // (mtime checked at most every 2 s). smon-approval >= 0.6.6 merges it into
  // TierDOptions (ApproverOptions.passbookFor); an older build ignores the
  // option and keeps the legacy autoApproveRules path (which also carries the
  // fleet pass entries through the interim bridge).
  const passbookProvider = new PassbookProvider()
  const passbookFor = (session: string) => passbookProvider.forSession(session)

  const approver = new Approver({
    notifyOnly: notifyOnlyPolicy.isNotifyOnly,
    // Uncached re-check right before any keystroke (QA LOW-4); no keys without the claim (MED-1).
    notifyOnlyAtFire: (s: string) => claimLost(s) || notifyOnlyPolicy.isNotifyOnlyFresh(s),
    botStrategy,
    entryLevel,
    autoApproveRules,
    notifier,
    dryRun: options.dryRun,
    verbose: options.verbose,
    circuitThreshold: parseInt(options.circuitThreshold, 10),
    circuitWindowMs: parseInt(options.circuitWindow, 10),
    circuitCooldownMs: parseInt(options.circuitCooldown, 10),
    requireVisibleMenu: options.requireVisibleMenu,
    cliTypeResolver: getSessionCliType,
    // M2a-1: canonical target extraction from the session's CLI adapter, so the
    // Tier D gate can regex-match codex (etc.) commands the Claude-oriented
    // parser cannot. Claude path unaffected.
    permissionExtractor: extractCanonicalRequest,
    // M2a-3: adapter 'yes' keystroke (canFire-gated) for non-Claude CLIs, fired
    // via `imessenger approve-key`. Claude path unaffected.
    approvalKeyResolver: resolveApprovalKey,
    // WS4 Track3: fire RICH bot decisions (select/multiSelect/text/selectThenText)
    // through the responder. Legacy single-key approve is unaffected.
    structuredResponder,
    // Screen block attached to every escalation/rejection notice.
    escalationDetail,
    messengerFrom: groupFrom,
    // Unknown option on an older smon-approval build → ignored.
    ...({ sessionContextResolver, passbookFor } as object),
  })

  // ── WS4: structured audit logging (decorator over the Approver) ──
  // smon-core and smon-approval are NOT modified. createAuditedHandler wraps the
  // Approver so every decision is appended as a structured JSONL record (to
  // ~/.ist/smon/audit) capturing what was read + how smon responded, then
  // returns the untouched result. The decorator/mapping is extracted to
  // ./auditedHandler.js so it is unit-testable. createAuditLogger is a no-op
  // when SMON_AUDIT_DISABLED is set; record + mapping are exception-isolated so
  // audit can never break approval. resolveAuditRequest mirrors the Approver's
  // M2a-1 canonical extraction so non-Claude (codex/…) request fidelity matches
  // the actual Tier D decision basis (see its doc for the residual limitation).
  const audit = createAuditLogger({ enabled: !process.env.SMON_AUDIT_DISABLED })
  eventLog.addExitCloser(() => audit.closeSync())
  // F1 stage 1 (T2): one key-confirm guard per daemon, directly over EVERY Approver
  // (primary + approve-only / self-watch) — `imessenger key/approve` confirming a
  // prompt smon handed to a human is never auto-approved, whatever the watch mode.
  const targetVerdict = createTargetVerdict()
  const keyConfirmGuard = (inner: ApprovalHandler): ApprovalHandler => createKeyConfirmGuard(inner, {
    resolveRequest: resolveAuditRequest,
    resolveCliType: getSessionCliType,
    captureTarget: (s) => capturePane(s),
    targetVerdict,
    log: (m) => notifier.log(m),
  })
  const auditedHandler = createAuditedHandler(keyConfirmGuard(approver), audit, {
    manager: notifySession,
    resolveCliType: getSessionCliType,
    resolveRequest: resolveAuditRequest,
  })

  console.log('\n=== smon - Session Monitor Daemon ===\n')
  console.log(`Sessions: ${sessions.join(', ')}`)
  console.log(`Notify:   ${notifySession}${!options.notify && IST_SESSION ? ' (auto-detected from IST_SESSION)' : ''}`)
  console.log(`Entry:    ${entryLevel} (${mode === 'bot-first' ? 'L3' : mode === 'bot' ? 'L2' : 'L1'})`)
  console.log(`Tier B:   ${approver.botStrategyName === 'none' ? 'none (deterministic gate only)' : approver.botStrategyName}`)
  if (options.allow && options.allow.length > 0) {
    console.log(`Allow:    ${options.allow.join(', ')}`)
  }
  console.log(`Profile:  ${options.profile}`)
  console.log(`Timeout:  ${options.timeout}ms`)
  console.log(`Interval: ${options.interval}ms`)
  console.log(`Escalation detail: ${escalationDetail} (${options.escalationDetailSource ?? 'cli'})`)
  if (typeof options.longJudgmentNoticeMs === 'number') {
    console.log(`Long judgment notice: ${formatLongJudgmentNotice(options.longJudgmentNoticeMs)} (${options.longJudgmentNoticeSource ?? 'cli'})`)
  }
  if (typeof options.judgmentTimeoutMs === 'number') {
    console.log(`Judgment timeout (sbot over-judging → escalate): ${formatLongJudgmentNotice(options.judgmentTimeoutMs)} (${options.judgmentTimeoutSource ?? 'config'})`)
  }
  console.log(`Circuit:  ${options.circuitThreshold} approvals / ${options.circuitWindow}ms window, ${options.circuitCooldown}ms cooldown, visibleMenu=${options.requireVisibleMenu}`)
  const serverAlias = getServerAlias(options.server)
  console.log(`Server:   ${options.server}${serverAlias ? ` (${serverAlias})` : ''}`)
  if (options.dryRun) {
    console.log('Mode:     DRY RUN')
  }
  // sbot approver one-time setup (read-only check): warn here and send the
  // manager ONE notice per daemon start. Nothing is written or accepted.
  const approverTrust = (() => { try { return approverStartupCheck(options) } catch { return null } })()
  if (approverTrust) {
    for (const w of approverTrust.lines) console.error(w)
    if (approverTrust.notice && notifySession && !options.dryRun) {
      try { notifier.notify('sbot-approver', 'warning', approverTrust.notice, true) } catch { /* a notice never blocks the watch */ }
    }
  }
  if (daemonNotifyOnly) {
    console.log(`Mode:     NOTIFY-ONLY (${daemonNotifyOnly}) — no keys will be sent to watched sessions (no approve/reject/rich response/inbox delivery); the manager gets notices only`)
  } else {
    console.log('Mode:     normal (per-session smon.notifyOnly markers are honored)')
  }
  console.log('')

  // ── Prompt capture: CLI-agnostic question-screen collection (smon-core
  // waiting path). CLI --no-prompt-capture > config promptCapture.enabled > on.
  // Async + never-throw inside core → zero impact on monitoring/approval.
  // Config is read once here (daemon start); changes need a daemon restart.
  const warn = (m: string) => console.error(m)
  const configWarning = checkConfigFile()
  if (configWarning) warn(configWarning)
  // smonConfig: loaded once above (notify-only policy) — same daemon-start snapshot.
  let promptCaptureEnabled = resolvePromptCaptureEnabled(options.promptCapture, smonConfig, warn)
  // An older @ist/smon-core without prompt capture → warn once, capture off
  // (SessionMonitor itself is unaffected).
  // Always load (silently when capture is off): the PromptCapturer subclass is
  // also the monitor's only public "waiting episode ended" hook (episodeHook).
  const promptCore = await loadPromptCore(undefined, promptCaptureEnabled ? warn : () => {})
  if (promptCaptureEnabled && !promptCore) promptCaptureEnabled = false
  const promptCaptureOptions = promptCaptureEnabled
    ? {
        dir: promptCaptureDirOverride(),
        manager: notifySession,
        source: 'watch',
        rawTail: resolvePromptCaptureRawTail(smonConfig, warn),
        // Async + cached (60s): no synchronous I/O on the approver path.
        enrich: buildPromptEnricher({ resolveRequest: resolveAuditRequest }),
      }
    : false
  // Audit dedupe is per waiting episode: when the monitor ends a session's
  // episode (prompt resolved / non-prompt screen) forget its last audit verdict.
  // Same sink SessionMonitor gives a capturer it builds itself (Notifier.log).
  const monitorCaptureLog = (m: string) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`)
  // No hook (old smon-core / construction failed) → dedupe would silently drop
  // a reappearing prompt: warn and record every decision instead.
  const requireEpisodeHook = (ep: EpisodeCapture, h: AuditedHandler, label: string): MonitorPromptCapture => {
    if (!ep.hooked) {
      warn(`⚠️  audit dedupe disabled for ${label}: waiting-episode hook unavailable (installed @ist/smon-core lacks a usable PromptCapturer) — every decision is recorded`)
      h.setDedupe(false)
    }
    return ep.capture
  }
  const promptCapture = requireEpisodeHook(
    buildEpisodeCapturer(promptCore, promptCaptureOptions, (s) => auditedHandler.reset(s), monitorCaptureLog),
    auditedHandler,
    'the primary monitor',
  )
  console.log(`Prompts:  ${promptCaptureEnabled ? `capture on (${promptCaptureDirOverride() ?? '~/.ist/smon/prompts'})` : 'capture off'}`)

  // Check if any patterns have wildcards (for dynamic detection)
  const hasWildcardPatterns = patterns.some(p => p.includes('*'))

  // ── Live watch sets: every monitor's session list follows its WatchSet,
  //    re-listed on EVERY poll (sessionSourceIntervalMs 0) and removed on the
  //    first listing that misses it (no grace). Reconcile runs inside the
  //    listing, i.e. right before the monitor checks its sessions.
  const watchSets: WatchSet[] = []
  const providerDone = new Set<string>([...sessions, ...rolePlan.groups.approve])
  let persistState: () => void = () => {}
  let checkLifetime: (live: LiveView) => void = () => {}
  const onReconcile = (r: ReconcileResult): void => {
    for (const s of r.ended) console.log(`[WATCH] ${s}: explicit session stopped — entry dropped (one-shot, never re-added)`)
    for (const c of r.changes) {
      const n = formatWatchChange(c)
      console.log(`[WATCH] ${c.session}: ${n.message}`)
      if (notifySession && !options.dryRun) {
        try { notifier.notify(c.session, n.type, n.message, false) } catch { /* a notice never blocks the watch */ }
      }
      if (c.kind === 'added' && !providerDone.has(c.session)) {
        providerDone.add(c.session)
        registerProvidersForSessions([c.session]).catch(() => { /* fallback patterns stay */ })
      }
    }
    if (r.changes.length > 0 || r.ended.length > 0) {
      try { persistState() } catch (e) { console.error(`[WATCH] could not write daemon state: ${(e as Error)?.message ?? e}`) }
    }
  }
  const sourceFor = (set: WatchSet) => ({
    /** The monitor's watch registrations (introspection: tests / diagnostics). */
    watchSet: set,
    list: async (): Promise<string[] | null> => {
      const live = await liveLister.get()
      if (!live) return null
      // One instance-file read per listing (poll), shared by every monitor (LOW).
      if (live.seq !== instancesSeq) {
        instancesSeq = live.seq
        instancesCache = null
      }
      const r = set.reconcile(live)
      onReconcile(r)
      checkLifetime(live)
      return r.watching
    },
  })
  const liveSourceOptions = (set: WatchSet) => {
    watchSets.push(set)
    return { sessionSource: sourceFor(set), sessionSourceIntervalMs: 0, sessionRemoveAfterMisses: 1 }
  }

  let exiting = false
  const primarySet: WatchSet | null = hasPrimary ? newWatchSet(sessions, hasWildcardPatterns ? patterns : []) : null
  const monitor: SessionMonitor | null = !primarySet ? null : new SessionMonitor([], {
    notifySession,
    interval: parseInt(options.interval, 10),
    verbose: options.verbose,
    dryRun: options.dryRun,
    approvalHandler: trackClaimed(auditedHandler),  // audit-wrapped Approver; claim-guarded + in-flight tracked
    serverUrl: options.server,
    ...liveSourceOptions(primarySet),
    // Layer 2 stall backstop (opt-in via --stall-threshold seconds → ms).
    stallThreshold: parseInt(options.stallThreshold, 10) * 1000,
    stallEvaluator: evaluateStallSignals,
    // Settled-idle notifications on by default; --no-notify-idle → false.
    notifyIdle: options.notifyIdle !== false,
    promptCapture,
    // 40s safety-net / stall alerts use the SAME reason+screen format as the
    // Approver's escalations (same mode).
    screenDetailFormatter: (reasonLine: string, screen: string) =>
      formatEscalationNotice(reasonLine, screen, escalationDetail),
    // Inbox auto-delivery is keyboard input too → held for notify-only sessions
    // (uncached: this is the fire point) and, for EVERY session, while a
    // prompt/menu is on the target pane (built-in signals + the shared
    // smon-approval prompt-region extractor; an idle input box wins).
    notifyOnly: notifyOnlyPolicy.isNotifyOnlyFresh,
    inboxPromptDetector: (screen: string) =>
      isPromptScreen(screen) || (!hasIdleInputBox(screen) && extractPromptRegion(screen).found),
    // One INFO notice per prompt once a bot judgment runs this long (0 = off).
    // Resolved in the watch action; direct callers of runMonitor get the core default.
    ...(typeof options.longJudgmentNoticeMs === 'number' ? { longJudgmentNoticeMs: options.longJudgmentNoticeMs } : {}),
    // Bot judgment past this → one escalation per prompt (smon-core >= 0.4.4; ignored by older).
    ...(typeof options.judgmentTimeoutMs === 'number' ? { judgmentTimeoutMs: options.judgmentTimeoutMs } : {}),
    // WS auth-failure escalation + token-expiry milestones + auto re-auth after
    // `detector-agent login` (defaults: probe after 2 misses, ≤1 probe / 5 min,
    // credential poll 15s). Ignored by an older smon-core.
    authGuard: {},
  })

  // ── approve-only pipelines (role approve): gate-only Approver (no bot),
  //    non-approved results swallowed, monitor notifier in dry-run (never sends).
  //    Self-watch (the manager) instead follows the daemon strategy (gate-then-bot
  //    / bot-first incl. the bot) behind the manager guard: key-sending commands
  //    are never auto-approved; undecided/escalated prompts stay on screen.
  const buildApprovePipeline = (list: string[], pipeOpts: { selfWatch?: boolean; messengerFrom?: string; patterns?: string[] } = {}): { monitor: SessionMonitor } => {
    const useBot = pipeOpts.selfWatch === true && botStrategy !== undefined
    const silent = warnUnsentNotices(
      new Notifier({ notifySession: notifySession || '-', dryRun: true, verbose: options.verbose }),
      (m) => console.log(m),
    )
    const policy = createNotifyOnlyPolicy({
      cliFlag: noKeysAtAll,
      configValue: notifyOnlyConfig,
      isWatched: createWatchMatcher(list, pipeOpts.patterns ?? []),
      log: (m) => silent.log(m),
    })
    const approveOnlyApprover = new Approver({
      notifyOnly: policy.isNotifyOnly,
      notifyOnlyAtFire: (s: string) => claimLost(s) || policy.isNotifyOnlyFresh(s),
      ...(useBot ? { botStrategy, entryLevel } : { entryLevel: 'gate-only' as const }),
      autoApproveRules,
      notifier: silent,
      dryRun: options.dryRun,
      verbose: options.verbose,
      circuitThreshold: parseInt(options.circuitThreshold, 10),
      circuitWindowMs: parseInt(options.circuitWindow, 10),
      circuitCooldownMs: parseInt(options.circuitCooldown, 10),
      requireVisibleMenu: options.requireVisibleMenu,
      cliTypeResolver: getSessionCliType,
      permissionExtractor: extractCanonicalRequest,
      approvalKeyResolver: resolveApprovalKey,
      escalationDetail: 'line',
      messengerFrom: pipeOpts.messengerFrom ?? (pipeOpts.selfWatch ? selfWatchFrom : groupFrom),
      ...({ sessionContextResolver, passbookFor } as object),
    })
    const confirmGuarded = keyConfirmGuard(approveOnlyApprover)
    const guarded = pipeOpts.selfWatch
      ? createManagerGuardHandler(confirmGuarded, {
          resolveRequest: resolveAuditRequest,
          resolveCliType: getSessionCliType,
          captureTarget: (s) => capturePane(s),
          log: (m) => notifier.log(m),
        })
      : confirmGuarded
    // B2: the self-watched manager's blocked / undecided prompts are escalated (once per prompt).
    let escalator: SelfWatchEscalator | null = null
    if (pipeOpts.selfWatch) {
      const cfgTo = loadSmonConfig().selfWatchEscalateTo
      if (cfgTo !== undefined && !isValidEscalateTo(cfgTo)) console.error(`[WARN] ignoring invalid config selfWatchEscalateTo "${String(cfgTo)}" — escalating to the manager itself`)
      const deliverer = new MessageDeliverer({ messengerFrom: selfWatchFrom })
      deliverer.setLogger((m) => notifier.log(m))
      escalator = createSelfWatchEscalator({
        escalateTo: isValidEscalateTo(cfgTo) ? cfgTo : null,
        send: (target, line, key) => deliverer.send(target, line, key),
        formatLine: (session, message) => ({
          line: managerLine(session, 'escalation', message, () => writeDetailFile(DEFAULT_ESCALATION_DIR, session, 'escalation', message)),
          key: managerLineKey(session, 'escalation', message),
        }),
        log: (m) => notifier.log(m),
      })
      console.log(`[SELF-WATCH] escalations (guard block / undecidable / approver escalate) → ${isValidEscalateTo(cfgTo) ? cfgTo : 'the manager itself (config selfWatchEscalateTo unset)'}`)
    }
    const swEscalate = escalator
      ? (session: string, screen: string, r: { action: string; reason: string }) => {
          let target: string | undefined
          try { target = resolveAuditRequest(screen, getSessionCliType(session)).target ?? undefined } catch { target = undefined }
          escalator!.onResult(session, screen, r as any, target)
        }
      : undefined
    const handler = createAuditedHandler(
      createApproveOnlyHandler(guarded, (m) => notifier.log(m), swEscalate as any),
      audit,
      { manager: notifySession || '(approve-only)', resolveCliType: getSessionCliType, resolveRequest: resolveAuditRequest },
    )
    // Self-watch: the manager, pinned (lock-guarded; the daemon exits when it stops).
    // Approve-only groups: one-shot explicit names + role-approve patterns, live.
    const m = new SessionMonitor(pipeOpts.selfWatch ? list : [], {
      ...(pipeOpts.selfWatch ? {} : liveSourceOptions(newWatchSet(list, pipeOpts.patterns ?? []))),
      notifySession: notifySession || '-',
      interval: parseInt(options.interval, 10),
      verbose: options.verbose,
      dryRun: true, // notifier + inbox off: approve-only never notifies or types messages
      approvalHandler: pipeOpts.selfWatch ? handler : trackClaimed(handler),
      // Live state file (smon-core >= 0.4.3 merges every monitor of this process):
      // tag these sessions so `smon status` tells the self-watched manager / approve-only apart.
      liveRole: approvePipelineLiveRole(pipeOpts.selfWatch),
      serverUrl: options.server,
      stallThreshold: 0,
      notifyIdle: false,
      // Capture stays off here; the inert capturer only reports episode ends.
      promptCapture: requireEpisodeHook(
        buildEpisodeCapturer(promptCore, false, (s) => { handler.reset(s); escalator?.reset(s) }, monitorCaptureLog),
        handler,
        `approve-only [${[...list, ...(pipeOpts.patterns ?? [])].join(', ')}]`,
      ),
      notifyOnly: policy.isNotifyOnlyFresh,
      inboxPromptDetector: (screen: string) =>
        isPromptScreen(screen) || (!hasIdleInputBox(screen) && extractPromptRegion(screen).found),
    })
    // The monitor builds its own dry-run Notifier (not injectable): make the
    // notices it swallows (safety net, session ended, …) visible in the log.
    const inner = (m as unknown as { notifier?: { notify: (...a: any[]) => void } }).notifier
    if (inner && typeof inner.notify === 'function') warnUnsentNotices(inner as any, (msg) => console.log(msg))
    console.log(approveOnlyStartupWarning([...list, ...(pipeOpts.patterns ?? [])]))
    return { monitor: m }
  }
  // The manager listed into the approve-only group gets its own pipeline so its
  // keys carry smon:<manager> while the workers' keys carry smon:watch-<manager>.
  const approveWorkers = approveSessions.filter((s) => s !== managerSession)
  const approveManager = managerSession && approveSessions.includes(managerSession) ? [managerSession] : []
  const approveGroups = [
    ...(approveWorkers.length > 0 || approvePatterns.length > 0
      ? [buildApprovePipeline(approveWorkers, { messengerFrom: groupFrom, patterns: approvePatterns })]
      : []),
    ...(approveManager.length > 0 ? [buildApprovePipeline(approveManager, { messengerFrom: selfWatchFrom })] : []),
  ]

  // Self-watch (role approve) of the notify target, one daemon per manager (lock).
  if (rolePlan.selfWatch && !isValidSelfWatchSession(rolePlan.selfWatch)) {
    console.error(`[SELF-WATCH] '${rolePlan.selfWatch}' is not a valid session name for the self-watch lock — self-watch disabled`)
  }
  const selfWatch: SelfWatchController | null = rolePlan.selfWatch && isValidSelfWatchSession(rolePlan.selfWatch)
    ? createSelfWatchController({
        lock: createSelfWatchLock(rolePlan.selfWatch, {
          // Self-watch is always overridable (MED-2): yield on the same poll when another
          // daemon's registration (explicit or pattern) covers the manager — even before
          // it claims it (it waits for this lock to go).
          isWatchedElsewhere: (s) => isExplicitlyWatchedElsewhere(s) ||
            instancesNow().some((i) => i.pid !== process.pid && registrationFor(i, s) !== null),
          log: (m) => console.error(m),
        }),
        build: (list) => buildApprovePipeline(list, { selfWatch: true }).monitor,
        onChange: () => persistState(),
        log: (m) => console.log(m),
        error: (m) => console.error(m),
      })
    : null

  const watchedNow = (): string[] => [...new Set([
    ...watchSets.flatMap((w) => [...w.watching().keys()]),
    ...(selfWatch?.status() === 'active' ? [selfWatch.session] : []),
  ])]
  // Approve-only pipelines' sessions (explicit still registered + live pattern matches).
  const approveSetSessions = (): string[] => {
    const sets = watchSets.filter((w) => w !== primarySet)
    return [...new Set(sets.flatMap((w) => [...w.explicitRemaining(), ...w.watching().keys()]))]
  }
  const watchEntries = (): SmonWatchEntries => ({
    patterns: watchSets.flatMap((w) => w.patterns().map((pattern) => ({
      pattern,
      registeredAt: w.registeredAt,
      sessions: [...w.watching()].filter(([, o]) => o.kind === 'pattern' && o.pattern === pattern).map(([s]) => s),
    }))),
    explicit: watchSets.flatMap((w) => w.explicitRemaining().map((session) => ({
      session,
      registeredAt: w.registeredAt,
      watching: w.watching().has(session),
    }))),
  })
  checkLifetime = (live: LiveView) => {
    const reason = exitReason({
      manager: notifySession || undefined,
      // Exit only on a CONFIRMED stop (HIGH-1): 2 listings + has-session; else unknown.
      managerRunning: !notifySession ? null
        : live.isRunning(notifySession) ? (stopConfirmer.confirm(notifySession, live), true)
        : stopConfirmer.confirm(notifySession, live) ? false : null,
      hasEntries: watchSets.some((w) => w.hasEntries()),
      selfWatchActive: selfWatch?.status() === 'active',
    })
    if (reason && !exiting) {
      exiting = true
      console.log(`[WATCH] ${reason}`)
      // Deferred: never tear the monitors down from inside their own poll.
      setImmediate(() => shutdown(reason))
    }
  }
  // Launching session (owner for `smon stop --all` when there is no notify target).
  let startedBy: string | undefined
  try { startedBy = IST_SESSION || resolveSession().sessionName } catch { startedBy = undefined }
  persistState = () => {
    const entries = watchEntries()
    saveState({
      ...(startedBy ? { startedBy } : {}),
      // + explicit entries on standby, for 0.10.4 readers (MED-A); readers of this
      // version use watchingSessions() (= watchedNow()).
      sessions: legacySessions(watchedNow(), entries),
      patterns: allPatterns.some((p) => p.includes('*')) ? allPatterns.filter((p) => p.includes('*')) : undefined,
      entries,
      notifySession,
      interval: parseInt(options.interval, 10),
      notifyOnly: daemonNotifyOnly,
      // Applied strategy (after the notify-only alias) and where it came from.
      ...(options.strategy ? { strategy: String(options.strategy) } : {}),
      ...(options.strategySource ? { strategySource: options.strategySource } : {}),
      version: SMON_CLI_VERSION,
      features: [...SMON_SAFETY_FEATURES],
      ...(ownLogFile ? { logFile: ownLogFile } : {}),
      roles: {
        primary: primaryRole,
        approve: approveSetSessions(),
        ...(selfWatch ? { selfWatch: { session: selfWatch.session, status: selfWatch.status() } } : {}),
      },
    })
  }

  // Save state for status/stop commands (include patterns for reference)
  persistState()

  // Retention: prune ~/.ist/smon/{logs,audit,escalations} older than
  // SMON_LOG_RETENTION_DAYS (default 30, 0 = off) now and once a day. Runs for
  // every `smon watch` — daemon (-d) and foreground alike. Running daemons'
  // advertised log files are always protected.
  const retention = startRetention({
    log: (m) => console.log(m),
    getProtected: () => listRunningInstances().flatMap((i) => (i.logFile ? [i.logFile] : [])),
  })

  const trySelfWatch = () => selfWatch?.tick()
  for (const n of rolePlan.notes) console.log(`Roles:    ${n}`)
  console.log(`Roles:    primary=${primaryRole ?? '-'} [${sessions.join(', ')}] approve=[${approveSessions.join(', ')}] self-watch=${rolePlan.selfWatch ?? 'off'}${options.selfWatchSource ? ` (${options.selfWatchSource})` : ''}`)

  // Start debugger if not already running
  let collector: Collector | null = null
  let logger: Logger | null = null

  if (!isDebuggerRunning()) {
    lockDebugger()
    logger = new Logger()
    collector = new Collector({
      interval: 5000,
      serverUrl: options.server,
      onEvent: (event) => {
        logger!.logEvent(event)
        if (options.verbose) {
          console.log(`[DEBUG] ${event.session}: ${event.type}`)
        }
      },
      onSnapshot: (snapshot) => {
        logger!.logSnapshot(snapshot)
      },
      onLog: options.verbose ? (msg) => console.log(`[DEBUGGER] ${msg}`) : undefined,
    })
    collector.start().catch((err) => {
      console.error(`[DEBUGGER] Failed to start: ${err.message}`)
    })
    console.log(`Debugger: active (${logger.getLogDir()})`)
  } else {
    console.log('Debugger: already running (skipped)')
  }

  // allow-patterns.json 파일 주기적 sync (매 10번째 poll, 즉 interval * 10)
  const syncInterval = parseInt(options.interval, 10) * 10
  const patternSyncTimer = setInterval(() => {
    try {
      const filePatterns = loadAllowPatterns()
      const currentPatterns = autoApproveRules.getPatterns()

      // CLI --allow로 전달된 초기 패턴은 유지하고, 파일 패턴과 merge
      const initialPatterns: string[] = options.allow || []
      const merged = [...new Set([...initialPatterns, ...filePatterns])]

      // 변경 감지: 정렬된 문자열 비교
      const mergedKey = merged.slice().sort().join('\0')
      const currentKey = currentPatterns.slice().sort().join('\0')

      if (mergedKey !== currentKey) {
        autoApproveRules.replacePatterns(merged)
        if (options.verbose) {
          console.log(`[PatternSync] Synced ${merged.length} patterns from allow-patterns.json`)
        }
      }
    } catch (e) {
      // ignore sync errors
    }
    // Self-watch takeover: the previous holder stopped → this daemon takes over.
    trySelfWatch()
  }, syncInterval)

  // A daemon without live watch sets (manager-only self-watch) has no per-poll
  // listing of its own: follow the manager's lifetime on the poll interval.
  const lifetimeTick = async () => {
    const live = await liveLister.get()
    if (live) checkLifetime(live)
  }
  const lifetimeTimer = watchSets.length === 0 ? setInterval(() => { void lifetimeTick() }, pollMs) : null
  // Self-watch is always overridable (owner addendum 2026-10-25): re-check it on
  // every poll, so another daemon's explicit / pattern watch of the manager makes
  // it yield within one interval (was: the 10× pattern-sync period).
  const selfWatchTimer = selfWatch ? setInterval(() => trySelfWatch(), pollMs) : null

  // Graceful shutdown
  const shutdown = (reason = 'shutdown') => {
    console.log('\nShutting down...')
    eventLog.stop(reason)
    clearInterval(patternSyncTimer)
    if (lifetimeTimer) clearInterval(lifetimeTimer)
    if (selfWatchTimer) clearInterval(selfWatchTimer)
    retention.stop()
    monitor?.stop()
    for (const g of approveGroups) g.monitor.stop()
    selfWatch?.stop()
    // Release every per-session claim so the next-earliest registration takes over at once.
    for (const w of watchSets) w.releaseAll()
    claims.releaseAll()
    // WS4: flush/release the audit sink (best-effort; never throws).
    try { audit.close() } catch { /* best-effort */ }
    // Tier B cleanup: stop approver sessions this process created. Previously
    // never called (orphan-session leak). SessionStrategy.cleanup only stops a
    // session when sessionCreated===true — i.e. a *reused* (pre-existing)
    // approver session is deliberately left running (conservative: we do not
    // force-kill sessions we did not start).
    if (botStrategy?.cleanup) {
      for (const session of new Set([...sessions, ...(primarySet ? primarySet.watching().keys() : [])])) {
        try {
          botStrategy.cleanup(session)
        } catch (e) {
          // best-effort cleanup — never block shutdown on it
        }
      }
    }
    if (collector) {
      collector.stop()
      unlockDebugger()
      console.log(`Debug logs: ${logger?.getEventFile()}`)
    }
    cleanupState()
    process.exit(0) // audit + event stream: closeSync() in the 'exit' handler
  }

  process.on('SIGINT', () => shutdown('signal:SIGINT'))
  process.on('SIGTERM', () => shutdown('signal:SIGTERM'))

  // SIGUSR1: reconnect to detection-server (used by `smon reconnect`)
  process.on('SIGUSR1', () => {
    console.log('[smon] Received SIGUSR1 - reconnecting to detection-server...')
    for (const m of [monitor, ...approveGroups.map((g) => g.monitor), selfWatch?.monitor()]) {
      m?.reconnect?.().catch((error: Error) => {
        console.error(`[smon] Reconnect failed: ${error.message}`)
      })
    }
  })

  // SIGUSR2: reconcile now (used by `smon sync`) — re-list running sessions,
  // drop stopped ones, add new matches, take over sessions whose owner left.
  onSync = () => {
    console.log('[smon] Received SIGUSR2 - sync: reconciling watched sessions now')
    liveLister.invalidate()
    instancesCache = null
    trySelfWatch()
    const live = [monitor, ...approveGroups.map((g) => g.monitor)].filter((m): m is SessionMonitor => !!m)
    for (const m of live) {
      // smon-core keeps the re-list private; when absent the next poll does it anyway.
      const refresh = (m as unknown as { refreshFromSource?: (now: number) => Promise<void> }).refreshFromSource
      if (typeof refresh === 'function') {
        refresh.call(m, Date.now()).catch((e: Error) => console.error(`[smon] sync failed: ${e?.message ?? e}`))
      }
    }
    if (live.length === 0) void lifetimeTick()
  }

  // Error handlers - prevent silent crashes
  process.on('uncaughtException', (error) => {
    const ts = new Date().toLocaleTimeString()
    console.error(`[${ts}] [ERROR] Uncaught exception: ${error.message}`)
    console.error(error.stack)
    // Don't exit - keep monitoring
  })

  process.on('unhandledRejection', (reason, promise) => {
    const ts = new Date().toLocaleTimeString()
    console.error(`[${ts}] [ERROR] Unhandled rejection at:`, promise)
    console.error('Reason:', reason)
    // Don't exit - keep monitoring
  })

  trySelfWatch()
  await Promise.all([monitor?.start(), ...approveGroups.map((g) => g.monitor.start())])
}
