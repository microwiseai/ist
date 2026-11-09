#!/usr/bin/env node
/**
 * Multi-Session Detection Agent (Daemon Mode)
 *
 * Monitors ALL ist--* tmux sessions automatically.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { exec } from 'child_process'
import { promisify } from 'util'
import { fileURLToPath } from 'node:url'
import { captureWithAnsi } from './tmux.js'
import {
  getDetectionServer, getDetectionServers, getStatsServer, getMachineId, getLoggedInUserId,
  getToken, getDashboardUrl,
  getSessionProfile, getSessionDetect, getClaudeSessionId, acquireSingletonLock, releaseSingletonLock,
  getSessionManager
} from './config.js'
import type { TokenUsageInfo, CaptureRequest, CaptureResponse, RegisterRequest } from './types.js'
import { WsMetrics } from './ws-metrics.js'
import { pushSession, registerDefaultTokenReaders } from '@ist/token-stats-core'
// CLI 목록 SSOT (ISSUE-003 3단계) — 하드코딩 화이트리스트 대체
import { isRealCliType } from '@ist/detection-types'
import { TokenProducerSupervisor } from './token-producer-supervisor.js'
import { resolveSessionRole } from './session-role.js'
import { getAgentVersionInfo } from './agent-version.js'
import { EventLog, resolveHeartbeatSec } from '@ist/detector-events'
import {
  EXIT_AUTH, AUTH_WATCH_INTERVAL_MS, EXPIRY_WARN_INTERVAL_MS,
  UNCODED_401_THRESHOLD, UNCODED_401_MIN_SPAN_MS,
  AuthFatalError, resolveAuth, decodeJwtUid, expiringSoonMs, expiryWarningMessage,
  authFatalMessage, classifyAuthResponse, tokenSource, parseRetryAfterMs,
  type AuthFatalReason,
} from './auth.js'

/** Primary-server POST outcome (status + parsed body) for per-route handling. */
type HttpResult =
  | { ok: true; status: number; data: any }
  | { ok: false; status: number; body: unknown; retryAfterMs: number | null }

/** `error` (contract) or legacy `code` field of an error body. */
function errorCode(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined
  const b = body as Record<string, unknown>
  return typeof b.error === 'string' ? b.error : typeof b.code === 'string' ? b.code : undefined
}

/** A session name owned by another account is skipped for this long (409). */
export const OWNED_BY_OTHER_BACKOFF_MS = 30 * 60 * 1000
/** Upper bound of the per-session capture backoff after server 404s. */
export const CAPTURE_404_BACKOFF_MAX_MS = 5 * 60 * 1000

const execAsync = promisify(exec)
const SESSION_PREFIX = 'ist--'
// Polling intervals (configurable via env vars)
const POLL_INTERVAL_FAST = parseInt(process.env.POLL_INTERVAL_FAST ?? '200', 10)      // normal operation
const HIBERNATION_AFTER_MS = parseInt(process.env.HIBERNATION_AFTER_MS ?? '60000', 10) // 1 minute → hibernate
const HIBERNATION_HEARTBEAT_MS = parseInt(process.env.HIBERNATION_HEARTBEAT_MS ?? '10000', 10) // 10s heartbeat during hibernation
const SCAN_INTERVAL = 1000
// Poll the server for the user's monitored state. Env-tunable. Under P1 default=ON,
// the agent only needs the effective-OFF (explicit OFF) skip-set.
const MONITORED_POLL_INTERVAL_MS = parseInt(process.env.MONITORED_POLL_INTERVAL_MS ?? '15000', 10) // 15s
const LOG_BASE_DIR = process.env.IST_LOG_DIR ?? `${process.env.HOME}/.ist/logs`
// Daemon log rotation (detector-agent.log). Configurable via env.
const LOG_MAX_BYTES = parseInt(process.env.IST_LOG_MAX_BYTES ?? `${10 * 1024 * 1024}`, 10) // 10MB per file
const LOG_MAX_FILES = parseInt(process.env.IST_LOG_MAX_FILES ?? '3', 10)                   // active + 2 archives
const METRICS_LOG_INTERVAL = parseInt(process.env.METRICS_LOG_INTERVAL ?? '30000', 10)  // 30s
const METRICS_DIR = process.env.IST_METRICS_DIR ?? `${process.env.HOME}/.ist/metrics`
const HISTORY_FILE_MAX_BYTES = 1024 * 1024  // 1MB max for ws-history.jsonl
const TRAILING_WINDOW_MS = 3000              // send for 3s after last content change
const ACTIVE_RESEND_INTERVAL_MS = 2000       // force resend every 2s when active

// Volatile terminal-UI patterns masked *before* the content-change equality
// check so animated spinners / live elapsed-time / token counters don't trigger
// false "content changed" (spinner flapping → hibernation thrash). See
// MultiSessionAgent.normalizeForCompare(). Only affects change detection — the
// content sent to the server is the un-normalized capture.
// Claude Code spinner frames (star cycle · braille · circle variants):
const SPINNER_GLYPHS_RE = /[·✢✳✶✻✽✥✦✧⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷◐◓◑◒]/g
// OSC sequences (e.g. \x1B]0;title\x07) — the title often carries elapsed time;
// ANSI-strip (CSI-only) misses these, so they survive into the stripped capture:
const OSC_SEQUENCE_RE = /\x1B\][\s\S]*?(?:\x07|\x1B\\)/g
// The live "(12s · ↑ 1.2k tokens · esc to interrupt)" status parenthetical:
const INTERRUPT_STATUS_RE = /\((?=[^)]*esc to interrupt)[^)]*\)/gi

// Zombie session cleanup constants
const UNREGISTER_RETRY_INTERVAL_MS = 5000    // retry pending unregisters every 5s
const UNREGISTER_MAX_MEMORY_RETRIES = 3      // max in-memory retries before persisting
const PENDING_UNREGISTERS_DIR = `${process.env.HOME}/.ist/run`
const PENDING_UNREGISTERS_FILE = `${PENDING_UNREGISTERS_DIR}/pending-unregisters.json`

interface PendingUnregister {
  displayName: string
  retryCount: number
  addedAt: number
}
/**
 * Compute dynamic minimum send interval based on actual WS load.
 * Low load → 300ms (fast). High buffer/throughput → up to 3000ms (defensive).
 */
function computeMinInterval(bufferedAmount: number, messagesPerSec: number): number {
  const BASE = 300

  const bpFactor = bufferedAmount < 65536 ? 1.0
    : bufferedAmount < 131072 ? 1.5
    : bufferedAmount < 262144 ? 2.5
    : 5.0

  const tpFactor = messagesPerSec < 5 ? 1.0
    : messagesPerSec < 15 ? 1.3
    : 2.0

  return Math.min(Math.round(BASE * bpFactor * tpFactor), 3000)
}

type SessionStatus = 'idle' | 'active' | 'waiting' | 'stuck' | 'dead'

interface SessionAgent {
  sessionName: string
  displayName: string
  cliType: string
  /** Whether this session has been registered with the server */
  registered: boolean
  /** A register request is currently in flight (thundering-herd de-dup) */
  registering?: boolean
  /** Consecutive register failures (drives exponential backoff) */
  registerFailCount?: number
  /** Epoch ms before which register retries are suppressed (backoff) */
  registerBackoffUntil?: number
  /** Epoch ms until which this session is skipped (409 session_owned_by_other). */
  ownedByOtherUntil?: number
  /** Consecutive capture 404s (server holds no such session for this account). */
  capture404Count?: number
  /** Epoch ms before which captures for this session are suppressed (404 backoff). */
  captureBackoffUntil?: number
  claudeSessionId?: string
  tokenTracker?: any
  profile?: string
  /** Manager (parent) session name for cascade-default detection (pure fact). */
  manager?: string
  // Adaptive polling fields
  status?: SessionStatus
  statusSince?: number           // timestamp when status changed
  currentPollInterval: number    // current polling interval for this session
  lastPollTime?: number          // last time this session was polled
  lastContent?: string           // for hibernation change detection
  pollTimeout?: NodeJS.Timeout   // per-session poll timer
  burstUntil: number             // timestamp: burst mode ends
  lastSendTime: number           // timestamp: last actual send
  lastContentChangeTime: number  // timestamp: last content change (for trailing)
  // File watcher fields
  logFilePath?: string           // watched log file path
  fileWatcher?: fs.FSWatcher     // fs.watch handle
  fileWatchDebounce?: NodeJS.Timeout  // debounce timer
}

function normalizeServerUrl(url: string): string {
  // Convert WS URL to HTTP URL if needed
  url = url.replace(/^ws(s?):\/\//, 'http$1://')
  // Remove trailing /ws path if present
  url = url.replace(/\/ws\/?$/, '')
  return url
}

export interface LogRotateOptions {
  /** Rotate when the active file is >= this many bytes (default: LOG_MAX_BYTES, 10MB). */
  maxBytes?: number
  /** Total files to keep including the active one (default: LOG_MAX_FILES, 3). */
  maxFiles?: number
}

/**
 * Size-based log rotation for the daemon log file.
 *
 * Call this BEFORE opening `logFile` for append (i.e. before the daemon's
 * stdout/stderr is redirected into it). If the file is >= `maxBytes`, it
 * shifts the rotated files (`log.1` -> `log.2`, ...) and moves the active
 * log to `log.1`, deleting any file beyond `maxFiles`. The subsequent
 * `openSync(logFile, 'a')` then starts a fresh, empty active log.
 *
 * With maxFiles=3: detector-agent.log -> .1 -> .2 -> deleted.
 *
 * Uses only node:fs — no external dependencies. Never throws: rotation
 * failures are logged but must not block daemon startup.
 */
export function rotateLogFile(logFile: string, opts: LogRotateOptions = {}): void {
  const maxBytes = opts.maxBytes ?? LOG_MAX_BYTES
  const maxFiles = Math.max(1, opts.maxFiles ?? LOG_MAX_FILES)

  // Only rotate when the active file exists and has exceeded the size limit.
  try {
    if (fs.statSync(logFile).size < maxBytes) return
  } catch {
    return // file doesn't exist yet → nothing to rotate
  }

  const archives = maxFiles - 1 // number of .N backups to keep (maxFiles=3 → .1, .2)

  try {
    if (archives < 1) {
      // Keep only the active file: just discard the old contents.
      fs.rmSync(logFile, { force: true })
      return
    }

    // Drop the oldest archive that would fall outside the retention window.
    const oldest = `${logFile}.${archives}`
    if (fs.existsSync(oldest)) fs.rmSync(oldest, { force: true })

    // Shift remaining archives up: .(i) -> .(i+1)
    for (let i = archives - 1; i >= 1; i--) {
      const from = `${logFile}.${i}`
      if (fs.existsSync(from)) fs.renameSync(from, `${logFile}.${i + 1}`)
    }

    // Move the active log to .1 (a fresh active log is created by the next open).
    fs.renameSync(logFile, `${logFile}.1`)
  } catch (err) {
    console.error(`[Multi-Agent] Log rotation failed for ${logFile}:`, err instanceof Error ? err.message : err)
  }
}

function printDaemonHelp(): void {
  // NOTE: the user-facing help lives in index.ts (it intercepts --help before the
  // daemon path). This is the defensive help for a direct `multi-agent.js` invocation.
  console.log('Usage: detector-agent [start|stop|restart|attach|status] [options]')
  console.log('  --poll-interval <ms>          Polling interval (default: 200)')
  console.log('  --token-tracking              Enable token tracking')
  console.log('  --server <url>                (advanced) override hosted capture API URL(s) — dev/staging only')
}

/**
 * Parse daemon CLI args (hosted-only).
 *
 * The agent runs a single, hosted flow: it captures local tmux sessions and posts
 * them to the hosted detection server (SSOT: @ist/connection-config → production
 * `api.ism.microwiseai.com` by default). Login is ALWAYS required — the fail-closed
 * gate lives in MultiSessionAgent.start().
 *
 * `--server` remains ONLY as an advanced dev/staging override; normal users never
 * need it (the SSOT already resolves to prod hosted).
 */
function parseArgs() {
  const args = process.argv.slice(2)
  const serverArgs: string[] = []
  let statsServerUrl = process.env.STATS_SERVER || getStatsServer()
  // NOTE: identity is derived ONLY from the IST login token (payload.uid). The old
  // `--user` flag / `USER_ID` env override was removed in 0.9.0 — a stale value
  // would make the server reject every request as uid_mismatch (403).
  let enableTokenTracking = process.env.ENABLE_TOKEN_TRACKING !== 'false'  // default: true
  let pollInterval: number | undefined

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--server' || args[i] === '-u') serverArgs.push(args[++i])
    else if (args[i] === '--stats-server') statsServerUrl = args[++i]
    else if (args[i] === '--user') {
      i++ // consume the value; the override no longer exists
      console.warn('[Multi-Agent] --user is no longer supported (identity comes from the IST login token) — ignored.')
    }
    else if (args[i] === '--instance' || args[i] === '-i') i++ // skip (handled by caller)
    else if (args[i] === '--poll-interval') pollInterval = parseInt(args[++i], 10)
    else if (args[i] === '--token-tracking') enableTokenTracking = true
    else if (args[i] === '--help' || args[i] === '-h') {
      printDaemonHelp()
      process.exit(0)
    }
  }

  // Build serverUrls: CLI --server override > env > connection-config (SSOT, with mirrors).
  // The SSOT default resolves to the hosted production capture server.
  let serverUrls: string[]
  if (serverArgs.length > 0) {
    // Flatten comma-separated values from multiple --server flags (dev/staging override)
    serverUrls = serverArgs.flatMap(s => s.split(',').map(u => u.trim()).filter(Boolean))
  } else {
    // Use getDetectionServers() which handles mirrors + DETECTION_SERVERS env
    serverUrls = getDetectionServers()
  }

  // Normalize and deduplicate
  serverUrls = [...new Set(serverUrls.map(normalizeServerUrl))]

  if (serverUrls.length === 0) {
    // Final fallback: single server from legacy path
    const fallback = process.env.DETECTION_SERVER || getDetectionServer()
    serverUrls = [normalizeServerUrl(fallback)]
  }

  return { serverUrls, statsServerUrl, enableTokenTracking, pollInterval }
}

// Re-exported for existing importers (moved to ./auth.js).
export { decodeJwtExp } from './auth.js'

/** Optional lifecycle hooks (runDaemon wires singleton-lock release). */
export interface AgentHooks {
  /** Called right before an auth-fatal process exit (after stop()). */
  beforeAuthExit?: () => void
  /** Structured event log sink (default: new EventLog() → ~/.ist/logs/detector-events). */
  eventLog?: EventLog
  /** Heartbeat interval in seconds (default: IST_DETECTOR_HEARTBEAT_SEC env or 60; <=0 disables). */
  heartbeatSec?: number
}

/** How often the daily event-log retention check runs (acts at most once per UTC day). */
const EVENT_LOG_PRUNE_CHECK_MS = 60 * 60 * 1000

class MultiSessionAgent {
  private sessions = new Map<string, SessionAgent>()
  private running = false
  /** Set by stop(); a scan still in flight must not add sessions after shutdown. */
  private stopped = false
  private scanTimer: NodeJS.Timeout | null = null
  /**
   * Single-flight scan guard. scanSessions() runs on a 1s setInterval (plus
   * sync/forceRescan/start). The discovery loop awaits (tmux show-environment,
   * dynamic import) between the `sessions.has()` check and `sessions.set()`, so
   * overlapping scans used to create the SAME session several times, leaking the
   * earlier objects' fs.watch + poll timers (CPU feedback loop). Now: while a scan
   * runs, further calls coalesce into ONE follow-up pass and share its promise.
   */
  private scanInFlight: Promise<void> | null = null
  private scanRerunRequested = false
  private monitoredTimer: NodeJS.Timeout | null = null
  /**
   * displayNames whose effective monitored state is OFF (skip-set). Under P1
   * default=ON this is the union of each target's explicit-OFF list — a session
   * turned OFF on ANY detection target is skipped (capture stops globally; accepted
   * cross-effect for P1). Sessions not in this set are detected (default ON).
   */
  private unmonitoredSessions = new Set<string>()
  private tokenPushTimer: NodeJS.Timeout | null = null
  private hibernationTimer: NodeJS.Timeout | null = null
  private activeResendTimer: NodeJS.Timeout | null = null

  private readonly serverUrls: string[]
  private readonly statsServerUrl: string
  private readonly machineId: string
  /**
   * REAL login state — true iff the SSOT credentials file holds a logged-in uid
   * (getLoggedInUserId, written only by `detector-agent login`). Login GATE anchor.
   */
  private readonly isLoggedIn: boolean
  /** credentials.uid at startup (used only for the local uid-consistency check). */
  private readonly loginUserId?: string
  private readonly hooks: AgentHooks
  /** Structured JSONL event log (ist-stats replay). Emits alongside the text log. */
  private readonly eventLog: EventLog
  /** True from start() until the first scan pass completes: discovered sessions → `snapshot`. */
  private snapshotPending = false
  /** true until daemon_start is emitted, so a stop() before start (e.g. auth gate) logs nothing. */
  private daemonStopLogged = true
  private eventLogPruneTimer: NodeJS.Timeout | null = null
  /** Periodic `heartbeat` event (ist-stats uses the last one to bound a run's end time). */
  private heartbeatTimer: NodeJS.Timeout | null = null

  // Fail-closed auth (S4): once set, no further server traffic is sent and the
  // process exits with EXIT_AUTH.
  private authFatal: AuthFatalReason | null = null
  private authWatchTimer: NodeJS.Timeout | null = null
  private lastExpiryWarnAt = 0
  /** Consecutive uncoded 401s from the primary server (+ when the streak began). */
  private uncoded401Count = 0
  private uncoded401Since = 0
  private readonly enableTokenTracking: boolean
  private readonly pollIntervalFast: number

  // HTTP request state (per-server retry delays)
  private httpRetryDelays = new Map<string, number>()
  private lastHttpErrorLog = 0

  // Unregister retry queue (zombie session cleanup)
  private pendingUnregisters: PendingUnregister[] = []
  private unregisterRetryTimer: NodeJS.Timeout | null = null

  // §3.5: supervises the token-producer child (spawn/respawn/kill). Lifecycle only —
  // no token/provider/bucketing logic lives in the detector.
  private producerSupervisor: TokenProducerSupervisor | null = null

  // WS traffic metrics (reused for HTTP metrics)
  private readonly metrics = new WsMetrics({ windowMs: METRICS_LOG_INTERVAL })
  private metricsTimer: NodeJS.Timeout | null = null
  private readonly startTime = Date.now()
  private currentMinInterval = 300  // updated dynamically by computeMinInterval

  constructor(config: ReturnType<typeof parseArgs>, hooks: AgentHooks = {}) {
    this.serverUrls = config.serverUrls
    this.statsServerUrl = config.statsServerUrl
    this.machineId = getMachineId()
    // REAL login identity (SSOT credentials.uid) — reflects `detector-agent login`.
    this.loginUserId = getLoggedInUserId()
    this.isLoggedIn = !!this.loginUserId
    this.hooks = hooks
    this.eventLog = hooks.eventLog ?? new EventLog()
    this.enableTokenTracking = config.enableTokenTracking
    this.pollIntervalFast = config.pollInterval ?? POLL_INTERVAL_FAST
  }

  async start() {
    // Login gate (fail-closed): the agent is hosted-only, so login is ALWAYS required.
    // The gate keys on REAL login state (SSOT credentials.uid via getLoggedInUserId).
    // We never mint our own auth here; identity is the SSOT's authority.
    if (!this.isLoggedIn) {
      console.error(`[Multi-Agent] ERROR: Login required — not logged in (run 'detector-agent login').`)
      console.error(`[Multi-Agent] Dashboard: ${getDashboardUrl()}`)
      process.exit(EXIT_AUTH)
      return
    }

    // Token gate (fail-closed, S4): the server requires a valid IST JWT Bearer and
    // JWTs are never refreshed, so a missing/expired token (or one belonging to a
    // different account than the stored login) stops the agent with a re-login
    // message instead of degrading to tokenless requests.
    if (!this.checkAuthOrFail()) return

    this.running = true
    this.stopped = false
    console.log(`[Multi-Agent] Starting daemon mode (HTTP)...`)
    console.log(`[Multi-Agent] Servers: ${this.serverUrls.join(', ')}${this.serverUrls.length > 1 ? ` (primary: ${this.serverUrls[0]})` : ''}`)
    console.log(`[Multi-Agent] Machine: ${this.machineId.slice(0, 8)}...`)
    console.log(`[Multi-Agent] Mode: hosted · UserId: ${this.currentUserId() ?? '(from token)'}`)
    this.eventLog.emit('daemon_start', '', { pid: process.pid })
    this.snapshotPending = true
    this.daemonStopLogged = false
    this.eventLogPruneTimer = setInterval(() => this.eventLog.maybePrune(), EVENT_LOG_PRUNE_CHECK_MS)
    this.eventLogPruneTimer.unref?.()
    this.startHeartbeat()
    this.startAuthWatch()

    // Reconcile zombie sessions and process pending unregisters from previous runs
    this.reconcileZombieSessions().catch(err => {
      console.error('[Multi-Agent] Reconciliation failed:', err instanceof Error ? err.message : err)
    })
    this.processPendingUnregistersFile().catch(() => {})
    this.startUnregisterRetryTimer()

    // Start scanning and polling immediately (no WS connection needed)
    this.scanSessions()
    this.startPolling()
    this.startSessionScan()
    this.startTokenPushScheduler()
    this.startMetricsLogger()
    this.startActiveResendTimer()
    this.startMonitoredPollTimer()
    this.startTokenProducerSupervisor()
  }

  /**
   * Poll ALL detection targets for the owner's monitored state and cache the
   * effective-OFF (skip) set as the UNION of each target's explicit-OFF list — a
   * session turned OFF on ANY target is skipped. scanSessions (1s) enforces the
   * cache: OFF displayNames are not registered/captured and, if already registered,
   * are unregistered. Reuses authHeaders() (IST JWT Bearer).
   */
  private startMonitoredPollTimer(): void {
    if (this.monitoredTimer) return
    const poll = async () => {
      if (!this.running) return
      const union = new Set<string>()
      let anyOk = false
      const results = await Promise.allSettled(this.serverUrls.map(u => this.httpGetUnmonitored(u)))
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value) {
          anyOk = true
          for (const name of r.value) union.add(name)
        }
      }
      // Only replace the cache if at least one target responded (avoid wiping the
      // skip-set to empty — and re-enabling detection — during a transient outage).
      if (anyOk) this.unmonitoredSessions = union
    }
    poll().catch(() => {}) // initial fetch (scanTimer enforces within ~1s)
    this.monitoredTimer = setInterval(() => { poll().catch(() => {}) }, MONITORED_POLL_INTERVAL_MS)
  }

  /**
   * GET <server>/api/monitor/monitored → the owner's explicit-OFF displayNames
   * (effective-OFF under P1 default=ON). null on error (caller treats as "no data").
   */
  private async httpGetUnmonitored(serverUrl: string): Promise<string[] | null> {
    if (this.authFatal) return null
    try {
      const res = await fetch(serverUrl + '/api/monitor/monitored', {
        headers: { ...this.authHeaders() },
        signal: AbortSignal.timeout(10000),
      })
      if (!res.ok) {
        this.handleAuthResponse(serverUrl, res.status, await res.json().catch(() => undefined))
        return null
      }
      this.noteAuthOk(serverUrl)
      const data = await res.json() as { unmonitored?: string[] }
      return Array.isArray(data.unmonitored) ? data.unmonitored.filter((s): s is string => typeof s === 'string') : []
    } catch {
      return null
    }
  }

  /**
   * §3.5 option A — keep the token-producer running for as long as the detector
   * daemon runs (spawn + respawn-if-dead; killed on stop). Opt-in and minimal:
   * only active under --token-tracking AND when ROOM_TOKEN_PRODUCER_CMD is set,
   * so nothing is spawned unless explicitly configured. No token/data logic here.
   */
  private startTokenProducerSupervisor(): void {
    if (!this.enableTokenTracking) return
    const cmd = process.env.ROOM_TOKEN_PRODUCER_CMD?.trim()
    if (!cmd) return
    const [command, ...args] = cmd.split(/\s+/)
    this.producerSupervisor = new TokenProducerSupervisor({
      command,
      args,
      log: (m) => console.log(`[Multi-Agent] ${m}`),
    })
    this.producerSupervisor.start()
    console.log(`[Multi-Agent] token-producer supervision ON: ${cmd}`)
  }

  /** Emit `heartbeat` {n: watched-session count} every heartbeatSec (unref'd; off if <=0). */
  private startHeartbeat() {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null }
    const sec = this.hooks.heartbeatSec ?? resolveHeartbeatSec()
    if (!(sec > 0)) return
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped) return
      this.eventLog.emit('heartbeat', '', { n: this.sessions.size })
    }, sec * 1000)
    this.heartbeatTimer.unref?.()
  }

  stop() {
    this.running = false
    this.stopped = true
    if (this.eventLogPruneTimer) { clearInterval(this.eventLogPruneTimer); this.eventLogPruneTimer = null }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null }
    if (!this.daemonStopLogged) {
      this.daemonStopLogged = true
      this.eventLog.emit('daemon_stop', '', { pid: process.pid })
    }
    // Clear all session poll timers and file watchers
    for (const session of this.sessions.values()) {
      this.disposeSessionResources(session)
    }
    if (this.scanTimer) clearInterval(this.scanTimer)
    if (this.authWatchTimer) { clearInterval(this.authWatchTimer); this.authWatchTimer = null }
    if (this.monitoredTimer) clearInterval(this.monitoredTimer)
    if (this.hibernationTimer) clearInterval(this.hibernationTimer)
    if (this.activeResendTimer) clearInterval(this.activeResendTimer)
    if (this.tokenPushTimer) clearTimeout(this.tokenPushTimer)
    if (this.metricsTimer) clearInterval(this.metricsTimer)
    if (this.unregisterRetryTimer) clearInterval(this.unregisterRetryTimer)
    if (this.producerSupervisor) { this.producerSupervisor.stop(); this.producerSupervisor = null }

    // Unregister all sessions from server
    for (const session of this.sessions.values()) {
      this.httpUnregisterSession(session.displayName).catch(() => {})
    }
    console.log('[Multi-Agent] Stopped')
  }

  // ==========================================================================
  // HTTP Client Helpers
  // ==========================================================================

  /**
   * Build the Authorization header for server requests (S4, fail-closed).
   *
   * Always `Authorization: Bearer <IST JWT>` (env IST_SESSION_TOKEN or ~/.ist
   * credentials `.token`, re-read on every call so a re-login is picked up live).
   * There is NO tokenless fallback: a missing or confirmed-expired token
   * triggers the auth-fatal stop and throws AuthFatalError, so the request is
   * never sent. An UNDECODABLE token (exp === null) is sent as-is — "can't tell"
   * is not "expired"; the server verifies it and a rejection is handled by
   * handleAuthResponse().
   */
  private authHeaders(): Record<string, string> {
    if (this.authFatal) throw new AuthFatalError(this.authFatal)
    const state = resolveAuth(getToken)
    if (!state.ok) {
      this.triggerAuthFatal(state.reason)
      throw new AuthFatalError(state.reason)
    }
    return { Authorization: `Bearer ${state.token}` }
  }

  /**
   * Identity echoed in request bodies: ALWAYS the uid of the token being sent
   * (payload.uid), re-derived per request so it can never diverge from the
   * Bearer (server rejects a divergent body.userId as uid_mismatch). undefined
   * when the token is missing/undecodable → the field is omitted.
   */
  private currentUserId(): string | undefined {
    const token = getToken()
    return (token && decodeJwtUid(token)) || undefined
  }

  /**
   * Startup token gate. Returns false (after triggering the fatal stop) when the
   * token is missing/expired, or when the stored login uid differs from the
   * token's uid (stale IST_SESSION_TOKEN / mixed credentials → would be
   * rejected as uid_mismatch). Also emits the D-3 pre-expiry warning.
   */
  private checkAuthOrFail(): boolean {
    const state = resolveAuth(getToken)
    if (!state.ok) {
      this.triggerAuthFatal(state.reason)
      return false
    }
    if (state.uid && this.loginUserId && state.uid !== this.loginUserId) {
      this.triggerAuthFatal('mismatch')
      return false
    }
    this.maybeWarnExpiringSoon(true)
    return true
  }

  /** D-3 pre-expiry warning, rate-limited while running. */
  private maybeWarnExpiringSoon(force = false): void {
    const now = Date.now()
    if (!force && now - this.lastExpiryWarnAt < EXPIRY_WARN_INTERVAL_MS) return
    const left = expiringSoonMs(resolveAuth(getToken, now), now)
    if (left === null) return
    this.lastExpiryWarnAt = now
    console.warn(expiryWarningMessage(left))
  }

  /**
   * Re-evaluate the local token periodically so a daemon that crosses the
   * 30-day expiry boundary stops even when idle (no outgoing requests).
   */
  private startAuthWatch(): void {
    if (this.authWatchTimer) return
    this.authWatchTimer = setInterval(() => {
      if (this.authFatal) return
      const state = resolveAuth(getToken)
      if (!state.ok) { this.triggerAuthFatal(state.reason); return }
      this.maybeWarnExpiringSoon()
    }, AUTH_WATCH_INTERVAL_MS)
    this.authWatchTimer.unref?.()
  }

  /**
   * Apply the S4 server auth contract to a response from `serverUrl`. Only the
   * PRIMARY server can stop the agent (a misconfigured mirror must not). Returns
   * true when the response was auth-fatal.
   */
  private handleAuthResponse(serverUrl: string, status: number, body: unknown): boolean {
    if (serverUrl !== this.serverUrls[0]) return false
    const cls = classifyAuthResponse(status, body)
    if (cls.kind === 'fatal') {
      this.triggerAuthFatal(cls.reason, cls.loginCommand)
      return true
    }
    if (cls.kind === 'uncoded401') {
      const now = Date.now()
      if (this.uncoded401Count === 0) this.uncoded401Since = now
      this.uncoded401Count++
      if (this.uncoded401Count >= UNCODED_401_THRESHOLD && now - this.uncoded401Since >= UNCODED_401_MIN_SPAN_MS) {
        this.triggerAuthFatal('unauthorized')
        return true
      }
      return false
    }
    // 503 auth_unavailable / other errors: not an auth verdict → normal backoff.
    // They do not break an uncoded-401 streak either (only a success does).
    return false
  }

  /** A successful primary response ends any uncoded-401 streak. */
  private noteAuthOk(serverUrl: string): void {
    if (serverUrl === this.serverUrls[0]) this.uncoded401Count = 0
  }

  /**
   * Auth-fatal stop (owner policy: never keep running without a valid login).
   * Prints the re-login message, stops all timers WITHOUT further server traffic
   * (the credentials are unusable, so unregister would be rejected anyway — the
   * next start's zombie reconciliation cleans up), runs the exit hook (singleton
   * lock release) and exits with EXIT_AUTH. Idempotent.
   */
  private triggerAuthFatal(reason: AuthFatalReason, loginCommand?: string): void {
    if (this.authFatal) return
    this.authFatal = reason
    for (const line of authFatalMessage(reason, tokenSource(), 'stopped', loginCommand)) console.error(line)
    try { this.stop() } catch { /* best effort */ }
    try { this.hooks.beforeAuthExit?.() } catch { /* best effort */ }
    process.exit(EXIT_AUTH)
  }

  /**
   * HTTP POST to one server, returning the status + parsed body (success or
   * error). null when the request was not sent / failed at the network level or
   * the response was auth-fatal (the agent is stopping).
   */
  private async httpRequest(serverUrl: string, path: string, body: object): Promise<HttpResult | null> {
    if (this.authFatal) return null
    try {
      const res = await fetch(`${serverUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000), // 10s timeout
      })
      if (!res.ok) {
        const errBody = await res.json().catch(() => undefined)
        if (this.handleAuthResponse(serverUrl, res.status, errBody)) return null
        this.logHttpError(serverUrl, path, `HTTP ${res.status} ${res.statusText}`)
        return { ok: false, status: res.status, body: errBody, retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')) }
      }
      this.noteAuthOk(serverUrl)
      this.httpRetryDelays.set(serverUrl, 1000) // Reset on success
      return { ok: true, status: res.status, data: await res.json() }
    } catch (err) {
      if (err instanceof AuthFatalError) return null
      this.logHttpError(serverUrl, path, err instanceof Error ? err.message : err)
      return null
    }
  }

  private logHttpError(serverUrl: string, path: string, detail: unknown): void {
    const now = Date.now()
    if (now - this.lastHttpErrorLog > 30000) { // Log every 30s max
      console.error(`[Multi-Agent] HTTP POST ${serverUrl}${path} failed:`, detail)
      this.lastHttpErrorLog = now
    }
    const currentDelay = this.httpRetryDelays.get(serverUrl) ?? 1000
    this.httpRetryDelays.set(serverUrl, Math.min(currentDelay * 1.5, 60000))
  }

  /** HTTP POST to one server; the parsed JSON on success, else null. */
  private async httpFetch(serverUrl: string, path: string, body: object): Promise<any | null> {
    const r = await this.httpRequest(serverUrl, path, body)
    return r?.ok ? r.data : null
  }

  /**
   * Send HTTP POST to all servers in parallel and return the PRIMARY (first)
   * server's detailed result. Mirror server failures are silently ignored.
   */
  private async httpRequestAll(path: string, body: object): Promise<HttpResult | null> {
    const results = await Promise.allSettled(
      this.serverUrls.map(url => this.httpRequest(url, path, body))
    )
    const primary = results[0]
    return primary.status === 'fulfilled' ? primary.value : null
  }

  /** As httpRequestAll, but only the primary's parsed JSON on success (else null). */
  private async httpFetchAll(path: string, body: object): Promise<any | null> {
    const r = await this.httpRequestAll(path, body)
    return r?.ok ? r.data : null
  }

  /**
   * Register a session with the server via HTTP POST
   */
  private async httpRegisterSession(session: SessionAgent, opts?: { force?: boolean }): Promise<boolean> {
    const force = opts?.force ?? false

    // Idempotency guard: already registered → skip (kills post-success re-register
    // churn from the many hot paths that call `if (!registered) register`).
    if (session.registered && !force) return true
    // In-flight de-dup: a single slow/timing-out round-trip must not spawn a
    // thundering herd of duplicate registers from concurrent capture cycles.
    if (session.registering) return false
    // Backoff: after failures, suppress retries until the backoff window elapses
    // (explicit force — SIGUSR1/2 — bypasses backoff).
    if (!force && session.registerBackoffUntil && Date.now() < session.registerBackoffUntil) return false

    const body: RegisterRequest = {
      sessionId: session.displayName,
      cliType: session.cliType,
      machineId: this.machineId,
      // Echo of the Bearer's own uid (never an override) — see currentUserId().
      userId: this.currentUserId(),
      claudeSessionId: session.claudeSessionId,
      profile: session.profile,
      manager: session.manager,
      // Host-side session role resolved from the leaf profile's `sessionRole`
      // (browser can't read ~/.ist/profiles). Fail-soft: undefined when no role
      // resolves (the field is then omitted and the session has no role).
      sessionRole: resolveSessionRole(session.profile),
      // Version reporting (N / N-1 / dev): lets the server/dashboard flag hosts
      // needing an agent/snapshot update. Fail-soft; absent fields = unknown.
      ...getAgentVersionInfo(),
    }

    session.registering = true
    try {
      const r = await this.httpRequestAll('/api/agent/register', body)
      if (r?.ok && r.data?.ok) {
        session.registered = true
        session.registerFailCount = 0
        session.registerBackoffUntil = 0
        session.ownedByOtherUntil = 0
        console.log(`[Multi-Agent] Registered: ${session.displayName}`)
        return true
      }
      const now = Date.now()
      // 409 session_owned_by_other (retryable:false): this session NAME belongs to
      // another account. Not an auth failure — never stop the process; just skip
      // THIS session (no register, no capture) for a long window instead of
      // re-registering forever.
      if (r && !r.ok && r.status === 409 && errorCode(r.body) === 'session_owned_by_other') {
        session.registered = false
        session.ownedByOtherUntil = now + OWNED_BY_OTHER_BACKOFF_MS
        session.registerBackoffUntil = session.ownedByOtherUntil
        console.warn(`[Multi-Agent] ⚠️  ${session.displayName}: session name is registered by another account — skipping this session for ${Math.round(OWNED_BY_OTHER_BACKOFF_MS / 60000)} min (rename the tmux session to monitor it).`)
        return false
      }
      // Failure → exponential backoff (1s, 2s, 4s … capped at 30s); a server
      // Retry-After (e.g. 503 auth_unavailable: identity verify outage) extends it.
      session.registerFailCount = (session.registerFailCount ?? 0) + 1
      let backoff = Math.min(1000 * 2 ** session.registerFailCount, 30000)
      if (r && !r.ok && r.retryAfterMs !== null) backoff = Math.max(backoff, r.retryAfterMs)
      session.registerBackoffUntil = now + backoff
      return false
    } finally {
      session.registering = false
    }
  }

  /**
   * Send capture data to server via HTTP POST and get detection result
   */
  private async httpSendCapture(
    session: SessionAgent,
    data: { tailContent: string; ansiContent?: string; timestamp: string; capturedAt?: number; [key: string]: unknown },
    tokenUsage?: TokenUsageInfo,
  ): Promise<CaptureResponse | null> {
    // Empty capture guard: capturePane() trims trailing whitespace, so a still-blank pane
    // (session just started, CLI not drawn yet) or a pane of a session that already ended
    // (backend returns '' instead of throwing) yields tailContent === ''. The server rejects
    // that with HTTP 400 `data.tailContent required`. An empty screen carries no detection
    // signal, so skip the send; returning null leaves lastSendTime untouched → retried next tick.
    if (!data.tailContent) return null
    const now = Date.now()
    // Owned by another account (409 on register) → this session is skipped.
    if (session.ownedByOtherUntil && now < session.ownedByOtherUntil) return null
    // Backoff after the server answered 404 (not our session under enforce).
    if (session.captureBackoffUntil && now < session.captureBackoffUntil) return null
    const body: CaptureRequest = {
      sessionId: session.displayName,
      data: { tailContent: data.tailContent, ansiContent: data.ansiContent, timestamp: data.timestamp },
      userId: this.currentUserId(),
      machineId: this.machineId,
      tokenUsage,
    }
    const inBurst = this.isSessionInBurst(session.displayName)
    const messageSize = JSON.stringify(body).length
    const r = await this.httpRequestAll('/api/agent/capture', body)
    if (r?.ok) {
      session.capture404Count = 0
      session.captureBackoffUntil = 0
      this.metrics.recordSend(session.displayName, messageSize, inBurst)
      return r.data as CaptureResponse
    }
    // 404 = the server does not hold this session for OUR account (enforce owner
    // binding — e.g. another account owns the name). Without a guard every poll
    // tick would re-send (and re-register) at full rate: mark unregistered (the
    // next hot path re-registers → 409 parks the session; 200 recovers it) and
    // back off this session's captures exponentially (2s … 5 min).
    if (r && !r.ok && r.status === 404) {
      session.registered = false
      session.capture404Count = (session.capture404Count ?? 0) + 1
      session.captureBackoffUntil = Date.now() + Math.min(1000 * 2 ** session.capture404Count, CAPTURE_404_BACKOFF_MAX_MS)
    }
    return null
  }

  /**
   * Unregister a session from the server via HTTP POST.
   * Returns true if the unregister succeeded on the primary server. A 404 also
   * counts as done: the server holds no such session for this account (gone, or
   * owned by another account) — retrying cannot change that, so it must not sit
   * in the retry queue / persisted pending file forever.
   */
  private async httpUnregisterSession(displayName: string): Promise<boolean> {
    const r = await this.httpRequestAll('/api/agent/unregister', { sessionId: displayName })
    if (r && !r.ok && r.status === 404) return true
    return r?.ok === true && r.data?.ok === true
  }

  /**
   * Process detection result from server HTTP response.
   * Updates session status from the server's detection verdict.
   */
  private processServerResponse(session: SessionAgent, response: CaptureResponse | null): boolean {
    if (!response) return false

    const primary = response.status?.primary
    if (primary) {
      this.handleStatusUpdate(session.displayName, primary)
    }

    return true
  }

  /**
   * Get CLI type from tmux session environment variable
   * Falls back to 'claude' if not set
   */
  private async getCliTypeFromEnv(sessionName: string): Promise<string> {
    try {
      const { stdout } = await execAsync(`tmux show-environment -t "${sessionName}" IST_CLI_TYPE 2>/dev/null`)
      const match = stdout.trim().match(/^IST_CLI_TYPE=(.+)$/)
      if (match && match[1]) {
        const cliType = match[1].toLowerCase()
        if (isRealCliType(cliType)) {
          return cliType
        }
      }
    } catch {
      // Environment variable not set, use default
    }
    return 'claude'
  }

  /**
   * Single-flight entry point for session scanning (see `scanInFlight`).
   * A call made while a scan is running does NOT start a concurrent scan: it
   * requests one follow-up pass (coalesced — any number of overlapping calls
   * yield at most one extra pass) and returns the in-flight promise, which
   * settles after that follow-up pass completes.
   */
  private scanSessions(): Promise<void> {
    if (this.scanInFlight) {
      this.scanRerunRequested = true
      return this.scanInFlight
    }
    const run = async () => {
      try {
        do {
          this.scanRerunRequested = false
          await this.scanSessionsOnce()
        } while (this.scanRerunRequested && !this.stopped)
      } finally {
        this.scanRerunRequested = false
        this.scanInFlight = null
      }
    }
    this.scanInFlight = run()
    return this.scanInFlight
  }

  /**
   * Release a session object's timers and file watcher. Idempotent. Used on
   * session end / monitored=off / stop, and to reap an orphaned duplicate object.
   */
  private disposeSessionResources(session: SessionAgent): void {
    if (session.pollTimeout) { clearTimeout(session.pollTimeout); session.pollTimeout = undefined }
    if (session.fileWatchDebounce) { clearTimeout(session.fileWatchDebounce); session.fileWatchDebounce = undefined }
    if (session.fileWatcher) { session.fileWatcher.close(); session.fileWatcher = undefined }
  }

  /** True iff `session` is the live map entry for `fullName` (not an orphan). */
  private isLiveSession(fullName: string, session: SessionAgent): boolean {
    return this.sessions.get(fullName) === session
  }

  private async scanSessionsOnce(): Promise<void> {
    try {
      const { stdout } = await execAsync('tmux list-sessions -F "#{session_name}"')
      const allSessions = stdout.trim().split('\n').filter(Boolean)
      const istSessions = allSessions.filter(s => s.startsWith(SESSION_PREFIX))

      // Add new sessions
      for (const fullName of istSessions) {
        if (!this.sessions.has(fullName)) {
          const displayName = fullName.replace(SESSION_PREFIX, '')

          // Check detect flag — skip sessions with detect: false
          if (!getSessionDetect(displayName)) {
            continue
          }

          // Skip sessions whose effective monitored state is OFF (detection toggled
          // OFF server-side). Default=ON, so only explicit-OFF sessions are skipped.
          if (this.unmonitoredSessions.has(displayName)) {
            continue
          }

          // Get CLI type from tmux environment variable (set by isesh --cli option)
          const cliType = await this.getCliTypeFromEnv(fullName)
          const claudeSessionId = getClaudeSessionId(displayName)
          const profile = getSessionProfile(displayName)

          const manager = getSessionManager(displayName)
          const pid = await this.getPanePid(fullName)
          const session: SessionAgent = {
            sessionName: fullName, displayName, cliType,
            registered: false, claudeSessionId, profile, manager,
            currentPollInterval: this.pollIntervalFast,
            burstUntil: 0, lastSendTime: 0, lastContentChangeTime: 0
          }

          if (this.enableTokenTracking && claudeSessionId) {
            try {
              // Dynamic require to avoid TypeScript module resolution
              const mod = await import('@ist/claude-token-reader' as string)
              session.tokenTracker = new mod.TokenTracker(claudeSessionId)
            } catch { /* Optional */ }
          }

          // Idempotency: the awaits above yield, so re-check before committing. If the
          // name got created meanwhile (defense in depth — the single-flight guard
          // should already prevent it) or the agent stopped, drop this candidate;
          // it owns no timers/watchers yet, so nothing leaks.
          if (this.sessions.has(fullName) || this.stopped) {
            continue
          }

          console.log(`[Multi-Agent] New session: ${displayName} (${cliType})`)
          this.eventLog.emit(this.snapshotPending ? 'snapshot' : 'session_new', displayName, {
            to: session.status, cliType, profile, pid,
          })
          this.sessions.set(fullName, session)
          this.registerSession(fullName)

          // Send initial capture so server has status immediately
          this.pollSession(fullName, session).catch(() => {})

          // Try file watcher first; only fall back to polling if no log file
          const watcherStarted = this.startFileWatcher(fullName, session)
          if (!watcherStarted) {
            this.scheduleSessionPoll(fullName, session)
          }
        }
      }

      // Retry profile and re-check cliType for existing sessions
      for (const [fullName, session] of this.sessions) {
        // Owner turned detection OFF for this session → stop detecting: cleanup + unregister + remove.
        if (this.unmonitoredSessions.has(session.displayName)) {
          console.log(`[Multi-Agent] Session ${session.displayName} monitored=off — unregistering`)
          this.eventLog.emit('session_ended', session.displayName, { from: session.status, reason: 'unmonitored' })
          this.disposeSessionResources(session)
          this.unregisterSession(session.displayName)
          this.sessions.delete(fullName)
          continue
        }

        let needsReRegister = false

        if (!session.profile) {
          const profile = getSessionProfile(session.displayName)
          if (profile) {
            session.profile = profile
            needsReRegister = true
          }
        }

        // Manager relationship may resolve late too (state file written after first
        // scan). Re-register so the server learns the cascade parent.
        if (!session.manager) {
          const manager = getSessionManager(session.displayName)
          if (manager) {
            session.manager = manager
            needsReRegister = true
          }
        }

        // Re-read cliType in case the CLI was restarted with a different type
        const currentCliType = await this.getCliTypeFromEnv(session.sessionName)
        if (currentCliType !== session.cliType) {
          console.log(`[Multi-Agent] CLI type changed for ${session.displayName}: ${session.cliType} -> ${currentCliType}`)
          session.cliType = currentCliType
          needsReRegister = true
        }

        if (needsReRegister) {
          // Metadata (profile/cliType) changed — force past the already-registered
          // guard to push the update to the server.
          this.registerSession(session.sessionName, { force: true })
        }
      }

      // Remove dead sessions
      for (const [fullName, session] of this.sessions) {
        if (!istSessions.includes(fullName)) {
          console.log(`[Multi-Agent] Session ended: ${session.displayName}`)
          this.eventLog.emit('session_ended', session.displayName, { from: session.status, reason: 'tmux_gone' })
          // Cleanup poll timer and file watcher
          this.disposeSessionResources(session)
          this.unregisterSession(session.displayName)
          this.sessions.delete(fullName)
        }
      }
    } catch { /* ignore */ }
    // The first pass after start() defines the re-seed snapshot; later discoveries are session_new.
    this.snapshotPending = false
  }

  /** PID of the session's (first) pane process, or undefined. Best-effort. */
  private async getPanePid(sessionName: string): Promise<number | undefined> {
    try {
      const { stdout } = await execAsync(`tmux display-message -p -t "${sessionName}" "#{pane_pid}" 2>/dev/null`)
      const n = parseInt(String(stdout ?? '').trim(), 10)
      return Number.isFinite(n) && n > 0 ? n : undefined
    } catch {
      return undefined
    }
  }

  private registerSession(fullName: string, opts?: { force?: boolean }) {
    const session = this.sessions.get(fullName)
    if (!session) return
    this.httpRegisterSession(session, opts).catch(() => {})
  }

  private unregisterSession(displayName: string) {
    this.httpUnregisterSession(displayName).then(ok => {
      if (!ok) {
        // HTTP failed — add to retry queue
        this.addPendingUnregister(displayName)
      }
    }).catch(() => {
      this.addPendingUnregister(displayName)
    })
  }

  // ==========================================================================
  // Unregister Retry Queue (zombie session cleanup)
  // ==========================================================================

  private addPendingUnregister(displayName: string) {
    // Avoid duplicates
    if (this.pendingUnregisters.some(p => p.displayName === displayName)) return
    this.pendingUnregisters.push({ displayName, retryCount: 0, addedAt: Date.now() })
    console.log(`[Multi-Agent] Queued unregister retry for: ${displayName}`)
  }

  private startUnregisterRetryTimer() {
    if (this.unregisterRetryTimer) return
    this.unregisterRetryTimer = setInterval(() => {
      this.processUnregisterRetryQueue()
    }, UNREGISTER_RETRY_INTERVAL_MS)
  }

  private async processUnregisterRetryQueue() {
    if (this.pendingUnregisters.length === 0) return

    const remaining: PendingUnregister[] = []
    const toPersist: PendingUnregister[] = []

    for (const entry of this.pendingUnregisters) {
      const ok = await this.httpUnregisterSession(entry.displayName)
      if (ok) {
        console.log(`[Multi-Agent] Retry unregister succeeded: ${entry.displayName}`)
      } else {
        entry.retryCount++
        if (entry.retryCount >= UNREGISTER_MAX_MEMORY_RETRIES) {
          toPersist.push(entry)
        } else {
          remaining.push(entry)
        }
      }
    }

    this.pendingUnregisters = remaining

    // Persist entries that exceeded memory retries
    if (toPersist.length > 0) {
      this.persistPendingUnregisters(toPersist)
    }
  }

  private persistPendingUnregisters(entries: PendingUnregister[]) {
    try {
      fs.mkdirSync(PENDING_UNREGISTERS_DIR, { recursive: true })

      // Merge with existing file
      let existing: PendingUnregister[] = []
      try {
        const raw = fs.readFileSync(PENDING_UNREGISTERS_FILE, 'utf-8')
        existing = JSON.parse(raw)
        if (!Array.isArray(existing)) existing = []
      } catch { /* no existing file */ }

      const merged = [...existing]
      for (const entry of entries) {
        if (!merged.some(e => e.displayName === entry.displayName)) {
          merged.push(entry)
        }
      }

      fs.writeFileSync(PENDING_UNREGISTERS_FILE, JSON.stringify(merged, null, 2))
      console.log(`[Multi-Agent] Persisted ${entries.length} pending unregister(s) to ${PENDING_UNREGISTERS_FILE}`)
    } catch (err) {
      console.error('[Multi-Agent] Failed to persist pending unregisters:', err instanceof Error ? err.message : err)
    }
  }

  private async processPendingUnregistersFile() {
    try {
      const raw = fs.readFileSync(PENDING_UNREGISTERS_FILE, 'utf-8')
      const entries: PendingUnregister[] = JSON.parse(raw)
      if (!Array.isArray(entries) || entries.length === 0) return

      console.log(`[Multi-Agent] Processing ${entries.length} persisted pending unregister(s)`)

      for (const entry of entries) {
        const ok = await this.httpUnregisterSession(entry.displayName)
        if (ok) {
          console.log(`[Multi-Agent] Persisted unregister succeeded: ${entry.displayName}`)
        } else {
          // Re-add to memory queue for continued retry
          this.addPendingUnregister(entry.displayName)
        }
      }

      // Remove the file after processing
      fs.unlinkSync(PENDING_UNREGISTERS_FILE)
    } catch {
      // File doesn't exist or parse error — nothing to do
    }
  }

  // ==========================================================================
  // Zombie Session Reconciliation
  // ==========================================================================

  /**
   * On startup, query each server for registered sessions belonging to this user,
   * compare with actual tmux sessions, and unregister any zombies.
   */
  async reconcileZombieSessions() {
    const userId = this.currentUserId()
    if (!userId || this.authFatal) return

    // Get actual tmux sessions
    let tmuxSessions: string[] = []
    try {
      const { stdout } = await execAsync(`tmux list-sessions -F "#{session_name}" 2>/dev/null || true`)
      tmuxSessions = stdout.trim().split('\n')
        .filter(s => s.startsWith(SESSION_PREFIX))
        .map(s => s.replace(SESSION_PREFIX, ''))
    } catch {
      // tmux not available or no sessions — treat as empty
    }

    const ownerId = `u:${userId}`

    for (const serverUrl of this.serverUrls) {
      if (this.authFatal) return
      try {
        const res = await fetch(`${serverUrl}/api/monitor/sessions`, {
          method: 'GET',
          headers: { ...this.authHeaders() },
          signal: AbortSignal.timeout(10000),
        })
        if (!res.ok) {
          if (this.handleAuthResponse(serverUrl, res.status, await res.json().catch(() => undefined))) return
          continue
        }
        this.noteAuthOk(serverUrl)

        const data = await res.json() as { sessions?: Array<{ name: string; ownerId?: string }> }
        if (!data.sessions || !Array.isArray(data.sessions)) continue

        // Filter to only my sessions
        const mySessions = data.sessions.filter(s => s.ownerId === ownerId)
        const zombies = mySessions.filter(s => !tmuxSessions.includes(s.name))

        if (zombies.length > 0) {
          console.log(`[Multi-Agent] Reconciliation: found ${zombies.length} zombie session(s) on ${serverUrl}: ${zombies.map(z => z.name).join(', ')}`)
          for (const zombie of zombies) {
            try {
              const unregRes = await fetch(`${serverUrl}/api/agent/unregister`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
                body: JSON.stringify({ sessionId: zombie.name }),
                signal: AbortSignal.timeout(10000),
              })
              if (unregRes.ok) {
                console.log(`[Multi-Agent] Reconciliation: unregistered zombie ${zombie.name} from ${serverUrl}`)
              } else {
                this.addPendingUnregister(zombie.name)
              }
            } catch {
              this.addPendingUnregister(zombie.name)
            }
          }
        } else {
          console.log(`[Multi-Agent] Reconciliation: no zombie sessions on ${serverUrl}`)
        }
      } catch (err) {
        if (err instanceof AuthFatalError) return
        console.error(`[Multi-Agent] Reconciliation failed for ${serverUrl}:`, err instanceof Error ? err.message : err)
      }
    }
  }

  private handleStatusUpdate(sessionId: string, primary?: SessionStatus) {
    const session = Array.from(this.sessions.values()).find(s => s.displayName === sessionId)
    if (!session || !primary) return

    const prevStatus = session.status
    if (prevStatus !== primary) {
      console.log(`[Multi-Agent] ${sessionId}: status ${prevStatus} -> ${primary}`)
      this.eventLog.emit('status', sessionId, { from: prevStatus, to: primary })
      session.status = primary
      session.statusSince = Date.now()
    }

    // Server가 상태 알려주면 처리
    if (primary === 'active') {
      // active면 hibernation에서 깨어남
      this.wakeFromHibernation(session)
    }
    // idle/waiting은 자연스럽게 hibernation으로 전환됨 (updatePollingState에서 처리)
  }

  /**
   * Check if session should hibernate (stop polling, rely on file watcher)
   * Only hibernates when idle/waiting for HIBERNATION_AFTER_MS
   * Never hibernates when active (need fast polling to catch state changes)
   */
  private shouldHibernate(session: SessionAgent): boolean {
    // Only hibernate if idle or waiting (not active)
    if (session.status !== 'idle' && session.status !== 'waiting') {
      return false
    }
    const unchangedDuration = Date.now() - (session.statusSince ?? 0)
    return unchangedDuration >= HIBERNATION_AFTER_MS
  }

  /**
   * Update polling state - either FAST polling or HIBERNATION
   * File-watched sessions skip hibernation logic but still need heartbeat.
   */
  private updatePollingState(session: SessionAgent): void {
    if (session.fileWatcher) {
      // File watcher sessions still need periodic heartbeat for stale detection
      this.ensureHibernationHeartbeat()
      return
    }
    if (this.shouldHibernate(session)) {
      // Enter hibernation: stop fast polling, heartbeat will check periodically
      if (session.currentPollInterval !== 0) {
        session.currentPollInterval = 0  // 0 = hibernating
        const idleSec = session.statusSince ? Math.round((Date.now() - session.statusSince) / 1000) : 0
        console.log(`[Multi-Agent] ${session.displayName}: entering hibernation (${session.status} for ${idleSec}s) — heartbeat every ${HIBERNATION_HEARTBEAT_MS / 1000}s`)

        // Clear fast poll timer — hibernation heartbeat takes over
        if (session.pollTimeout) {
          clearTimeout(session.pollTimeout)
          session.pollTimeout = undefined
        }

        // Ensure hibernation heartbeat is running
        this.ensureHibernationHeartbeat()
      }
    }
    // If not hibernating, keep current FAST interval
  }

  /**
   * Wake from hibernation - reset to fast polling
   */
  private wakeFromHibernation(session: SessionAgent): void {
    const wasHibernating = session.currentPollInterval === 0

    // Reset statusSince to prevent immediate re-hibernation
    session.statusSince = Date.now()
    session.currentPollInterval = this.pollIntervalFast

    if (wasHibernating) {
      console.log(`[Multi-Agent] ${session.displayName}: waking from hibernation → ${this.pollIntervalFast}ms polling`)
      // Reschedule fast polling
      this.scheduleSessionPoll(session.sessionName, session)
    }
  }

  /**
   * Normalize volatile/animated terminal UI *before* the change-detection
   * equality check. Claude Code renders an animated spinner glyph plus a live
   * "(12s · ↑ 1.2k tokens · esc to interrupt)" status line whose seconds and
   * token counters tick every frame; tmux capture also leaves OSC title
   * sequences (elapsed time in the terminal title) that CSI-only ANSI-strip
   * misses. Un-masked, these make lastContent !== content on nearly every
   * capture, repeatedly waking hibernated sessions (flapping/thrash). This ONLY
   * feeds change detection — the content sent to the server is un-normalized.
   */
  private normalizeForCompare(content: string): string {
    return content
      .replace(OSC_SEQUENCE_RE, '')
      .replace(INTERRUPT_STATUS_RE, '(⟳)')
      .replace(SPINNER_GLYPHS_RE, '')
  }

  /**
   * Start the hibernation heartbeat timer if not already running.
   * Periodically checks all hibernated sessions via tmux capture comparison.
   * This is the safety net — no dependency on file watchers.
   */
  private ensureHibernationHeartbeat(): void {
    if (this.hibernationTimer) return

    this.hibernationTimer = setInterval(async () => {
      if (!this.running) return

      const hibernating = Array.from(this.sessions.entries())
        .filter(([, s]) => s.currentPollInterval === 0)

      // File-watched sessions that haven't sent recently also need heartbeat
      const staleFileWatched = Array.from(this.sessions.entries())
        .filter(([, s]) => s.fileWatcher && (Date.now() - s.lastSendTime) >= HIBERNATION_HEARTBEAT_MS)

      if (hibernating.length === 0 && staleFileWatched.length === 0) {
        // No sessions need heartbeat — stop to save resources
        if (this.hibernationTimer) {
          clearInterval(this.hibernationTimer)
          this.hibernationTimer = null
        }
        return
      }

      // Heartbeat for hibernating (polling) sessions
      for (const [fullName, session] of hibernating) {
        try {
          const { stripped } = await captureWithAnsi(fullName, { tailLines: 100 })
          const content = stripped.content
          const normContent = this.normalizeForCompare(content)

          const hbContentChanged = session.lastContent !== undefined && session.lastContent !== normContent
          this.metrics.recordCapture(session.displayName, hbContentChanged, 'heartbeat')

          if (hbContentChanged) {
            // Content changed! Wake up and send capture immediately
            console.log(`[Heartbeat] ${session.displayName}: content changed, waking from hibernation`)
            this.wakeFromHibernation(session)

            // Ensure registered before sending
            if (!session.registered) {
              await this.httpRegisterSession(session)
            }

            // Send the capture we just took (don't waste it)
            const { ansi } = await captureWithAnsi(fullName, { tailLines: 100 })
            const captureData = { tailContent: content, ansiContent: ansi.content, timestamp: new Date().toISOString() }
            const result = await this.httpSendCapture(session, captureData)
            this.processServerResponse(session, result)
          }

          // Always update lastContent for next comparison (normalized form)
          session.lastContent = normContent
        } catch {
          // Session may have ended — scanSessions will clean up
        }
      }

      // Heartbeat for file-watched sessions (screen unchanged → still send periodic capture)
      for (const [fullName, session] of staleFileWatched) {
        try {
          // Ensure registered
          if (!session.registered) {
            await this.httpRegisterSession(session)
          }

          const { stripped, ansi } = await captureWithAnsi(fullName, { tailLines: 100 })
          const capturedAt = Date.now()
          const normContent = this.normalizeForCompare(stripped.content)
          this.metrics.recordCapture(session.displayName, normContent !== session.lastContent, 'heartbeat')
          session.lastContent = normContent

          const captureData = { tailContent: stripped.content, ansiContent: ansi.content, timestamp: new Date().toISOString() }
          const result = await this.httpSendCapture(session, captureData)
          if (this.processServerResponse(session, result)) {
            session.lastSendTime = capturedAt
            this.captureCount++
          }
        } catch {
          // Session may have ended — scanSessions will clean up
        }
      }
    }, HIBERNATION_HEARTBEAT_MS)
  }

  /**
   * Independent timer that force-resends captures for active sessions.
   * This is critical for file-watcher mode where onFileChange/pollSession
   * are not called when content doesn't change — without this timer,
   * ACTIVE_RESEND_INTERVAL_MS is effectively dead code for file-watched sessions.
   */
  private startActiveResendTimer(): void {
    if (this.activeResendTimer) return

    this.activeResendTimer = setInterval(async () => {
      if (!this.running) return

      for (const [fullName, session] of this.sessions) {
        if (session.status !== 'active') continue
        if (Date.now() - session.lastSendTime < ACTIVE_RESEND_INTERVAL_MS) continue

        try {
          if (!session.registered) {
            await this.httpRegisterSession(session)
          }

          const { stripped, ansi } = await captureWithAnsi(fullName, { tailLines: 100 })
          const now = Date.now()

          // Update content tracking so pollSession/onFileChange stay in sync
          const normContent = this.normalizeForCompare(stripped.content)
          const contentChanged = normContent !== session.lastContent
          if (contentChanged) {
            session.lastContentChangeTime = now
            session.lastContent = normContent
          }

          const captureData = {
            tailContent: stripped.content,
            ansiContent: ansi.content,
            timestamp: new Date().toISOString(),
          }
          const result = await this.httpSendCapture(session, captureData)
          if (this.processServerResponse(session, result)) {
            session.lastSendTime = now
            this.captureCount++
          }
        } catch {
          // Session may have ended — scanSessions will clean up
        }
      }
    }, ACTIVE_RESEND_INTERVAL_MS)
  }

  // Shared state for logging
  private captureCount = 0
  private lastLogTime = Date.now()

  // ==========================================================================
  // File Watcher Mode
  // ==========================================================================

  /**
   * Find the latest .txt log file for a session in ~/.ist/logs/{displayName}/
   */
  private findLatestLogFile(displayName: string): string | null {
    const logDir = path.join(LOG_BASE_DIR, displayName)
    try {
      if (!fs.existsSync(logDir)) return null
      const files = fs.readdirSync(logDir)
        .filter(f => f.endsWith('.txt'))
        .map(f => ({ name: f, mtime: fs.statSync(path.join(logDir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
      return files.length > 0 ? path.join(logDir, files[0].name) : null
    } catch {
      return null
    }
  }

  /**
   * Start file watcher for a session. Returns true if watcher started successfully.
   * Falls back to polling if no log file found.
   */
  private startFileWatcher(fullName: string, session: SessionAgent): boolean {
    const logFile = this.findLatestLogFile(session.displayName)
    if (!logFile) {
      console.log(`[FileWatch] ${session.displayName}: no log file, using polling fallback`)
      return false
    }

    try {
      session.logFilePath = logFile
      session.fileWatcher = fs.watch(logFile, (eventType) => {
        if (eventType !== 'change') return

        // Debounce: 50ms
        if (session.fileWatchDebounce) clearTimeout(session.fileWatchDebounce)
        const fileChangeAt = Date.now()
        session.fileWatchDebounce = setTimeout(() => {
          this.onFileChange(fullName, session, fileChangeAt)
        }, 50)
      })

      // Handle watcher errors (file deleted / rotated)
      session.fileWatcher.on('error', () => {
        console.log(`[FileWatch] ${session.displayName}: watcher error, restarting`)
        this.restartFileWatcher(fullName, session)
      })

      console.log(`[FileWatch] ${session.displayName}: watching ${path.basename(logFile)}`)

      // Ensure heartbeat runs for file-watched sessions (periodic capture even when screen unchanged)
      this.ensureHibernationHeartbeat()

      // Still do an initial capture so we have baseline content
      this.onFileChange(fullName, session)

      return true
    } catch (err) {
      console.log(`[FileWatch] ${session.displayName}: watch failed (${err instanceof Error ? err.message : err}), using polling`)
      return false
    }
  }

  /**
   * Restart file watcher (e.g., after log rotation). Falls back to polling if no new file.
   */
  private restartFileWatcher(fullName: string, session: SessionAgent): void {
    if (session.fileWatcher) { session.fileWatcher.close(); session.fileWatcher = undefined }
    if (session.fileWatchDebounce) { clearTimeout(session.fileWatchDebounce); session.fileWatchDebounce = undefined }
    // Never re-arm an orphan (watcher 'error' can fire after the object was replaced/removed).
    if (!this.isLiveSession(fullName, session)) {
      this.disposeSessionResources(session)
      return
    }

    const started = this.startFileWatcher(fullName, session)
    if (!started) {
      console.log(`[FileWatch] ${session.displayName}: fallback to polling after rotation`)
      session.logFilePath = undefined
      this.scheduleSessionPoll(fullName, session)
    }
  }

  /**
   * Handle file change event: capture tmux → compare → send if changed.
   * Uses the same burst/slow logic as pollSession.
   */
  private async onFileChange(fullName: string, session: SessionAgent, fileChangeAt?: number): Promise<void> {
    if (!this.running) return
    // Orphaned object (no longer the live map entry): close its watcher and stop.
    if (!this.isLiveSession(fullName, session)) {
      this.disposeSessionResources(session)
      return
    }
    const enterAt = Date.now()

    // Re-arm the shared hibernation heartbeat if it self-terminated. File-watched
    // sessions are otherwise never re-armed — onFileChange only fires on real
    // changes and pollSession never runs for them — so a self-terminated timer
    // would orphan periodic re-eval/keepalive (see repro2). ensureHibernation-
    // Heartbeat() is idempotent (no-ops when the timer is already running).
    this.ensureHibernationHeartbeat()

    // Ensure registered before sending
    if (!session.registered) {
      await this.httpRegisterSession(session)
    }

    try {
      const { stripped, ansi } = await captureWithAnsi(fullName, { tailLines: 100 })
      const capturedAt = Date.now()

      const normContent = this.normalizeForCompare(stripped.content)
      const contentChanged = normContent !== session.lastContent
      this.metrics.recordCapture(session.displayName, contentChanged, 'filewatch')

      if (contentChanged) {
        session.lastContentChangeTime = capturedAt
        session.lastContent = normContent
        this.metrics.recordBurstEntry()
      } else if (capturedAt - session.lastContentChangeTime < TRAILING_WINDOW_MS) {
        // Trailing window — content stopped changing but send for 3s to confirm
      } else if (session.status === 'active' && capturedAt - session.lastSendTime >= ACTIVE_RESEND_INTERVAL_MS) {
        // Active but content unchanged — force resend for server re-evaluation
      } else {
        // No change outside trailing window — skip
        return
      }

      // Dynamic minimum send interval — trailing guarantees eventual delivery
      const minInterval = this.updateMinInterval()
      if (capturedAt - session.lastSendTime < minInterval) return

      let tokenUsage: TokenUsageInfo | undefined
      if (session.tokenTracker) {
        try {
          const usage = await session.tokenTracker.getTotal()
          if (usage) {
            tokenUsage = {
              inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
              cacheCreationTokens: usage.cacheCreationTokens,
              cacheReadTokens: usage.cacheReadTokens, totalTokens: usage.totalTokens,
              estimatedCostUSD: usage.estimatedCostUSD, messageCount: usage.messageCount
            }
          }
        } catch { /* ignore */ }
      }

      const sentAt = Date.now()
      const captureData = {
        tailContent: stripped.content, ansiContent: ansi.content, timestamp: new Date().toISOString(),
        capturedAt, fileChangeAt, enterAt, sentAt,
      }
      const result = await this.httpSendCapture(session, captureData, tokenUsage)
      if (this.processServerResponse(session, result)) {
        session.lastSendTime = sentAt
        this.captureCount++
      }
    } catch (err) {
      if (Date.now() - this.lastLogTime > 10000) {
        console.error(`[FileWatch] Capture failed for ${session.displayName}:`, err instanceof Error ? err.message : err)
        this.lastLogTime = Date.now()
      }
    }
  }

  /**
   * Periodically check for log file rotation (new .txt file in log dir).
   * Called from hibernation heartbeat for file-watched sessions.
   */
  private checkLogRotation(fullName: string, session: SessionAgent): void {
    if (!session.logFilePath) return
    const latest = this.findLatestLogFile(session.displayName)
    if (latest && latest !== session.logFilePath) {
      console.log(`[FileWatch] ${session.displayName}: log rotated → ${path.basename(latest)}`)
      this.restartFileWatcher(fullName, session)
    }
  }

  /**
   * Start polling for all existing sessions (per-session independent timers)
   */
  private startPolling() {
    // 세션별로 독립적인 poll 스케줄링
    for (const [fullName, session] of this.sessions) {
      this.scheduleSessionPoll(fullName, session)
    }
  }

  /**
   * Schedule the next poll for a specific session
   */
  private scheduleSessionPoll(fullName: string, session: SessionAgent) {
    // Clear existing timer if any
    if (session.pollTimeout) {
      clearTimeout(session.pollTimeout)
      session.pollTimeout = undefined
    }

    // Don't schedule if hibernating (interval = 0)
    if (session.currentPollInterval === 0) {
      return
    }

    session.pollTimeout = setTimeout(async () => {
      session.pollTimeout = undefined
      // Identity (not name) check: a same-named replacement object (session ended and
      // re-created, or a legacy duplicate) must not keep this orphan's loop alive.
      if (!this.isLiveSession(fullName, session)) {
        this.disposeSessionResources(session)
        return
      }
      await this.pollSession(fullName, session)
      // 다음 poll 스케줄 (이 세션 객체가 아직 live면)
      if (this.isLiveSession(fullName, session)) {
        this.scheduleSessionPoll(fullName, session)
      }
    }, session.currentPollInterval)
  }

  /**
   * Poll a single session
   */
  private async pollSession(fullName: string, session: SessionAgent): Promise<void> {
    // Ensure registered before sending
    if (!session.registered) {
      await this.httpRegisterSession(session)
    }

    // Check if should hibernate
    this.updatePollingState(session)

    session.lastPollTime = Date.now()

    try {
      const { stripped, ansi } = await captureWithAnsi(fullName, { tailLines: 100 })

      const now = Date.now()
      const normContent = this.normalizeForCompare(stripped.content)
      const contentChanged = normContent !== session.lastContent
      this.metrics.recordCapture(session.displayName, contentChanged, 'poll')

      if (contentChanged) {
        // Content changed → record time for trailing window
        session.lastContentChangeTime = now
        session.lastContent = normContent
        this.metrics.recordBurstEntry()
      } else if (now - session.lastContentChangeTime < TRAILING_WINDOW_MS) {
        // Trailing window — content stopped changing but send for 3s to confirm
      } else if (session.status === 'active' && now - session.lastSendTime >= ACTIVE_RESEND_INTERVAL_MS) {
        // Active but content unchanged — force resend for server re-evaluation
      } else {
        // No change outside trailing window — skip
        return
      }

      // Dynamic minimum send interval — trailing guarantees eventual delivery
      const minInterval = this.updateMinInterval()
      if (now - session.lastSendTime < minInterval) return

      let tokenUsage: TokenUsageInfo | undefined
      if (session.tokenTracker) {
        const usage = await session.tokenTracker.getTotal()
        if (usage) {
          tokenUsage = {
            inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
            cacheCreationTokens: usage.cacheCreationTokens,
            cacheReadTokens: usage.cacheReadTokens, totalTokens: usage.totalTokens,
            estimatedCostUSD: usage.estimatedCostUSD, messageCount: usage.messageCount
          }
        }
      }

      const captureData = {
        tailContent: stripped.content, ansiContent: ansi.content,
        timestamp: new Date().toISOString(), capturedAt: Date.now(),
      }
      const result = await this.httpSendCapture(session, captureData, tokenUsage)
      if (this.processServerResponse(session, result)) {
        session.lastSendTime = Date.now()
        this.captureCount++
      }
    } catch (captureErr) {
      // Only log occasionally to avoid spam
      if (Date.now() - this.lastLogTime > 10000) {
        console.error(`[Multi-Agent] Capture failed for ${session.displayName}:`, captureErr instanceof Error ? captureErr.message : captureErr)
        this.lastLogTime = Date.now()
      }
    }
  }

  /** Compute and cache the current dynamic min send interval */
  private updateMinInterval(): number {
    // HTTP mode: no WS bufferedAmount, use 0
    const msgPerSec = this.metrics.snapshot().messagesPerSec
    this.currentMinInterval = computeMinInterval(0, msgPerSec)
    return this.currentMinInterval
  }

  /** Check if a session is currently in burst mode */
  private isSessionInBurst(sessionName: string): boolean {
    const now = Date.now()
    for (const session of this.sessions.values()) {
      if (session.displayName === sessionName && now < session.burstUntil) {
        return true
      }
    }
    return false
  }

  // ==========================================================================
  // WS Metrics Logger
  // ==========================================================================

  /**
   * Start periodic metrics logging and file export.
   * Logs a 1-line summary every METRICS_LOG_INTERVAL (30s).
   * Writes snapshot to ~/.ist/metrics/ws-load.json for detector-debug ws-load.
   */
  private startMetricsLogger(): void {
    if (this.metricsTimer) return

    this.metricsTimer = setInterval(() => {
      // Agent is a pure HTTP capture client — no persistent dashboard connections.
      this.metrics.setConnectionCounts(0, 0)

      const danger = this.metrics.getDangerLevel()
      const summary = this.metrics.formatSummary()

      // Always log 1-line summary (include current dynamic interval)
      this.updateMinInterval()
      console.log(`[WS Metrics] ${summary} minInt=${this.currentMinInterval}ms`)

      // Warn/critical: log top sessions
      if (danger !== 'safe') {
        const snap = this.metrics.snapshot()
        const topSessions = Object.entries(snap.perSession)
          .sort((a, b) => b[1].messagesPerSec - a[1].messagesPerSec)
          .slice(0, 5)
          .map(([id, s]) => `${id}=${s.messagesPerSec.toFixed(1)}/s`)
          .join(', ')

        if (danger === 'critical') {
          console.error(`[WS Metrics] CRITICAL: ${topSessions}`)
        } else {
          console.warn(`[WS Metrics] WARN: ${topSessions}`)
        }
      }

      // Write metrics file and history line for detector-debug ws-load
      this.writeMetricsFile()
      this.writeHistoryLine()

      // Rotate counters for next window (also pushes to history ring buffer)
      this.metrics.rotate()
    }, METRICS_LOG_INTERVAL)
  }

  /**
   * Write metrics snapshot to ~/.ist/metrics/ws-load.json.
   * Non-critical: errors are silently ignored.
   */
  private writeMetricsFile(): void {
    try {
      if (!fs.existsSync(METRICS_DIR)) {
        fs.mkdirSync(METRICS_DIR, { recursive: true })
      }

      const snap = this.metrics.snapshot()
      const metricsFile = {
        updatedAt: new Date().toISOString(),
        pid: process.pid,
        uptime: Math.round((Date.now() - this.startTime) / 1000),
        snapshot: snap,
        dangerLevel: this.metrics.getDangerLevel(),
        currentMinInterval: this.currentMinInterval,
        cumulative: {
          totalCaptures: this.captureCount,
        },
      }

      const filePath = path.join(METRICS_DIR, 'ws-load.json')
      fs.writeFileSync(filePath, JSON.stringify(metricsFile, null, 2))
    } catch {
      // Non-critical — don't let metrics writing break the agent
    }
  }

  /**
   * Append one JSON line to ~/.ist/metrics/ws-history.jsonl.
   * Trims the file if it exceeds HISTORY_FILE_MAX_BYTES.
   */
  private writeHistoryLine(): void {
    try {
      if (!fs.existsSync(METRICS_DIR)) {
        fs.mkdirSync(METRICS_DIR, { recursive: true })
      }

      const filePath = path.join(METRICS_DIR, 'ws-history.jsonl')
      const snap = this.metrics.snapshot()
      const line = JSON.stringify({
        t: Date.now(),
        msg: snap.messagesPerSec,
        bytes: snap.bytesPerSec,
        buf: snap.bufferedAmountMax,
        sessions: snap.activeSessions,
        bp: snap.skippedByBackpressure,
        chg: snap.contentChangedRatio,
        src: snap.sourceBreakdown,
        intAvg: snap.sendIntervalAvg,
        intMin: snap.sendIntervalMin,
        intP10: snap.sendIntervalP10,
      }) + '\n'

      fs.appendFileSync(filePath, line)

      // Trim if too large
      try {
        const stat = fs.statSync(filePath)
        if (stat.size > HISTORY_FILE_MAX_BYTES) {
          const content = fs.readFileSync(filePath, 'utf-8')
          const lines = content.trim().split('\n')
          // Keep last half
          const keep = lines.slice(Math.floor(lines.length / 2))
          fs.writeFileSync(filePath, keep.join('\n') + '\n')
        }
      } catch { /* ignore trim errors */ }
    } catch {
      // Non-critical
    }
  }

  private logRotationCheckCount = 0

  private startSessionScan() {
    if (this.scanTimer) return
    this.scanTimer = setInterval(() => {
      // Scan for new/removed tmux sessions every tick
      this.scanSessions()

      // Check log rotation every 30 scans (~30s)
      this.logRotationCheckCount++
      if (this.logRotationCheckCount >= 30) {
        this.logRotationCheckCount = 0
        for (const [fullName, session] of this.sessions) {
          if (session.fileWatcher) {
            this.checkLogRotation(fullName, session)
          }
        }
      }
    }, SCAN_INTERVAL)
  }

  /**
   * Start 15-minute aligned token push scheduler
   * Triggers at XX:00, XX:15, XX:30, XX:45
   */
  private startTokenPushScheduler() {
    // pushSession() resolves the Claude reader from token-stats-core's registry, which
    // is empty until registerDefaultTokenReaders() runs (token-stats-core 2512bd9 removed
    // the side-effect reader imports). Without this every push fails with
    // "No Claude token reader registered". Idempotent (guarded inside token-stats-core).
    registerDefaultTokenReaders()
    // Token push requires an identity (pushSession posts per-userId to the stats
    // backend). Without login there is nothing to push (pushAllSessionTokens also
    // skips per-session when !userId), so skip scheduling entirely — avoids a
    // "No userId configured" warning every 15-min bucket. Logged-in path unchanged.
    // (Ported from self-host 0.6.0 d9bea42; gate keys on userId, not requireLogin,
    // because stats need a real identity regardless of run mode.)
    if (!this.statsUserId()) {
      console.log('[Token Push] No login — token stats disabled (login to enable).')
      return
    }
    const scheduleNext = () => {
      const now = new Date()
      const minutes = now.getMinutes()
      const seconds = now.getSeconds()
      const ms = now.getMilliseconds()

      // Calculate minutes until next 15-min mark
      const currentQuarter = Math.floor(minutes / 15)
      const nextQuarter = (currentQuarter + 1) * 15
      const minutesToNext = nextQuarter - minutes

      // Calculate total ms until next 15-min mark
      const msUntilNext = (minutesToNext * 60 - seconds) * 1000 - ms

      console.log(`[Token Push] Scheduled for ${minutesToNext}m ${60 - seconds}s (next: XX:${nextQuarter === 60 ? '00' : nextQuarter.toString().padStart(2, '0')})`)

      this.tokenPushTimer = setTimeout(async () => {
        await this.pushAllSessionTokens()
        scheduleNext()
      }, msUntilNext)
    }

    scheduleNext()
  }

  /**
   * Query the primary server for currently registered sessions.
   */
  private async httpGetRegisteredSessions(): Promise<Array<{name: string}> | null> {
    if (this.authFatal) return null
    try {
      const url = this.serverUrls[0]  // primary server only
      const res = await fetch(url + '/api/monitor/sessions', {
        headers: { ...this.authHeaders() },
        signal: AbortSignal.timeout(10000),
      })
      if (!res.ok) {
        this.handleAuthResponse(url, res.status, await res.json().catch(() => undefined))
        return null
      }
      this.noteAuthOk(url)
      const data = await res.json() as { sessions?: Array<{name: string}> }
      return data.sessions ?? null
    } catch {
      return null
    }
  }

  /**
   * Sync: selectively re-register only sessions missing on the server.
   * Falls back to full forceRescan() if server query fails.
   */
  async sync(): Promise<void> {
    console.log('[Multi-Agent] Sync: checking for unregistered sessions...')

    // 1. Scan tmux sessions first (discover new, cleanup dead)
    await this.scanSessions()

    // 2. Query server for registered sessions
    const serverSessions = await this.httpGetRegisteredSessions()
    if (this.authFatal) return
    if (!serverSessions) {
      console.error('[Multi-Agent] Sync: failed to query server, falling back to full rescan')
      return this.forceRescan()
    }

    // 3. Find sessions that exist locally but not on server
    const serverSessionNames = new Set(serverSessions.map((s: {name: string}) => s.name))
    const unregistered: SessionAgent[] = []

    for (const [, session] of this.sessions) {
      if (!serverSessionNames.has(session.displayName)) {
        unregistered.push(session)
      }
    }

    if (unregistered.length === 0) {
      console.log('[Multi-Agent] Sync: all ' + this.sessions.size + ' sessions registered on server')
      return
    }

    // 4. Re-register only missing sessions
    console.log('[Multi-Agent] Sync: ' + unregistered.length + ' unregistered session(s) found')
    for (const session of unregistered) {
      console.log('[Multi-Agent] Sync: re-registering ' + session.displayName)
      session.registered = false
      await this.httpRegisterSession(session, { force: true })

      // Send initial capture so server has status immediately
      this.pollSession(session.sessionName, session).catch(() => {})
    }

    const registeredCount = Array.from(this.sessions.values()).filter(s => s.registered).length
    console.log('[Multi-Agent] Sync complete. Re-registered: ' + unregistered.length + ', total: ' + registeredCount + '/' + this.sessions.size)
  }

  /**
   * Force rescan sessions (triggered by SIGUSR1)
   */
  async forceRescan(): Promise<void> {
    console.log('[Multi-Agent] Force rescan triggered')

    // Reset registered flag for all sessions so they re-register with the server
    // This handles the case where the server restarted and lost session state
    for (const [, session] of this.sessions) {
      session.registered = false
    }

    await this.scanSessions()

    // Re-register all sessions that scanSessions didn't handle (existing sessions)
    for (const [fullName, session] of this.sessions) {
      if (!session.registered) {
        console.log(`[Multi-Agent] Re-registering: ${session.displayName}`)
        await this.httpRegisterSession(session, { force: true })
      }
    }

    const registeredCount = Array.from(this.sessions.values()).filter(s => s.registered).length
    console.log(`[Multi-Agent] Rescan complete. Sessions: ${this.sessions.size}, registered: ${registeredCount}/${this.sessions.size}`)
  }

  /**
   * Identity for the (separate) token-stats backend: the token's uid, falling
   * back to the stored login uid only when the token payload is undecodable.
   * Never an override.
   */
  private statsUserId(): string | undefined {
    return this.currentUserId() ?? this.loginUserId
  }

  /**
   * Push token stats for all active sessions
   */
  private async pushAllSessionTokens() {
    const bucketTime = new Date()
    const minutes = Math.floor(bucketTime.getMinutes() / 15) * 15
    bucketTime.setMinutes(minutes, 0, 0)

    console.log(`[Token Push] Pushing tokens for ${this.sessions.size} sessions at bucket ${bucketTime.toISOString()}`)

    const userId = this.statsUserId()
    for (const [, session] of this.sessions) {
      if (!session.claudeSessionId) continue
      if (!userId) {
        console.warn(`[Token Push] No userId configured, skipping ${session.displayName}`)
        continue
      }

      try {
        const result = await pushSession(session.claudeSessionId, { userId })
        if (result.success) {
          if (result.skipped) {
            console.log(`[Token Push] ${session.displayName}: skipped (no new tokens or already pushed)`)
          } else if (result.delta) {
            console.log(`[Token Push] ${session.displayName}: pushed ${result.delta.total} tokens ($${result.delta.cost.toFixed(4)})`)
          }
        } else {
          console.error(`[Token Push] ${session.displayName}: ${result.error}`)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[Token Push] Failed for ${session.displayName}:`, msg)
      }
    }
  }
}

export async function runDaemon(instance?: string): Promise<void> {
  if (!acquireSingletonLock(instance)) {
    const label = instance ? ` (instance: ${instance})` : ''
    console.error(`[Multi-Agent] Another instance is already running${label}`)
    process.exit(1)
  }

  const config = parseArgs()

  // Hosted-only: the capture server is always remote (SSOT → prod hosted), so there
  // is no local monitor to bring up here.
  const agent = new MultiSessionAgent(config, {
    // Auth-fatal stop exits the process — release the singleton lock first so the
    // next `detector-agent start` (after re-login) is not blocked.
    beforeAuthExit: () => releaseSingletonLock(instance),
  })

  process.on('SIGINT', () => { agent.stop(); releaseSingletonLock(instance); process.exit(0) })
  process.on('SIGTERM', () => { agent.stop(); releaseSingletonLock(instance); process.exit(0) })
  process.on('SIGUSR1', () => { agent.forceRescan() })
  process.on('SIGUSR2', () => { agent.sync() })

  // Prevent unhandled errors from crashing the daemon
  process.on('uncaughtException', (err) => {
    console.error('[Multi-Agent] Uncaught exception (continuing):', err.message)
  })
  process.on('unhandledRejection', (reason) => {
    console.error('[Multi-Agent] Unhandled rejection (continuing):', reason instanceof Error ? reason.message : reason)
  })

  await agent.start()
}

const __filename = fileURLToPath(import.meta.url)
if (__filename === fs.realpathSync(process.argv[1])) {
  // Parse --instance from argv for standalone execution
  const _args = process.argv.slice(2)
  let _instance: string | undefined
  for (let i = 0; i < _args.length; i++) {
    if (_args[i] === '--instance' || _args[i] === '-i') { _instance = _args[i + 1]; break }
  }
  runDaemon(_instance)
}

export { MultiSessionAgent, parseArgs as parseDaemonArgs }
