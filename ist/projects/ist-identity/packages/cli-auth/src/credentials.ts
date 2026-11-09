/**
 * Credentials file management — the SINGLE writer of ~/.ist/credentials.json.
 *
 * Canonical schema (auth-credential-schema SSOT):
 *   { uid, token, username, apiUrl, savedAt }
 *
 * - `token` is the IST JWT — the ONLY transmit token. All readers consume it
 *   via `getProxyAuthToken()` (see token.ts).
 * - `uid` is the Firebase sub adopted as the canonical IST uid.
 * - No separate expiry field: expiry lives in the JWT payload.exp; authoritative
 *   verification is identity-api POST /api/auth/verify.
 * - PII (email/displayName/photoURL) is NOT stored — fetch at runtime if needed.
 *
 * `device`, `idp`, and `entitlement` are OPTIONAL cache fields kept only for
 * lossless round-trip. Per consolidation-lens, cli-auth v2 does NOT populate
 * them: device is audit metadata (not auth), and entitlement authority is
 * license-api (uid-keyed). They exist in the type so an external writer's data
 * survives a read/write cycle — v2 itself never sets them.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { execFileSync } from 'node:child_process';

/** External identity-provider link cache (no PII). Not populated by v2. */
export interface IdpLink {
  provider: string;
  sub?: string;
}

/** Device fingerprint — audit metadata only (NOT auth). Not populated by v2. */
export interface DeviceInfo {
  machineId: string;
  hostname?: string;
  platform?: string;
  username?: string;
}

/** Entitlement cache — authority is license-api (uid-keyed). Not populated by v2. */
export interface Entitlement {
  allowed?: boolean;
  plan?: string;
  /** Epoch ms this cache entry was written. */
  cachedAt?: number;
}

/**
 * Canonical IST credential schema (~/.ist/credentials.json).
 */
export interface Credentials {
  // --- canonical core (required) ---
  /** Canonical IST uid (= Firebase sub). */
  uid: string;
  /** IST JWT — the only transmit token. */
  token: string;
  username: string;
  apiUrl: string;
  /** Epoch ms the credentials were last saved. */
  savedAt: number;

  // --- optional cache fields (round-trip only; v2 never populates these) ---
  idp?: IdpLink;
  device?: DeviceInfo;
  entitlement?: Entitlement;
}

/**
 * Shape of a credentials file as it may exist on disk, including the legacy
 * v1.0.x `createdAt` (ISO string) field that v2 migrates to `savedAt`.
 */
type StoredCredentials = Partial<Credentials> & {
  /** @deprecated legacy v1.0.x field (ISO string). Migrated to `savedAt` on read. */
  createdAt?: string;
};

function getIstDir(): string {
  return join(homedir(), '.ist');
}

function getCredentialsPath(): string {
  return join(getIstDir(), 'credentials.json');
}

/**
 * Read stored credentials. Returns null if not logged in or invalid.
 *
 * Read-shim: a legacy file with `createdAt` (and no `savedAt`) is accepted and
 * normalized — `savedAt` is derived from `createdAt`. The legacy field is
 * dropped from the returned object; the next write emits canonical `savedAt`.
 */
export function readCredentials(): Credentials | null {
  const path = getCredentialsPath();
  if (!existsSync(path)) return null;

  let data: StoredCredentials;
  try {
    data = JSON.parse(readFileSync(path, 'utf-8')) as StoredCredentials;
  } catch {
    return null;
  }

  if (!data || !data.uid || !data.token || !data.username) return null;

  // Normalize savedAt: prefer explicit savedAt, else migrate from legacy createdAt.
  let savedAt = typeof data.savedAt === 'number' ? data.savedAt : NaN;
  if (Number.isNaN(savedAt) && typeof data.createdAt === 'string') {
    const parsed = Date.parse(data.createdAt);
    if (!Number.isNaN(parsed)) savedAt = parsed;
  }
  if (Number.isNaN(savedAt)) savedAt = 0;

  const creds: Credentials = {
    uid: data.uid,
    token: data.token,
    username: data.username,
    apiUrl: data.apiUrl || '',
    savedAt,
  };
  // Preserve optional cache fields (round-trip) without re-introducing createdAt.
  if (data.idp) creds.idp = data.idp;
  if (data.device) creds.device = data.device;
  if (data.entitlement) creds.entitlement = data.entitlement;

  return creds;
}

/**
 * Build the `icacls` argv that locks a file down to owner-only on Windows.
 * Kept as a pure, exported function so the win32 branch is unit-testable without
 * spawning icacls, and so this whole ACL concern can move to os-compat later
 * (a sibling worker is building os-compat; this package must not depend on it yet).
 *
 *   /inheritance:r        → remove ALL inherited ACEs (strips Users / Authenticated Users)
 *   /grant:r <user>:F     → replace the user's ACE with Full control (the only ACE left)
 *
 * Net effect: only the current user can read/write the credentials file.
 */
export function buildIcaclsArgs(filePath: string, username: string): string[] {
  return [filePath, '/inheritance:r', '/grant:r', `${username}:F`];
}

/**
 * Enforce owner-only permissions on a just-written file, cross-platform.
 *
 * - POSIX (Linux/mac): the `writeFileSync({ mode: 0o600 })` at write time is authoritative
 *   → this is a no-op (behavior unchanged, no regression).
 * - win32: NTFS ignores the POSIX 0o600 mode (silent no-op → broad access / security leak,
 *   owner-ruling #11), so we apply an explicit owner-only ACL via `icacls`.
 *
 * Fail-safe: if `icacls` fails we DO NOT throw — the credentials are already saved. But we
 * never leave it silently unprotected: a warning is logged so the exposure is visible.
 *
 * Isolated as one exported function to make a future os-compat refactor a drop-in swap.
 */
export function secureFilePermissions(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'win32') return; // posix: writeFileSync mode 0o600 already applied
  try {
    const username = userInfo().username;
    execFileSync('icacls', buildIcaclsArgs(filePath, username), { stdio: 'ignore' });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line no-console
    console.warn(
      `[cli-auth] WARNING: failed to apply owner-only ACL to ${filePath} on Windows; ` +
        `credentials were saved but their file permissions may be broader than intended: ${msg}`,
    );
  }
}

/**
 * Write credentials to ~/.ist/credentials.json (0600). v2 is the sole writer.
 * Always serializes the canonical schema (no legacy `createdAt`).
 *
 * The 0o600 mode is authoritative on POSIX; on win32 it is ignored by NTFS, so an explicit
 * owner-only ACL is applied afterward via `secureFilePermissions()` (owner-ruling #11).
 */
export function writeCredentials(creds: Credentials): void {
  const dir = getIstDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const path = getCredentialsPath();
  writeFileSync(path, JSON.stringify(creds, null, 2) + '\n', {
    mode: 0o600,
  });
  secureFilePermissions(path);
}

/** Clear stored credentials (logout). */
export function clearCredentials(): void {
  const path = getCredentialsPath();
  if (existsSync(path)) {
    unlinkSync(path);
  }
}
