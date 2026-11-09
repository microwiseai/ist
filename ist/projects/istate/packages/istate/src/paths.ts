/**
 * @ist/istate - State path helpers (CANONICAL SSOT)
 *
 * The `~/.ist/state/*` path layout is istate's own domain; these helpers
 * are the canonical single source of truth for state paths and are part of the
 * public API (re-exported from index.ts). Higher-level packages delegate to
 * them rather than keeping their own copies.
 *
 * Layout:
 *   global.json
 *   sessions/<sessionId>.json
 *   namespaces/<namespace>.json   (canonical namespace store)
 *   profiles/<namespace>.json     (LEGACY namespace store — read fallback only)
 *
 * Namespace legacy rule (see ./namespace-store for the write side):
 *   - READ:  canonical file if present, else the legacy `profiles/` file if
 *            present, else the canonical path (which simply does not exist yet).
 *   - WRITE: lazily copies the legacy file into the canonical location first;
 *            the legacy file is never deleted.
 */

import * as fs from 'fs';
import * as os from 'os';
import { join } from 'path';

/** Base IST directory (~/.ist). */
export const IST_BASE = join(os.homedir(), '.ist');

/** State directory layout under ~/.ist/state. */
const STATE_ROOT = join(IST_BASE, 'state');
const STATE_GLOBAL = join(STATE_ROOT, 'global.json');
const STATE_NAMESPACES = join(STATE_ROOT, 'namespaces');
const STATE_LEGACY_PROFILES = join(STATE_ROOT, 'profiles');
const STATE_SESSIONS = join(STATE_ROOT, 'sessions');

/** Get the state root directory (~/.ist/state). */
export function getStateDir(): string {
  return STATE_ROOT;
}

/** Get the global state file path (~/.ist/state/global.json). */
export function getGlobalStatePath(): string {
  return STATE_GLOBAL;
}

/** Canonical namespace store directory (~/.ist/state/namespaces). */
export function getNamespacesDir(): string {
  return STATE_NAMESPACES;
}

/** Legacy namespace store directory (~/.ist/state/profiles). Read fallback only. */
export function getLegacyNamespacesDir(): string {
  return STATE_LEGACY_PROFILES;
}

/**
 * CANONICAL namespace state file path (~/.ist/state/namespaces/<n>.json).
 * This is where all new writes land. It does not consider the legacy layout;
 * use {@link resolveNamespaceStatePath} for "where is the data right now".
 */
export function getNamespaceStatePath(namespace: string): string {
  return join(STATE_NAMESPACES, `${namespace}.json`);
}

/** LEGACY namespace state file path (~/.ist/state/profiles/<n>.json). */
export function getLegacyNamespaceStatePath(namespace: string): string {
  return join(STATE_LEGACY_PROFILES, `${namespace}.json`);
}

/**
 * Pick the EFFECTIVE file between a canonical and a legacy candidate:
 * canonical if it exists, else legacy if it exists, else canonical.
 */
export function effectivePath(canonical: string, legacy: string): string {
  if (fs.existsSync(canonical)) return canonical;
  if (fs.existsSync(legacy)) return legacy;
  return canonical;
}

/**
 * EFFECTIVE namespace state file path — the file a read would use right now
 * (canonical, else legacy fallback, else canonical).
 */
export function resolveNamespaceStatePath(namespace: string): string {
  return effectivePath(
    getNamespaceStatePath(namespace),
    getLegacyNamespaceStatePath(namespace)
  );
}

/**
 * @deprecated Use {@link getNamespaceStatePath} (canonical write path) or
 * {@link resolveNamespaceStatePath} (effective read path).
 *
 * Returns the EFFECTIVE path (same as `resolveNamespaceStatePath`): existing
 * callers use it to locate the file that holds a profile's data, and before
 * lazy migration that data still lives in `profiles/<p>.json`. Returning the
 * canonical path instead would make such callers see an empty store.
 */
export function getProfileStatePath(profile: string): string {
  return resolveNamespaceStatePath(profile);
}

/** Get a session state file path (~/.ist/state/sessions/<sessionId>.json). */
export function getSessionStatePath(sessionId: string): string {
  return join(STATE_SESSIONS, `${sessionId}.json`);
}
