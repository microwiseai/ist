/**
 * @ist/istate - whole-session-scope operations: drop / rename.
 *
 * A session scope is the pair `sessions/<id>.json` + `sessions/<id>.meta.json`.
 * isesh no longer deletes/moves these files on session delete/rename
 * (state-decoupling §3.2) and does not call istate; the state stays until the
 * manager/user runs `istate drop` / `istate rename` directly.
 *
 *  - drop:   archive-first (reuses the gc archive: archive/session/<id>.json,
 *            hard-deleted by gc stage 2 after the retention window), then remove
 *            both live files. Durable keys refuse the drop unless `force`.
 *  - rename: move value + meta `<old>` -> `<new>`. Refuses when `<new>` already
 *            has state unless `force`, in which case `<new>`'s existing state is
 *            archived first (under `<new>`'s archive id) and then replaced.
 */

import * as fs from 'fs';
import { getSessionStatePath } from './paths';
import { readJsonObject } from './atomic';
import { archiveEntries, archiveLabel, metaPathFromValue, type MetaStore } from './meta';
import { recordHistory } from './history';

export interface SessionScopeInfo {
  id: string;
  valuePath: string;
  metaPath: string;
  /** True when the value or the meta file exists. */
  exists: boolean;
  keys: string[];
  durableKeys: string[];
}

export interface DropSessionOptions {
  dryRun?: boolean;
  force?: boolean;
}

export interface DropSessionResult {
  ok: boolean;
  dryRun: boolean;
  info: SessionScopeInfo;
  /** Archive file label (e.g. `archive/session/<id>.json`) when keys were (or would be) archived. */
  archivedTo?: string;
  /** Refusal / error message when ok=false. */
  error?: string;
}

export interface RenameSessionOptions {
  dryRun?: boolean;
  force?: boolean;
}

export interface RenameSessionResult {
  ok: boolean;
  dryRun: boolean;
  from: SessionScopeInfo;
  to: SessionScopeInfo;
  /** Set when `--force` archived the pre-existing `<new>` state. */
  archivedTo?: string;
  error?: string;
}

/** Validate a session id used as a file name. Returns an error string or null. */
export function validateSessionId(id: string | undefined): string | null {
  if (!id || id.trim() === '') return 'session id is required';
  if (id.includes('/') || id.includes('\\') || id === '.' || id === '..' || id.includes('\0')) {
    return `invalid session id '${id}'`;
  }
  return null;
}

/** Inspect a session scope (files, keys, durable keys). Never mutates. */
export function inspectSession(id: string): SessionScopeInfo {
  const valuePath = getSessionStatePath(id);
  const metaPath = metaPathFromValue(valuePath);
  const values = readJsonObject(valuePath);
  const meta = readJsonObject(metaPath) as MetaStore;
  const keys = Object.keys(values);
  return {
    id,
    valuePath,
    metaPath,
    exists: fs.existsSync(valuePath) || fs.existsSync(metaPath),
    keys,
    durableKeys: keys.filter(k => meta[k]?.durable === true),
  };
}

function unlinkIfExists(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

/** Archive every key of a session scope, then remove both live files. */
function archiveAndRemove(info: SessionScopeInfo): string | undefined {
  const values = readJsonObject(info.valuePath);
  const meta = readJsonObject(info.metaPath) as MetaStore;
  const keys = Object.keys(values);
  archiveEntries('session', info.id, keys, values, meta);
  unlinkIfExists(info.valuePath);
  unlinkIfExists(info.metaPath);
  return keys.length > 0 ? archiveLabel('session', info.id) : undefined;
}

/** Drop a whole session scope (archive-first). */
export function dropSession(id: string, opts: DropSessionOptions = {}): DropSessionResult {
  const dryRun = !!opts.dryRun;
  const idError = validateSessionId(id);
  const info = inspectSession(idError ? '_' : id);
  if (idError) return { ok: false, dryRun, info, error: idError };
  if (!info.exists) {
    return { ok: false, dryRun, info, error: `no state for session '${id}'` };
  }
  if (info.durableKeys.length > 0 && !opts.force) {
    return {
      ok: false,
      dryRun,
      info,
      error:
        `session '${id}' has durable key(s): ${info.durableKeys.join(', ')}. ` +
        'Refusing to drop; pass --force to drop (and archive) them anyway.',
    };
  }
  const archivedTo = info.keys.length > 0 ? archiveLabel('session', id) : undefined;
  if (!dryRun) {
    archiveAndRemove(info);
    recordHistory({ op: 'drop', scope: 'session', id });
  }
  return { ok: true, dryRun, info, archivedTo };
}

/** Rename a session scope (value + meta). */
export function renameSession(
  oldId: string,
  newId: string,
  opts: RenameSessionOptions = {}
): RenameSessionResult {
  const dryRun = !!opts.dryRun;
  const err = validateSessionId(oldId) ?? validateSessionId(newId);
  const from = inspectSession(validateSessionId(oldId) ? '_' : oldId);
  const to = inspectSession(validateSessionId(newId) ? '_' : newId);
  const fail = (error: string): RenameSessionResult => ({ ok: false, dryRun, from, to, error });
  if (err) return fail(err);
  if (oldId === newId) return fail('old and new session ids are the same');
  if (!from.exists) return fail(`no state for session '${oldId}'`);

  let archivedTo: string | undefined;
  if (to.exists) {
    if (!opts.force) {
      return fail(
        `session '${newId}' already has state (${to.keys.length} key(s)). ` +
          'Refusing to overwrite; pass --force to archive it and replace.'
      );
    }
    archivedTo = to.keys.length > 0 ? archiveLabel('session', newId) : undefined;
  }

  if (!dryRun) {
    if (to.exists) {
      archiveAndRemove(to);
      // --force replaced an existing target: its state was dropped (archived).
      recordHistory({ op: 'drop', scope: 'session', id: newId });
    }
    // Same directory -> rename(2) is atomic per file. Missing halves are skipped.
    if (fs.existsSync(from.valuePath)) fs.renameSync(from.valuePath, to.valuePath);
    if (fs.existsSync(from.metaPath)) fs.renameSync(from.metaPath, to.metaPath);
    recordHistory({ op: 'rename', scope: 'session', id: oldId, newId });
  }
  return { ok: true, dryRun, from, to, archivedTo };
}
