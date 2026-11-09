/**
 * @ist/istate - State management
 * Manages session, namespace, and global state stored in ~/.ist/state/
 */

import { execSync } from 'child_process';
import { StateScope, StateScopeInput, Result, normalizeScope } from './types';
import { ok, err } from './result';
import { readValuePath, writeValuePath } from './scope-paths';
import { atomicWriteFile, readJsonObject, readJsonObjectStrict } from './atomic';
import { historyTarget, recordHistory } from './history';

/** Resolve the scope id (session defaults to the current session). */
function resolveId(scope: StateScope, scopeId?: string): string | undefined {
  return scope === 'session' ? scopeId || getCurrentSessionId() : scopeId;
}

/** Load state from file (namespace: canonical, else legacy fallback). */
function loadState(scopeInput: StateScopeInput, scopeId?: string): Record<string, unknown> {
  const scope = normalizeScope(scopeInput);
  try {
    return readJsonObject(readValuePath(scope, resolveId(scope, scopeId)));
  } catch {
    return {};
  }
}

/** Save state to file (atomic: temp write + rename; namespace: lazy migration first). */
function saveState(
  state: Record<string, unknown>,
  scopeInput: StateScopeInput,
  scopeId?: string
): void {
  const scope = normalizeScope(scopeInput);
  atomicWriteFile(
    writeValuePath(scope, resolveId(scope, scopeId)),
    JSON.stringify(state, null, 2) + '\n'
  );
}

/**
 * Legacy Linux fallback: derive the session name from the current tmux client (strips 'ist--').
 *
 * This is the `tmux display-message -p "#S"` path that owner ruling #1 supersedes with the
 * IST_SESSION_NAME env marker (the backend SSOT — see @ist/terminal-backend getCurrentSession).
 * It is retained ONLY as a byte-identical fallback for tmux sessions that predate / lack the
 * marker. It is inherently win32-safe: `$TMUX` is never set off-tmux (incl. all of Windows), so
 * this returns early there — no `if (win32)` branch needed in the consumer.
 */
function detectTmuxSessionName(): string | undefined {
  if (!process.env.TMUX) return undefined;
  try {
    const raw = execSync('tmux display-message -p "#S"', {
      encoding: 'utf-8',
      timeout: 2000,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    if (!raw) return undefined;
    // Strip the ist-- prefix used by our session naming convention
    return raw.startsWith('ist--') ? raw.slice(5) : raw;
  } catch {
    return undefined;
  }
}

/**
 * Get current session ID.
 *
 * SSOT order (owner ruling #1): the IST_SESSION_NAME env marker is PRIMARY — it is stamped into
 * every session's env by the terminal backend (ConPTY supervisor on win32; the marker is the
 * cross-platform replacement for tmux `#S`). LOGSESSION_NAME / UCL_SESSION_ID stay as compatible
 * aliases; `detectTmuxSessionName()` is the byte-identical Linux-only legacy fallback; 'default'
 * is the final resort. Kept SYNCHRONOUS (callers depend on it) and OS-branch-free.
 */
export function getCurrentSessionId(): string {
  return detectCurrentSessionId() || 'default';
}

/**
 * Same resolution chain as {@link getCurrentSessionId} but WITHOUT the final
 * `'default'` resort: returns `undefined` when no session can be detected
 * (no env marker and not inside tmux). Lets a CLI tell "inside a session"
 * apart from "outside any session" while staying id-identical inside one.
 */
export function detectCurrentSessionId(): string | undefined {
  return (
    process.env.IST_SESSION_NAME ||
    process.env.LOGSESSION_NAME ||
    process.env.UCL_SESSION_ID ||
    detectTmuxSessionName() ||
    undefined
  );
}

/**
 * Get the current namespace from the environment.
 *
 * Order: IST_STATE_NAMESPACE (neutral, preferred) -> IST_PROFILE ->
 * LOGSESSION_PROFILE (host-compat aliases). Undefined if none is set.
 */
export function getCurrentNamespace(): string | undefined {
  return (
    process.env.IST_STATE_NAMESPACE ||
    process.env.IST_PROFILE ||
    process.env.LOGSESSION_PROFILE ||
    undefined
  );
}

/** @deprecated Use {@link getCurrentNamespace}. */
export const getCurrentProfile: () => string | undefined = getCurrentNamespace;

/** Get state value */
export function getState(
  key: string,
  scope: StateScopeInput = 'session',
  scopeId?: string
): unknown {
  const state = loadState(scope, scopeId);
  return state[key];
}

/**
 * Strict (fail-closed) lookup outcome.
 *
 * - `found`   — key present with a non-empty value (not `null` / `""`).
 * - `missing` — nothing to return: `no-file` (state file absent, ENOENT),
 *               `no-key` (key absent), `empty` (value is `null` or `""`).
 * - `error`   — the state file exists but could not be read or is not a JSON
 *               object; callers must NOT treat this as "no value".
 */
export type StateLookup =
  | { status: 'found'; value: unknown }
  | { status: 'missing'; reason: 'no-file' | 'no-key' | 'empty'; value?: null | '' }
  | { status: 'error'; error: string };

/** Strict single-scope lookup (see {@link StateLookup}). Never throws. */
export function lookupState(
  key: string,
  scope: StateScopeInput = 'session',
  scopeId?: string
): StateLookup {
  let file: string;
  try {
    const s = normalizeScope(scope);
    file = readValuePath(s, resolveId(s, scopeId));
  } catch (e) {
    return { status: 'error', error: (e as Error).message };
  }
  const r = readJsonObjectStrict(file);
  if (r.kind === 'error') return { status: 'error', error: r.error };
  if (r.kind === 'missing') return { status: 'missing', reason: 'no-file' };
  if (!Object.prototype.hasOwnProperty.call(r.data, key)) {
    return { status: 'missing', reason: 'no-key' };
  }
  const value = r.data[key];
  if (value === null || value === '') return { status: 'missing', reason: 'empty', value };
  return { status: 'found', value };
}

/**
 * Strict lookup with the session -> namespace -> global fallback of
 * {@link getStateWithFallback}. Fail-closed: an `error` in any scope consulted
 * before a hit is returned as-is (never skipped as "not found").
 */
export function lookupStateWithFallback(
  key: string,
  sessionId?: string,
  namespace?: string
): StateLookup {
  const ns = namespace || getCurrentNamespace();
  const chain: Array<[StateScope, string | undefined]> = [
    ['session', sessionId || getCurrentSessionId()],
    ...(ns ? [['namespace', ns] as [StateScope, string]] : []),
    ['global', undefined],
  ];
  let last: StateLookup = { status: 'missing', reason: 'no-file' };
  for (const [scope, id] of chain) {
    const r = lookupState(key, scope, id);
    if (r.status !== 'missing') return r;
    last = r;
  }
  return last;
}

/**
 * Get state value with fallback through scopes
 * Checks: session -> namespace -> global
 */
export function getStateWithFallback(
  key: string,
  sessionId?: string,
  namespace?: string
): unknown {
  const sid = sessionId || getCurrentSessionId();
  const ns = namespace || getCurrentNamespace();

  // 1. Check session state
  const sessionValue = getState(key, 'session', sid);
  if (sessionValue !== undefined) return sessionValue;

  // 2. Check namespace state (if a namespace is set)
  if (ns) {
    const nsValue = getState(key, 'namespace', ns);
    if (nsValue !== undefined) return nsValue;
  }

  // 3. Check global state
  return getState(key, 'global');
}

/** Set state value */
export function setState(
  key: string,
  value: unknown,
  scope: StateScopeInput = 'session',
  scopeId?: string
): Result<void> {
  try {
    const state = loadState(scope, scopeId);
    const existed = Object.prototype.hasOwnProperty.call(state, key);
    const prev = state[key];
    state[key] = value;
    saveState(state, scope, scopeId);
    // History AFTER the write succeeded (never throws).
    recordHistory({
      op: 'set',
      ...historyTarget(scope, resolveId(normalizeScope(scope), scopeId)),
      key,
      ...(existed ? { from: prev } : {}),
      to: value,
    });
    return ok(undefined);
  } catch (e) {
    return err(e instanceof Error ? e.message : 'Unknown error');
  }
}

/** Delete state value */
export function deleteState(
  key: string,
  scope: StateScopeInput = 'session',
  scopeId?: string
): Result<void> {
  try {
    const state = loadState(scope, scopeId);
    if (!(key in state)) {
      return err(`Key not found: ${key}`);
    }
    const prev = state[key];
    delete state[key];
    saveState(state, scope, scopeId);
    recordHistory({
      op: 'unset',
      ...historyTarget(scope, resolveId(normalizeScope(scope), scopeId)),
      key,
      from: prev,
    });
    return ok(undefined);
  } catch (e) {
    return err(e instanceof Error ? e.message : 'Unknown error');
  }
}

/** List all state keys */
export function listState(
  scope: StateScopeInput = 'session',
  scopeId?: string
): string[] {
  const state = loadState(scope, scopeId);
  return Object.keys(state);
}

/** List state with values */
export function listStateWithValues(
  scope: StateScopeInput = 'session',
  scopeId?: string
): Record<string, unknown> {
  return loadState(scope, scopeId);
}

/** Clear all state */
export function clearState(
  scope: StateScopeInput = 'session',
  scopeId?: string
): Result<void> {
  try {
    const prev = loadState(scope, scopeId);
    saveState({}, scope, scopeId);
    const target = historyTarget(scope, resolveId(normalizeScope(scope), scopeId));
    for (const key of Object.keys(prev)) {
      recordHistory({ op: 'unset', ...target, key, from: prev[key], cause: 'clear' });
    }
    return ok(undefined);
  } catch (e) {
    return err(e instanceof Error ? e.message : 'Unknown error');
  }
}
