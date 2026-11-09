/**
 * Credentials Management - SSOT for user authentication info
 *
 * Reads user credentials from ~/.ist/credentials file.
 * This is the single source of truth for logged-in user information.
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

/**
 * Canonical credentials path per auth-credential-schema (cli-auth v2 is sole writer):
 *   ~/.ist/credentials.json  =>  { uid, token, username, apiUrl, savedAt }
 */
export const CREDENTIALS_JSON_FILE = path.join(os.homedir(), '.ist', 'credentials.json')

/**
 * Legacy credentials path (extension-less). Still written by the currently
 * installed cli-auth (0.2.0), which stores `{ idToken, refreshToken, uid, ..., token }`.
 * Retained as a transitional read fallback during the "4갈래→1수렴" migration.
 *
 * TODO(auth migration): once cli-auth v2 (canonical .json writer with `.token`)
 *   is fully rolled out, retire this legacy path.
 */
export const CREDENTIALS_FILE = path.join(os.homedir(), '.ist', 'credentials')

/** Env override for the IST session token (value MUST be an IST JWT). */
export const TOKEN_ENV_VAR = 'IST_SESSION_TOKEN'

/**
 * Credentials structure. Canonical fields per auth-credential-schema plus legacy
 * fields still present in extension-less files (all optional for tolerance).
 */
export interface Credentials {
  /** Firebase sub / canonical IST uid. */
  uid: string
  /** IST JWT — the single transport token. */
  token?: string
  username?: string
  apiUrl?: string
  savedAt?: number
  // --- legacy fields (extension-less credentials written by cli-auth 0.2.0) ---
  idToken?: string
  refreshToken?: string
  expiresAt?: number
}

/** Parse a single credentials file; undefined if missing/unreadable. */
function readCredentialFile(filePath: string): Credentials | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Credentials
  } catch {
    return undefined
  }
}

/**
 * Read credentials. Canonical `~/.ist/credentials.json` wins; the extension-less
 * legacy file is merged underneath (transitional) so callers see a single view.
 * @returns Credentials object or undefined if not logged in
 */
export function getCredentials(): Credentials | undefined {
  const canonical = readCredentialFile(CREDENTIALS_JSON_FILE)
  const legacy = readCredentialFile(CREDENTIALS_FILE)
  if (!canonical && !legacy) return undefined
  // Canonical fields take precedence over legacy.
  return { ...(legacy ?? {}), ...(canonical ?? {}) } as Credentials
}

/**
 * Get the IST session token (IST JWT) — the single transport token.
 *
 * Resolution order:
 *   1. env IST_SESSION_TOKEN override (must be an IST JWT)
 *   2. canonical ~/.ist/credentials.json `.token`
 *   3. legacy ~/.ist/credentials `.token` (transitional)
 *
 * @returns the IST JWT string, or undefined when not logged in / no token.
 */
export function getToken(): string | undefined {
  const envToken = process.env[TOKEN_ENV_VAR]
  if (envToken && envToken.trim().length > 0) return envToken.trim()

  const token = getCredentials()?.token
  return token && token.length > 0 ? token : undefined
}

/**
 * Get logged-in user ID (uid from credentials)
 *
 * @returns User ID string or undefined if not logged in
 * @example
 * const userId = getLoggedInUserId();
 * // Returns: "HCfFxTsLjETV7vZNETPYnaa5IRt2" or undefined
 */
export function getLoggedInUserId(): string | undefined {
  return getCredentials()?.uid
}

/**
 * Check if user is logged in
 */
export function isLoggedIn(): boolean {
  const credentials = getCredentials()
  if (!credentials) return false
  // Legacy files carry an explicit expiresAt; honor it with a 5-minute buffer.
  // Canonical .json has no expiry field (expiry lives in the JWT payload.exp);
  // presence of a token/uid is treated as logged-in in that case.
  if (typeof credentials.expiresAt === 'number') {
    return credentials.expiresAt > Date.now() + 5 * 60 * 1000
  }
  return Boolean(credentials.token || credentials.uid)
}
