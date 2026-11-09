/**
 * Local IST session-token (JWT) status — payload `exp` decode only.
 *
 * NO signature verification (that is the server's job, /api/auth/verify). This is
 * a best-effort local check used to (a) force re-auth on `login` when the stored
 * token is unusable, (b) show expiry on whoami/status, (c) warn from the daemon.
 * The token VALUE is never logged or returned in any message.
 *
 * Incident 2026-09-30: the 30-day token expired at 18:58:50, `detector-agent login`
 * answered "Already logged in" (cli-auth only checks that credentials EXIST), and
 * every newly-started smon was refused by the WS reader gate.
 */

export type TokenState =
  | 'missing'   // no token stored
  | 'malformed' // not a decodable JWT (3 parts, JSON payload)
  | 'no-exp'    // decodable but no numeric exp claim → treated as non-expiring
  | 'expired'   // exp <= now + skew
  | 'expiring'  // valid, but within the warn window
  | 'valid'

export interface TokenStatus {
  state: TokenState
  /** exp in epoch SECONDS, when decodable */
  exp?: number
  /** exp - now in seconds (negative when expired) */
  remainingSec?: number
}

/** Login treats a token within this many seconds of exp as already expired. */
export const LOGIN_EXPIRY_SKEW_SEC = 60
/** Warn window for whoami/status/daemon ("expires soon"). */
export const EXPIRY_WARN_WINDOW_SEC = 3 * 24 * 60 * 60

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.')
    if (parts.length !== 3 || !parts[1]) return null
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null
  } catch {
    return null
  }
}

export function getTokenStatus(
  token: string | null | undefined,
  opts: { nowMs?: number; skewSec?: number; warnWindowSec?: number } = {},
): TokenStatus {
  if (!token) return { state: 'missing' }
  const payload = decodeJwtPayload(token)
  if (!payload) return { state: 'malformed' }
  const exp = payload.exp
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return { state: 'no-exp' }
  const nowSec = (opts.nowMs ?? Date.now()) / 1000
  const remainingSec = Math.floor(exp - nowSec)
  const skew = opts.skewSec ?? 0
  if (remainingSec <= skew) return { state: 'expired', exp, remainingSec }
  const warn = opts.warnWindowSec ?? EXPIRY_WARN_WINDOW_SEC
  if (remainingSec <= warn) return { state: 'expiring', exp, remainingSec }
  return { state: 'valid', exp, remainingSec }
}

/** True when `login` must re-authenticate instead of answering "already logged in". */
export function needsReauth(status: TokenStatus): boolean {
  return status.state === 'missing' || status.state === 'malformed' || status.state === 'expired'
}

export function formatDuration(sec: number): string {
  const s = Math.abs(Math.floor(sec))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

/** One human line describing the token (never contains the token itself). */
export function describeTokenStatus(st: TokenStatus): string {
  const at = st.exp !== undefined ? new Date(st.exp * 1000).toISOString() : ''
  switch (st.state) {
    case 'missing': return 'token: MISSING — run `detector-agent login`'
    case 'malformed': return 'token: INVALID (cannot decode) — run `detector-agent login`'
    case 'no-exp': return 'token: present (no expiry claim)'
    case 'expired':
      return (st.remainingSec ?? 0) > 0
        ? `token: EXPIRING NOW at ${at} (in ${formatDuration(st.remainingSec ?? 0)}) — run \`detector-agent login\``
        : `token: EXPIRED at ${at} (${formatDuration(st.remainingSec ?? 0)} ago) — run \`detector-agent login\``
    case 'expiring': return `token: expires SOON at ${at} (in ${formatDuration(st.remainingSec ?? 0)}) — run \`detector-agent login --force\` to renew`
    case 'valid': return `token: valid until ${at} (in ${formatDuration(st.remainingSec ?? 0)})`
  }
}
