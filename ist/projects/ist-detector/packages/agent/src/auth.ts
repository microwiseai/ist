/**
 * Agent-side IST auth state (fail-closed, S4).
 *
 * The server requires a valid IST JWT Bearer on every agent route (S4). IST JWTs
 * expire 30 days after issuance and are never refreshed, so the agent must STOP
 * (not degrade to tokenless requests) when the token is missing/expired, or when
 * the server definitively rejects it. This module is the single place that:
 *
 *  - decodes the JWT payload LOCALLY (no signature check — the server is the
 *    verify authority; we only read `exp` / `uid` for UX gating + identity echo),
 *  - resolves the current auth state (token re-read on every call, so a re-login
 *    while the daemon runs is picked up without a restart),
 *  - classifies server auth responses per the agreed contract,
 *  - builds the user-facing re-login messages.
 *
 * Server response contract (agreed with monitor-server, S4):
 *   body `error` (or legacy `code`) ∈ {auth_required, token_expired, token_invalid} → fatal
 *   403 + uid_mismatch                                                             → fatal
 *   503 + auth_unavailable (identity verify unreachable)                           → NOT fatal (backoff)
 *   401 without a recognised code, 3× in a row (spanning ≥ UNCODED_401_MIN_SPAN_MS) → fatal
 *   any other 403                                                                  → NOT fatal
 */

import { decodeJwtPayload, getTokenStatus, EXPIRY_WARN_WINDOW_SEC } from './token-status.js'

/** Exit code for an auth-fatal stop (EX_CONFIG) — distinct from generic failure (1). */
export const EXIT_AUTH = 78

/** Pre-expiry warning window (D-3) — same window as token-status (SSOT). */
export const EXPIRY_WARN_WINDOW_MS = EXPIRY_WARN_WINDOW_SEC * 1000
/** Rate limit for the pre-expiry warning while running. */
export const EXPIRY_WARN_INTERVAL_MS = 6 * 60 * 60 * 1000
/** How often the running daemon re-evaluates the local token state. */
export const AUTH_WATCH_INTERVAL_MS = 60 * 1000
/** Uncoded 401s needed before treating them as a definitive rejection. */
export const UNCODED_401_THRESHOLD = 3
/**
 * The uncoded-401 streak must also span at least this long. A burst of requests
 * failing within the same second (e.g. an old server answering 401 during an
 * identity-verify blip) must not stop every agent at once.
 */
export const UNCODED_401_MIN_SPAN_MS = 2 * 60 * 1000

const TOKEN_ENV_VAR = 'IST_SESSION_TOKEN'
const LOGIN_CMD = 'detector-agent login'

export type TokenSource = 'env' | 'file'

export type AuthFatalReason =
  | 'missing'        // no token at all
  | 'expired'        // local exp in the past
  | 'mismatch'       // credentials uid ≠ token uid (local)
  | 'auth_required'  // server: no/blank bearer
  | 'token_expired'  // server: expired
  | 'token_invalid'  // server: bad signature / revoked / malformed
  | 'uid_mismatch'   // server 403: body userId ≠ token uid
  | 'unauthorized'   // server: repeated uncoded 401

export type AuthState =
  | { ok: true; token: string; exp: number | null; uid: string | null; source: TokenSource }
  | { ok: false; reason: 'missing' | 'expired'; source: TokenSource }

// JWT payload decoding + expiry classification live in ./token-status.ts (SSOT,
// shared with login/whoami/status). This module only maps them onto the
// daemon's fail-closed policy.
export { decodeJwtPayload }

/**
 * Decode a JWT's `exp` claim (epoch seconds) LOCALLY. null when it cannot be
 * determined — callers treat null as "can't tell" (never as expired); the server
 * remains the authority and rejects bad tokens.
 */
export function decodeJwtExp(token: string): number | null {
  const st = getTokenStatus(token)
  return st.exp ?? null
}

/**
 * Decode the IST uid from a JWT payload LOCALLY (`uid`, the IST contract claim;
 * `sub` as a fallback). null when undecodable — callers then OMIT the userId
 * field rather than guessing (the server derives the uid from the verified token).
 */
export function decodeJwtUid(token: string): string | null {
  const p = decodeJwtPayload(token)
  if (!p) return null
  const uid = typeof p.uid === 'string' && p.uid ? p.uid : typeof p.sub === 'string' && p.sub ? p.sub : null
  return uid
}

/** Where the active token comes from (env override wins, mirroring getToken()). */
export function tokenSource(env: NodeJS.ProcessEnv = process.env): TokenSource {
  const v = env[TOKEN_ENV_VAR]
  return v && v.trim().length > 0 ? 'env' : 'file'
}

/** Resolve the current auth state from a token getter (re-read on every call). */
export function resolveAuth(
  getToken: () => string | undefined,
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): AuthState {
  const source = tokenSource(env)
  const token = getToken()
  if (!token) return { ok: false, reason: 'missing', source }
  // token-status classification (no skew: exp <= now is expired). 'malformed' /
  // 'no-exp' are NOT expired for the daemon — "can't tell" is sent and the
  // server verifies it.
  const st = getTokenStatus(token, { nowMs: now, skewSec: 0 })
  if (st.state === 'expired') return { ok: false, reason: 'expired', source }
  return { ok: true, token, exp: st.exp ?? null, uid: decodeJwtUid(token), source }
}

/** Remaining ms until expiry when inside the warning window, else null. */
export function expiringSoonMs(state: AuthState, now: number = Date.now()): number | null {
  if (!state.ok || state.exp === null) return null
  const st = getTokenStatus(state.token, { nowMs: now, skewSec: 0 })
  return st.state === 'expiring' ? state.exp * 1000 - now : null
}

export function expiryWarningMessage(leftMs: number): string {
  const hours = Math.max(1, Math.round(leftMs / 3_600_000))
  const when = hours >= 48 ? `${Math.round(hours / 24)} days` : `${hours} hours`
  return `[Multi-Agent] ⚠️  IST login expires in ~${when} — run '${LOGIN_CMD}' now to renew without a restart.`
}

/**
 * Accept a server-provided `loginCommand` only when it is a short, plain command
 * line (no control chars / shell metacharacters) — it is printed to the user's
 * terminal, so anything else falls back to the built-in command.
 */
export function sanitizeLoginCommand(v: unknown): string | undefined {
  return typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._:@/-]{0,63}$/.test(v) ? v : undefined
}

/** User-facing lines explaining an auth-fatal stop. */
export function authFatalMessage(
  reason: AuthFatalReason,
  source: TokenSource,
  context: 'stopped' | 'not-started' = 'stopped',
  loginCommand?: string,
): string[] {
  const restart = `run '${sanitizeLoginCommand(loginCommand) ?? LOGIN_CMD}', then restart (detector-agent start).`
  const lines: string[] = []
  switch (reason) {
    case 'missing':
    case 'auth_required':
      lines.push(`IST login required — ${restart}`)
      break
    case 'expired':
    case 'token_expired':
      lines.push(`IST login expired — ${restart}`)
      break
    case 'token_invalid':
      lines.push(`IST login is invalid (rejected by the server) — ${restart}`)
      break
    case 'mismatch':
    case 'uid_mismatch':
      lines.push(`IST account mismatch (uid_mismatch) — ${restart}`)
      lines.push(`Check for a stale IST_SESSION_TOKEN environment variable or a mixed-up ~/.ist/credentials.json.`)
      break
    case 'unauthorized':
      lines.push(`The server repeatedly rejected the IST login (HTTP 401) — ${restart}`)
      break
  }
  if (source === 'env' && reason !== 'missing') {
    lines.push(`The token comes from the ${TOKEN_ENV_VAR} environment variable — unset or refresh it before restarting.`)
  }
  lines.push(context === 'stopped'
    ? 'detector-agent stopped: session monitoring is paused until you sign in again.'
    : 'detector-agent was not started.')
  return lines.map((l) => `[Multi-Agent] ERROR: ${l}`)
}

/** Thrown by request builders once the agent is (or just became) auth-fatal. */
export class AuthFatalError extends Error {
  constructor(public readonly reason: AuthFatalReason) {
    super(`auth fatal: ${reason}`)
    this.name = 'AuthFatalError'
  }
}

export type AuthResponseClass =
  | { kind: 'fatal'; reason: AuthFatalReason; loginCommand?: string }
  | { kind: 'uncoded401' }
  | { kind: 'unavailable' }
  | { kind: 'other' }

const FATAL_CODES = new Set(['auth_required', 'token_expired', 'token_invalid'])

/**
 * Classify a non-OK server response per the S4 contract. `body` is the parsed
 * JSON body (or undefined). Both `error` (contract) and `code` (back-compat) are
 * recognised.
 */
export function classifyAuthResponse(status: number, body: unknown): AuthResponseClass {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const codes = [b.error, b.code].filter((v): v is string => typeof v === 'string')

  if (status === 503 && codes.includes('auth_unavailable')) return { kind: 'unavailable' }
  if (status === 401 || status === 403) {
    const loginCommand = sanitizeLoginCommand(b.loginCommand)
    const withCmd = loginCommand ? { loginCommand } : {}
    if (codes.includes('uid_mismatch')) return { kind: 'fatal', reason: 'uid_mismatch', ...withCmd }
    const fatal = codes.find((c) => FATAL_CODES.has(c))
    if (fatal) return { kind: 'fatal', reason: fatal as AuthFatalReason, ...withCmd }
    if (status === 401) return { kind: 'uncoded401' }
  }
  return { kind: 'other' }
}

/** Cap for a server-supplied Retry-After (protects against absurd values). */
export const RETRY_AFTER_MAX_MS = 10 * 60 * 1000

/**
 * Parse an HTTP Retry-After header (delta-seconds or HTTP-date) into ms from
 * `now`. null when absent/invalid; clamped to [0, RETRY_AFTER_MAX_MS].
 */
export function parseRetryAfterMs(v: string | null | undefined, now: number = Date.now()): number | null {
  if (!v) return null
  const s = v.trim()
  let ms: number
  if (/^\d+$/.test(s)) ms = parseInt(s, 10) * 1000
  else {
    const t = Date.parse(s)
    if (Number.isNaN(t)) return null
    ms = t - now
  }
  return Math.min(Math.max(ms, 0), RETRY_AFTER_MAX_MS)
}
