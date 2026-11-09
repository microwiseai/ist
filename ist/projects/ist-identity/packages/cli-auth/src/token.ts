/**
 * Token access + local (unverified) JWT inspection.
 *
 * `.token` is the IST JWT — the only transmit token. `getProxyAuthToken()` is
 * the single getter every reader (snapshot getProxyAuthToken, setup isLoggedIn,
 * ist-pkg, sesh) should use. Direct reads of ~/.ist/session-token and
 * .npmrc _authToken are retired.
 *
 * Local exp decoding here is a best-effort pre-check ONLY. Authoritative
 * verification is identity-api POST /api/auth/verify.
 */

import { readCredentials } from './credentials.js';

/**
 * Get the IST JWT to send to backends.
 *
 * Precedence: IST_SESSION_TOKEN env override (its value MUST be an IST JWT),
 * then credentials.json `.token`. Returns null when neither is present.
 */
export function getProxyAuthToken(): string | null {
  const override = process.env.IST_SESSION_TOKEN;
  if (override) return override;
  const creds = readCredentials();
  return creds?.token ?? null;
}

/** Minimal JWT payload fields we read locally. */
interface JwtPayload {
  uid?: string;
  exp?: number;
  [k: string]: unknown;
}

/**
 * Decode a JWT payload WITHOUT verifying the signature. For local pre-checks
 * only (display, expiry hints). Returns null if the token is malformed.
 */
export function decodeTokenPayload(token: string): JwtPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const json = Buffer.from(b64 + pad, 'base64').toString('utf-8');
    return JSON.parse(json) as JwtPayload;
  } catch {
    return null;
  }
}

/** Get the token's expiry (epoch seconds), or null if absent/malformed. */
export function getTokenExp(token: string): number | null {
  const payload = decodeTokenPayload(token);
  return typeof payload?.exp === 'number' ? payload.exp : null;
}

/**
 * Local best-effort expiry check. A token with no `exp` claim is treated as
 * non-expiring (returns false). `skewSeconds` lets callers expire slightly
 * early to avoid races. NOT authoritative — verify via /api/auth/verify.
 */
export function isTokenExpired(token: string, skewSeconds = 0): boolean {
  const exp = getTokenExp(token);
  if (exp === null) return false;
  const nowSec = Date.now() / 1000;
  return nowSec + skewSeconds >= exp;
}
