/**
 * Transition adapters for legacy @ist/cli-auth@0.2.x READ-side consumers
 * (@ist/sesh, @ist/cli). These keep those consumers working without changes
 * while their dependency is bumped to v2.
 *
 * ★ TRANSITION ONLY — not permanent. Removal deadline: 2026-06-30
 *   (matches the auth-token-contract dual-accept backstop). Consumers should
 *   migrate to readCredentials() / getProxyAuthToken() / isTokenExpired().
 *
 * Note: this covers the READ surface only. The login() semantic change
 * (anonymous register -> interactive Firebase login) cannot be hidden by an
 * adapter; login() callers are migrated separately (coordinated by identity-mgr).
 */

import { readCredentials, type Credentials } from './credentials.js';
import { isTokenExpired } from './token.js';

/**
 * @deprecated Use `readCredentials()`. Removal: 2026-06-30.
 * Legacy alias returning the stored credentials (or null).
 */
export function loadCredentials(): Credentials | null {
  return readCredentials();
}

/**
 * @deprecated Use `isTokenExpired(token)` directly. Removal: 2026-06-30.
 * Whether the given credentials' IST JWT is locally expired. Accepts an explicit
 * credentials object or, if omitted, reads from disk. Missing credentials count
 * as expired.
 */
export function isExpired(creds?: Credentials | null): boolean {
  const c = creds ?? readCredentials();
  if (!c || !c.token) return true;
  return isTokenExpired(c.token);
}

/**
 * @deprecated Use `readCredentials()` + `isTokenExpired()`. Removal: 2026-06-30.
 * Whether there are stored credentials with a non-expired IST JWT.
 * Best-effort local check only — authoritative verification is /api/auth/verify.
 */
export function hasValidCredentials(): boolean {
  const c = readCredentials();
  return !!c && !!c.token && !isTokenExpired(c.token);
}
