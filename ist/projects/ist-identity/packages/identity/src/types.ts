/**
 * Types for identity API.
 */

/** Optional logger for debug output. */
export interface Logger {
  debug(msg: string, ...args: unknown[]): void;
}

export interface IdentityConfig {
  /** Base URL of the identity API (e.g., https://id.ist.microwiseai.com) */
  baseUrl: string;
  /** Optional logger — if provided, debug logs are emitted for each API call. */
  logger?: Logger;
}

export interface RegisterResult {
  success: boolean;
  username?: string;
  error?: string;
}

export interface ChangeResult {
  success: boolean;
  oldUsername?: string;
  newUsername?: string;
  error?: string;
}

export interface LookupResult {
  found: boolean;
  uid?: string;
  username?: string;
  error?: string;
}
