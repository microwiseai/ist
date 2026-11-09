/**
 * AuthGuard — make smon notice when the detection-server refuses its IST token.
 *
 * Incident 2026-09-30: the IST JWT in ~/.ist/credentials.json expired, the
 * server's WS reader gate refused to promote smon's connection, and smon kept
 * resubscribing every 30s (and pinging the manager with a useless "No server
 * status" WARNING) because @ist/detector-client swallows the auth error.
 *
 * This module does not depend on detector-client internals. It uses two signals:
 *   (1) Local exp decode. Per auth-credential-schema, the credential has no expiry
 *       field; expiry is the JWT payload.exp. We decode the claims WITHOUT
 *       verifying the signature. Verification is the server's job (identity-api
 *       /api/auth/verify); this check is only a UX gate.
 *   (2) A 401 probe. After N consecutive no-status resubscribes, GET
 *       /api/monitor/sessions with the same Bearer token. 401/403 means the token
 *       is rejected, so the smon enters the 'auth-failed' state: one ERROR escalation, resubscribes paused,
 *       slow re-probe, and automatic re-auth (reconnect) when the token changes.
 *       A first 401 is CONFIRMED by one more probe ~30s later before entering
 *       auth-failed: the server's requireVerifiedUid also answers 401 when it
 *       cannot reach identity-api, so a single 401 may be a server-side outage.
 *
 *   (0) Client auth events (detector-client ≥0.8). When the attached client has
 *       onAuthError (feature-detected; the dependency range stays ^0.7.0), a
 *       reader-gate rejection switches to auth-failed immediately. The probe then
 *       becomes a fallback (4 misses), and recovery uses client.reauthenticate().
 *       Escalation stays once across event, probe and expiry signals.
 *
 * Security invariants (tested):
 *   - The token value / Authorization header is never logged or notified.
 *   - Only `iat` / `exp` are read out of the claims (never uid/roles).
 *   - The token is kept only as an in-memory sha256 fingerprint for change detection.
 */

import { createHash } from 'crypto'
import { getToken as ccGetToken } from '@ist/connection-config'
import type { EventType } from './notifier.js'

// ─────────────────────────────────────────────────────────────────────────────
// Claims decode + assessment (pure)
// ─────────────────────────────────────────────────────────────────────────────

/** The only claims smon ever reads out of the IST JWT (epoch seconds). */
export interface TokenClaims {
  iat?: number
  exp?: number
}

/**
 * Decode `iat`/`exp` from a JWT payload WITHOUT signature verification.
 * Returns null when the token is not a decodable JWT. Never throws. Every other
 * claim (uid, roles, …) is dropped on purpose.
 */
export function decodeJwtClaims(token: string): TokenClaims | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3 || !parts[1]) return null
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'))
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
    const claims: TokenClaims = {}
    if (typeof payload.iat === 'number' && Number.isFinite(payload.iat)) claims.iat = payload.iat
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) claims.exp = payload.exp
    return claims
  } catch {
    return null
  }
}

export const HOUR_MS = 60 * 60 * 1000
export const DAY_MS = 24 * HOUR_MS
/** Preflight / assessment warning window: expiring within 3 days. */
export const TOKEN_EXPIRY_WARN_MS = 3 * DAY_MS

export type TokenAssessment =
  | { kind: 'missing' }
  | { kind: 'undecodable' }
  | { kind: 'no-exp'; iat?: number }
  | { kind: 'expired'; exp: number; iat?: number; remainingMs: number }
  | { kind: 'expiring'; exp: number; iat?: number; remainingMs: number }
  | { kind: 'valid'; exp: number; iat?: number; remainingMs: number }

/** Classify a token by its local exp. `now` is epoch ms. Pure, never throws. */
export function assessToken(
  token: string | undefined | null,
  now: number = Date.now(),
  warnWindowMs: number = TOKEN_EXPIRY_WARN_MS
): TokenAssessment {
  if (!token) return { kind: 'missing' }
  const claims = decodeJwtClaims(token)
  if (!claims) return { kind: 'undecodable' }
  if (claims.exp === undefined) return claims.iat === undefined ? { kind: 'no-exp' } : { kind: 'no-exp', iat: claims.iat }
  const remainingMs = claims.exp * 1000 - now
  const base = { exp: claims.exp, remainingMs, ...(claims.iat !== undefined ? { iat: claims.iat } : {}) }
  if (remainingMs <= 0) return { kind: 'expired', ...base }
  if (remainingMs <= warnWindowMs) return { kind: 'expiring', ...base }
  return { kind: 'valid', ...base }
}

const pad = (n: number) => String(n).padStart(2, '0')

/** Epoch seconds → "YYYY-MM-DD HH:MM:SS +HH:MM" in local time. */
export function formatEpoch(sec: number): string {
  const d = new Date(sec * 1000)
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** Remaining ms → "2d 3h" / "5h 12m" / "42m" / "<1m". */
export function formatRemaining(ms: number): string {
  if (ms <= 0) return '0m'
  const d = Math.floor(ms / DAY_MS)
  const h = Math.floor((ms % DAY_MS) / HOUR_MS)
  const m = Math.floor((ms % HOUR_MS) / 60000)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return m > 0 ? `${m}m` : '<1m'
}

/** "exp=… iat=…" for an assessment (only these two claims are ever printed). */
export function describeTokenTimes(a: TokenAssessment): string {
  if (a.kind === 'missing') return 'no token'
  if (a.kind === 'undecodable') return 'exp=unknown (token not decodable)'
  const iat = 'iat' in a && a.iat !== undefined ? ` iat=${formatEpoch(a.iat)}` : ''
  if (a.kind === 'no-exp') return `exp=none${iat}`
  return `exp=${formatEpoch(a.exp)}${iat}`
}

export const RELOGIN_HINT = 'Run `detector-agent login` to re-authenticate.'

// ─────────────────────────────────────────────────────────────────────────────
// Expiry milestones (pure)
// ─────────────────────────────────────────────────────────────────────────────

export interface ExpiryMilestone {
  key: 'D-3' | 'D-1' | '1h' | 'expired'
  /** Fires once remaining time drops to or below this. */
  thresholdMs: number
}

/** Ordered from least to most urgent. */
export const EXPIRY_MILESTONES: readonly ExpiryMilestone[] = [
  { key: 'D-3', thresholdMs: 3 * DAY_MS },
  { key: 'D-1', thresholdMs: DAY_MS },
  { key: '1h', thresholdMs: HOUR_MS },
  { key: 'expired', thresholdMs: 0 },
]

/**
 * The milestone to announce now, or null. Every milestone that has been crossed
 * is marked in `sent`, but only the MOST urgent one is returned. A smon started
 * at D-0.5 therefore sends only 'D-1', not 'D-3' followed by 'D-1'. Mutates `sent`.
 */
export function dueExpiryMilestone(remainingMs: number, sent: Set<string>): ExpiryMilestone | null {
  let due: ExpiryMilestone | null = null
  for (const m of EXPIRY_MILESTONES) {
    if (remainingMs <= m.thresholdMs && !sent.has(m.key)) {
      sent.add(m.key)
      due = m
    }
  }
  return due
}

// ─────────────────────────────────────────────────────────────────────────────
// 401 probe
// ─────────────────────────────────────────────────────────────────────────────

export type ProbeResult = 'ok' | 'unauthorized' | 'unknown'

/**
 * Detection WS URL → the REST sessions endpoint on the same host
 * (ws→http, wss→https, path replaced). null if unparseable.
 */
export function probeUrlFor(serverUrl: string): string | null {
  try {
    const u = new URL(serverUrl)
    if (u.protocol === 'ws:') u.protocol = 'http:'
    else if (u.protocol === 'wss:') u.protocol = 'https:'
    else if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    u.pathname = '/api/monitor/sessions'
    u.search = ''
    u.hash = ''
    return u.toString()
  } catch {
    return null
  }
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number }>

/**
 * GET /api/monitor/sessions with the Bearer token. 401/403 → 'unauthorized',
 * 2xx → 'ok', anything else (5xx, network, timeout) → 'unknown'. Never throws and
 * never surfaces the request headers or the response body.
 */
export async function probeAuth(
  serverUrl: string,
  token: string | undefined,
  fetchImpl: FetchLike | undefined = (globalThis as any).fetch,
  timeoutMs: number = 10000
): Promise<ProbeResult> {
  const url = probeUrlFor(serverUrl)
  if (!url || typeof fetchImpl !== 'function') return 'unknown'
  try {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`
    const signal = typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(timeoutMs) : undefined
    const res = await fetchImpl(url, { method: 'GET', headers, signal })
    if (res.status === 401 || res.status === 403) return 'unauthorized'
    if (res.status >= 200 && res.status < 300) return 'ok'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// AuthGuard state machine
// ─────────────────────────────────────────────────────────────────────────────

export interface AuthGuardOptions {
  /** Token reader. Default: @ist/connection-config getToken() (env IST_SESSION_TOKEN → credentials.json → legacy). */
  getToken?: () => string | undefined
  /** Auth probe. Default: probeAuth(serverUrl, token). */
  probe?: (token: string | undefined) => Promise<ProbeResult>
  /** Consecutive no-status resubscribes (per session) before probing. Default 2. */
  probeAfterFailures?: number
  /**
   * Same, when the attached client reports auth failures itself (onAuthError,
   * detector-client ≥0.8). The probe is then only a fallback. Default 4.
   */
  probeAfterFailuresWithEvents?: number
  /** After a re-auth with an event-capable client, wait this long for a rejection before declaring success. Default 2000. */
  eventSettleMs?: number
  /** Minimum gap between probes (also the re-probe backoff while auth-failed). Default 5 min. */
  probeIntervalMs?: number
  /** Credential-change + expiry-milestone poll period. Default 15 s. */
  pollIntervalMs?: number
  /**
   * Delay before the confirming re-probe after a first 401 (identity-api outages
   * also yield 401). auth-failed + ERROR only if the re-probe is 401 too. Default 30 s.
   */
  confirmDelayMs?: number
  /** Clock (epoch ms). Default Date.now. */
  now?: () => number
}

export interface AuthGuardHooks {
  serverUrl: string
  log: (msg: string) => void
  /** Sent to the manager. The guard owns its own once-only dedup. */
  notify: (type: EventType, msg: string) => void
  /**
   * Re-authenticate the detection connection with a freshly read token:
   * client.reauthenticate() when available, else disconnect + connect.
   */
  reconnect: () => Promise<void>
}

/**
 * Structural view of the auth API added in @ist/detector-client 0.8
 * (onAuthError / AuthError). Feature-detected at runtime, so smon keeps working
 * with 0.7.x (where only the probe path exists).
 */
export interface AuthErrorLike {
  reason?: string   // 'invalid_token' | 'token_required'
  source?: string   // 'auth_required' | 'error'
  hadToken?: boolean
}
export interface AuthEventClient {
  onAuthError: (handler: (e: AuthErrorLike) => void) => (() => void) | void
}
export function supportsAuthEvents(client: unknown): client is AuthEventClient {
  try {
    return !!client && typeof (client as { onAuthError?: unknown }).onAuthError === 'function'
  } catch {
    return false
  }
}

export const DEFAULT_PROBE_AFTER_FAILURES = 2
export const DEFAULT_PROBE_AFTER_FAILURES_WITH_EVENTS = 4
export const DEFAULT_EVENT_SETTLE_MS = 2000
export const DEFAULT_PROBE_INTERVAL_MS = 5 * 60 * 1000
export const DEFAULT_AUTH_POLL_MS = 15 * 1000
export const DEFAULT_CONFIRM_DELAY_MS = 30 * 1000

/** Appended to auth-failed ERRORs: a 401 is not always the token's fault. */
export const OUTAGE_HINT = 'This may also be an identity-api/server outage; if login does not help, check the server.'

const fingerprint = (token: string | undefined): string =>
  token ? createHash('sha256').update(token).digest('hex') : 'none'

export class AuthGuard {
  private readonly readToken: () => string | undefined
  private readonly probeFn: (token: string | undefined) => Promise<ProbeResult>
  private readonly probeAfterFailures: number
  private readonly probeAfterFailuresWithEvents: number
  private readonly eventSettleMs: number
  private readonly probeIntervalMs: number
  private readonly pollIntervalMs: number
  private readonly confirmDelayMs: number
  private readonly now: () => number

  private failed = false
  private escalated = false        // ERROR already sent for the current auth-failed episode
  private lastProbeAt: number | null = null
  private probing: Promise<ProbeResult> | null = null
  private recovering = false
  private timer: NodeJS.Timeout | null = null
  private lastFp: string | null = null
  private milestoneExp: number | null = null
  private milestonesSent = new Set<string>()
  private expiredNotifiedExp: number | null = null // exp whose EXPIRED ERROR already went out
  private eventMode = false                         // attached client emits onAuthError
  private detachClient: (() => void) | null = null
  private authEventDuringRecover = false
  private confirmTimer: NodeJS.Timeout | null = null // pending 401 confirm re-probe (single-flight)

  constructor(options: AuthGuardOptions, private readonly hooks: AuthGuardHooks) {
    this.readToken = options.getToken ?? (() => ccGetToken())
    this.probeFn = options.probe ?? ((t) => probeAuth(hooks.serverUrl, t))
    this.probeAfterFailures = Math.max(1, options.probeAfterFailures ?? DEFAULT_PROBE_AFTER_FAILURES)
    this.probeAfterFailuresWithEvents = Math.max(1, options.probeAfterFailuresWithEvents ?? DEFAULT_PROBE_AFTER_FAILURES_WITH_EVENTS)
    this.eventSettleMs = Math.max(0, options.eventSettleMs ?? DEFAULT_EVENT_SETTLE_MS)
    this.probeIntervalMs = options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_AUTH_POLL_MS
    this.confirmDelayMs = Math.max(0, options.confirmDelayMs ?? DEFAULT_CONFIRM_DELAY_MS)
    this.now = options.now ?? Date.now
  }

  /** true while the server is known to reject our token (resubscribes are pointless). */
  get authFailed(): boolean {
    return this.failed
  }

  start(): void {
    if (this.timer) return
    this.tick()
    this.timer = setInterval(() => this.tick(), this.pollIntervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.cancelConfirm()
    this.detach()
  }

  /** Whether the attached client reports auth failures itself (primary signal). */
  get usesAuthEvents(): boolean {
    return this.eventMode
  }

  /**
   * Attach the current detection client (call again after the monitor replaces it).
   * With a client that has onAuthError (detector-client ≥0.8), its events are the
   * primary signal and the probe becomes a fallback. Without it (0.7.x), the probe
   * path is unchanged. Never throws.
   */
  attachClient(client: unknown): void {
    this.detach()
    this.eventMode = false
    if (!supportsAuthEvents(client)) return
    try {
      const off = client.onAuthError((e) => this.onAuthErrorEvent(e))
      this.detachClient = typeof off === 'function' ? off : null
      this.eventMode = true
    } catch {
      this.eventMode = false
    }
  }

  private detach(): void {
    if (!this.detachClient) return
    try { this.detachClient() } catch { /* ignore */ }
    this.detachClient = null
  }

  /** Client-reported reader-gate rejection: auth-failed immediately (escalation still once). */
  onAuthErrorEvent(e: AuthErrorLike): void {
    if (this.recovering) this.authEventDuringRecover = true
    const reason = typeof e?.reason === 'string' ? e.reason : 'auth_error'
    const source = typeof e?.source === 'string' ? e.source : 'event'
    // The event is authoritative → the slow re-probe starts a full interval from now.
    if (!this.failed) this.lastProbeAt = this.now()
    this.enterAuthFailed(assessToken(this.safeToken(), this.now()), `reader gate: ${reason} via ${source}`)
  }

  /** Called by the monitor on each no-status resubscribe (consecutive count for that session). */
  onNoStatusStreak(consecutiveFailures: number): void {
    const threshold = this.eventMode ? this.probeAfterFailuresWithEvents : this.probeAfterFailures
    if (this.failed || this.confirmTimer || consecutiveFailures < threshold) return
    void this.maybeProbe(false)
  }

  /** A real status arrived, so auth works (whatever the probe said). */
  onStatusReceived(): void {
    if (!this.failed) return
    this.hooks.log('[AUTH] server status received — leaving auth-failed state')
    this.failed = false
    this.escalated = false
  }

  // ── internals ──

  private safeToken(): string | undefined {
    try {
      return this.readToken() ?? undefined
    } catch {
      return undefined
    }
  }

  /** Periodic: credential change detection, expiry milestones, slow re-probe while failed. */
  tick(): void {
    const token = this.safeToken()
    const fp = fingerprint(token)
    const a = assessToken(token, this.now())

    if (this.lastFp !== null && fp !== this.lastFp) {
      this.hooks.log(`[AUTH] credentials changed (${describeTokenTimes(a)})`)
      this.lastFp = fp
      this.checkMilestones(a)
      void this.onCredentialsChanged(a)
      return
    }
    this.lastFp = fp
    this.checkMilestones(a)

    if (this.failed && !this.recovering && this.probeDue()) {
      void this.maybeProbe(false)
    }
  }

  private checkMilestones(a: TokenAssessment): void {
    if (a.kind !== 'valid' && a.kind !== 'expiring' && a.kind !== 'expired') return
    if (this.milestoneExp !== a.exp) {
      // New token (new exp) → fresh milestone set.
      this.milestoneExp = a.exp
      this.milestonesSent = new Set()
    }
    const m = dueExpiryMilestone(a.remainingMs, this.milestonesSent)
    if (!m) return
    if (m.key === 'expired') {
      this.hooks.log(`[AUTH] [ERROR] IST session token expired (${describeTokenTimes(a)})`)
      // Already escalated for this auth-failed episode → the manager knows; log only.
      if (this.escalated) return
      // One ERROR per incident: a later 401 caused by this same expired token only logs.
      this.expiredNotifiedExp = a.exp
      this.hooks.notify(
        'error',
        `IST session token EXPIRED (${describeTokenTimes(a)}). The detection-server refuses expired tokens: any (re)connection gets NO session status, so monitoring is blind now or after the next reconnect. ${RELOGIN_HINT} smon re-authenticates automatically after login (no restart needed).`
      )
    } else {
      this.hooks.log(`[AUTH] token expiry ${m.key}: expires in ${formatRemaining(a.remainingMs)} (${describeTokenTimes(a)})`)
      this.hooks.notify(
        'warning',
        `IST session token expires in ${formatRemaining(a.remainingMs)} (${m.key}; ${describeTokenTimes(a)}). ${RELOGIN_HINT}`
      )
    }
  }

  private probeDue(): boolean {
    return this.lastProbeAt === null || this.now() - this.lastProbeAt >= this.probeIntervalMs
  }

  /** Rate-limited probe (force bypasses the rate limit, used right after a re-auth). */
  private async maybeProbe(force: boolean): Promise<ProbeResult | null> {
    if (this.probing) return this.probing
    if (!force && !this.probeDue()) return null
    this.lastProbeAt = this.now()
    const token = this.safeToken()
    this.probing = (async () => {
      let r: ProbeResult
      try {
        r = await this.probeFn(token)
      } catch {
        r = 'unknown'
      }
      return r
    })()
    try {
      const result = await this.probing
      if (!force) await this.handleProbeResult(result, token)
      return result
    } finally {
      this.probing = null
    }
  }

  private async handleProbeResult(result: ProbeResult, token: string | undefined): Promise<void> {
    if (result === 'unauthorized') {
      // Already auth-failed (slow re-probe): nothing new. Otherwise confirm first.
      if (this.failed) this.enterAuthFailed(assessToken(token, this.now()))
      else this.scheduleConfirm()
    } else if (result === 'ok') {
      if (this.failed) {
        this.hooks.log('[AUTH] probe: server accepts the token again — reconnecting')
        await this.recover('server accepts the token again')
      } else {
        this.hooks.log('[AUTH] probe: token accepted — missing status is not an auth problem')
      }
    } else {
      this.hooks.log('[AUTH] probe inconclusive (server/network error) — will retry later')
    }
  }

  /**
   * First 401 while not auth-failed → one confirming probe after confirmDelayMs.
   * Single-flight (one pending timer; regular probes are held off meanwhile) and
   * rate-limit neutral (the confirm probe itself updates lastProbeAt).
   */
  private scheduleConfirm(): void {
    if (this.confirmTimer) return
    this.hooks.log(`[AUTH] probe: HTTP 401 — re-probing in ${Math.round(this.confirmDelayMs / 1000)}s to confirm before escalating (an identity-api/server outage also returns 401)`)
    this.confirmTimer = setTimeout(() => void this.confirmProbe(), this.confirmDelayMs)
    this.confirmTimer.unref?.()
  }

  private cancelConfirm(): void {
    if (this.confirmTimer) clearTimeout(this.confirmTimer)
    this.confirmTimer = null
  }

  private async confirmProbe(): Promise<void> {
    try {
      if (this.failed) return // an auth event decided meanwhile (it escalates itself)
      const token = this.safeToken()
      const result = await this.maybeProbe(true)
      if (this.failed) return
      if (result === 'unauthorized') {
        this.enterAuthFailed(assessToken(token, this.now()), `HTTP 401, confirmed ${Math.round(this.confirmDelayMs / 1000)}s later`)
      } else if (result === 'ok') {
        this.hooks.log('[AUTH] confirm probe: token accepted — the earlier 401 was transient (identity-api/server hiccup?); not escalating')
      } else {
        this.hooks.log('[AUTH] confirm probe inconclusive (server/network error) — not escalating; will probe again later')
      }
    } finally {
      this.confirmTimer = null
    }
  }

  private enterAuthFailed(a: TokenAssessment, signal: string = 'HTTP 401'): void {
    this.cancelConfirm()
    if (!this.failed) {
      this.failed = true
      this.hooks.log(`[AUTH] [ERROR] detection-server rejected the IST session token (${signal}; ${describeTokenTimes(a)}) — entering auth-failed state; resubscribes paused`)
    }
    if (this.escalated) return
    this.escalated = true
    if (a.kind === 'expired' && this.expiredNotifiedExp === a.exp) {
      this.hooks.log('[AUTH] manager already notified that this token expired — not escalating again')
      return
    }
    const cause =
      a.kind === 'missing'
        ? 'no IST session token found (env IST_SESSION_TOKEN / ~/.ist/credentials.json)'
        : a.kind === 'expired'
          ? `IST session token expired (${describeTokenTimes(a)})`
          : `IST session token rejected (${describeTokenTimes(a)})`
    this.hooks.notify(
      'error',
      `Detection-server auth failed (${signal}): ${cause}. smon receives NO session status, so monitoring is blind. ${RELOGIN_HINT} smon reconnects automatically when ~/.ist/credentials.json changes (no restart needed). ${OUTAGE_HINT}`
    )
  }

  private async onCredentialsChanged(a: TokenAssessment): Promise<void> {
    if (!this.failed) return // current connection is fine; the new token is used on the next connect
    if (a.kind === 'missing' || a.kind === 'expired') {
      this.hooks.log(`[AUTH] new credentials are not usable (${describeTokenTimes(a)}) — still auth-failed`)
      return
    }
    await this.recover('credentials updated')
  }

  /** Reconnect (the client re-reads the token), then verify with a forced probe. */
  private async recover(reason: string): Promise<void> {
    if (this.recovering) return
    this.recovering = true
    this.authEventDuringRecover = false
    try {
      try {
        await this.hooks.reconnect()
      } catch (e) {
        this.hooks.log(`[AUTH] reconnect after ${reason} failed: ${(e as Error)?.message ?? e} — still auth-failed`)
        return
      }
      // Event-capable client: give the server a moment to reject the new connection.
      if (this.eventMode && this.eventSettleMs > 0 && !this.authEventDuringRecover) {
        await new Promise((r) => setTimeout(r, this.eventSettleMs))
      }
      const result = this.authEventDuringRecover ? 'unauthorized' : await this.maybeProbe(true)
      const a = assessToken(this.safeToken(), this.now())
      if (result === 'unauthorized' || this.authEventDuringRecover) {
        this.hooks.log(`[AUTH] reconnected after ${reason}, but the server still rejects the token (${describeTokenTimes(a)}) — still auth-failed`)
        return
      }
      this.failed = false
      this.escalated = false
      this.hooks.log(`[AUTH] re-authenticated after ${reason} (${describeTokenTimes(a)})`)
      this.hooks.notify(
        'info',
        result === 'ok'
          ? `Re-authenticated with detection-server after ${reason} (${describeTokenTimes(a)}). Monitoring resumed.`
          : `Reconnected to detection-server after ${reason} (${describeTokenTimes(a)}); auth probe inconclusive — will escalate again if status still does not arrive.`
      )
    } finally {
      this.recovering = false
    }
  }
}
