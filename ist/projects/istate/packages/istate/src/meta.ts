/**
 * @ist/istate - Sidecar metadata + garbage collection (design §5/§6, B안).
 *
 * Each state value file `X.json` has a sidecar `X.meta.json` holding per-key
 * lifecycle metadata. The value file's schema/content is UNCHANGED, so every
 * existing consumer of `state get`/`state list` keeps working (they read only
 * the value file). Metadata is consulted by `set` (to stamp it), `list --stale`
 * / `list --verbose`, and `state gc`.
 *
 *   global.json              -> global.meta.json
 *   sessions/<name>.json     -> sessions/<name>.meta.json
 *   namespaces/<n>.json      -> namespaces/<n>.meta.json
 *   (legacy) profiles/<n>.json -> profiles/<n>.meta.json   (read fallback)
 *
 * Namespace sidecars follow the same legacy rule as the value file: read the
 * canonical file, else the legacy one; the first write lazily copies legacy ->
 * canonical (legacy is never deleted). See ./scope-paths.
 *
 * Archive (gc stage 1, archive-first): expired non-durable entries move to
 *   archive/<scope>/<id>.json (+ .meta.json)
 * and are hard-deleted (gc stage 2) only after ARCHIVE_RETENTION_DAYS. The
 * namespace archive lives in archive/namespace/, with archive/profile/ read as
 * its legacy fallback under the same rule.
 */

import * as fs from 'fs';
import * as path from 'path';
import { StateScope, StateScopeInput, normalizeScope } from './types';
import { effectivePath, getGlobalStatePath } from './paths';
import { atomicCopyIfAbsent, atomicWriteJson, readJsonObject } from './atomic';
import { historyTarget, recordHistory } from './history';
import {
  metaPathFromValue as metaPathFromValueImpl,
  readMetaPath,
  readValuePath,
  writeMetaPath,
  writeValuePath,
} from './scope-paths';
import { listNamespacesWithState } from './namespace-state';

/** Per-key lifecycle metadata (design §6.2). */
export interface MetaEntry {
  /** ISO8601 (UTC). Set once, on first write. */
  createdAt: string;
  /** Session name / env that authored the key. */
  author: string;
  /** ISO8601 (UTC) expiry, or null for no expiry. */
  expiresAt?: string | null;
  /** Durable shared contract — never expires, never gc'd. */
  durable?: boolean;
  /** Lifecycle state. */
  state: 'active' | 'expired' | 'archived';
  /** Reason for a GLOBAL write (persisted from the --reason gate flag). */
  reason?: string;
  /** ISO8601 (UTC) when archived (gc stage 1). */
  archivedAt?: string;
}

export type MetaStore = Record<string, MetaEntry>;

/** Archived entries older than this are eligible for hard-delete (gc stage 2). */
export const ARCHIVE_RETENTION_DAYS = 30;

const MS_PER_DAY = 86_400_000;

// ---------------------------------------------------------------------------
// Time (injectable for deterministic tests via IST_STATE_NOW)
// ---------------------------------------------------------------------------

/** Current time; overridable in tests with IST_STATE_NOW (ISO8601). */
export function nowDate(): Date {
  const override = process.env.IST_STATE_NOW;
  return override ? new Date(override) : new Date();
}

export function nowIso(): string {
  return nowDate().toISOString();
}

// ---------------------------------------------------------------------------
// Duration parsing ("7d", "12h", "30m", "1d12h30m")
// ---------------------------------------------------------------------------

/**
 * Parse a duration string of `<num><unit>` tokens (d=day, h=hour, m=minute).
 * Returns milliseconds, or null if the string is empty/invalid.
 */
export function parseDuration(input: string | undefined): number | null {
  if (!input) return null;
  const re = /(\d+)([dhm])/g;
  let total = 0;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    matched = true;
    const n = parseInt(m[1], 10);
    total +=
      m[2] === 'd' ? n * MS_PER_DAY : m[2] === 'h' ? n * 3_600_000 : n * 60_000;
  }
  // Reject stray characters so "7x" / "abc" are not silently accepted.
  const leftover = input.replace(/(\d+)([dhm])/g, '').trim();
  if (!matched || leftover !== '') return null;
  return total;
}

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the VALUE file path for a scope — the EFFECTIVE path a read uses
 * (namespace: canonical, else legacy `profiles/` fallback).
 */
export function valuePathFor(scope: StateScopeInput, scopeId?: string): string {
  return readValuePath(scope, scopeId);
}

/** Derive the sidecar meta path from a value path (X.json -> X.meta.json). */
export function metaPathFromValue(valuePath: string): string {
  return metaPathFromValueImpl(valuePath);
}

/** Resolve the META file path for a scope (effective read path, as above). */
export function metaPathFor(scope: StateScopeInput, scopeId?: string): string {
  return readMetaPath(scope, scopeId);
}

/** State root directory (derived from the global path for a single SSOT). */
function stateRoot(): string {
  return path.dirname(getGlobalStatePath());
}

function archiveIdFor(scope: StateScope, scopeId?: string): string {
  return scope === 'global' ? 'global' : scopeId || 'default';
}

/** Archive directory for a scope; namespace has a legacy (`profile`) twin. */
function archiveDir(scope: StateScope | 'profile'): string {
  return path.join(stateRoot(), 'archive', scope);
}

function canonicalArchiveValuePath(scope: StateScope, scopeId?: string): string {
  return path.join(archiveDir(scope), `${archiveIdFor(scope, scopeId)}.json`);
}

function legacyArchiveValuePath(scopeId?: string): string {
  return path.join(archiveDir('profile'), `${archiveIdFor('namespace', scopeId)}.json`);
}

/** Effective archive value path to READ. */
function archiveValuePath(scope: StateScope, scopeId?: string): string {
  const canonical = canonicalArchiveValuePath(scope, scopeId);
  return scope === 'namespace' ? effectivePath(canonical, legacyArchiveValuePath(scopeId)) : canonical;
}

/** Effective archive meta path to READ. */
function archiveMetaPath(scope: StateScope, scopeId?: string): string {
  const canonical = metaPathFromValue(canonicalArchiveValuePath(scope, scopeId));
  return scope === 'namespace'
    ? effectivePath(canonical, metaPathFromValue(legacyArchiveValuePath(scopeId)))
    : canonical;
}

/** Canonical archive value path to WRITE (namespace: lazy legacy copy first). */
function archiveWriteValuePath(scope: StateScope, scopeId?: string): string {
  const canonical = canonicalArchiveValuePath(scope, scopeId);
  if (scope === 'namespace') {
    const legacy = legacyArchiveValuePath(scopeId);
    atomicCopyIfAbsent(legacy, canonical);
    atomicCopyIfAbsent(metaPathFromValue(legacy), metaPathFromValue(canonical));
  }
  return canonical;
}

function archiveWriteMetaPath(scope: StateScope, scopeId?: string): string {
  return metaPathFromValue(archiveWriteValuePath(scope, scopeId));
}

// ---------------------------------------------------------------------------
// Meta load / save
// ---------------------------------------------------------------------------

export function loadMeta(scope: StateScopeInput, scopeId?: string): MetaStore {
  return readJsonObject(metaPathFor(scope, scopeId)) as MetaStore;
}

/** Save a scope's meta store (namespace: lazy legacy -> canonical copy first). */
export function saveMeta(scope: StateScopeInput, scopeId: string | undefined, store: MetaStore): void {
  atomicWriteJson(writeMetaPath(scope, scopeId), store);
}

// ---------------------------------------------------------------------------
// set-path: stamp metadata
// ---------------------------------------------------------------------------

export interface SetMetaInput {
  author: string;
  /** Raw --ttl string (e.g. "7d"); parsed here. */
  ttl?: string;
  durable?: boolean;
  reason?: string;
}

/**
 * Create/update the meta entry for a key that was just written.
 * - createdAt/author are set once (on first write) and preserved afterwards.
 * - --durable wins: durable=true and expiresAt is cleared (never expires).
 * - --ttl sets expiresAt = createdAt + ttl.
 * @returns null on success, or an error message (e.g. invalid --ttl).
 */
export function stampSetMeta(
  scope: StateScopeInput,
  scopeId: string | undefined,
  key: string,
  input: SetMetaInput
): string | null {
  let ttlMs: number | null = null;
  if (input.ttl !== undefined) {
    ttlMs = parseDuration(input.ttl);
    if (ttlMs === null) {
      return `Invalid --ttl "${input.ttl}". Use <num>d|h|m (e.g. 7d, 12h, 30m).`;
    }
  }

  const store = loadMeta(scope, scopeId);
  const existing = store[key];
  const createdAt = existing?.createdAt ?? nowIso();

  const entry: MetaEntry = {
    createdAt,
    author: existing?.author ?? input.author,
    state: 'active',
  };

  if (input.durable) {
    entry.durable = true;
    entry.expiresAt = null;
  } else {
    // Preserve durable flag only if it was never overridden.
    if (existing?.durable) entry.durable = true;
    if (ttlMs !== null) {
      entry.expiresAt = new Date(new Date(createdAt).getTime() + ttlMs).toISOString();
    } else if (existing?.expiresAt !== undefined) {
      entry.expiresAt = existing.expiresAt;
    }
  }

  if (input.reason !== undefined) entry.reason = input.reason;
  else if (existing?.reason !== undefined) entry.reason = existing.reason;

  store[key] = entry;
  saveMeta(scope, scopeId, store);
  return null;
}

/** Remove a key's meta (delete-sync). No-op if absent. */
export function deleteMetaKey(scope: StateScopeInput, scopeId: string | undefined, key: string): void {
  const store = loadMeta(scope, scopeId);
  if (key in store) {
    delete store[key];
    saveMeta(scope, scopeId, store);
  }
}

// ---------------------------------------------------------------------------
// Self-heal: remove orphan meta (meta key with no matching value key)
// ---------------------------------------------------------------------------

/**
 * Reconcile value/meta for a scope. Removes meta entries whose value key is
 * gone (orphan meta). The reverse (value without meta) is LEGACY and preserved
 * untouched (design §6.2/§6.4). Returns warning strings for removed orphans.
 */
export function reconcile(scope: StateScopeInput, scopeId?: string): string[] {
  const values = readJsonObject(valuePathFor(scope, scopeId));
  const meta = loadMeta(scope, scopeId);
  const warnings: string[] = [];
  let changed = false;
  for (const key of Object.keys(meta)) {
    if (!(key in values)) {
      warnings.push(`orphan meta removed: ${scope}${scopeId ? `/${scopeId}` : ''}:${key}`);
      delete meta[key];
      changed = true;
    }
  }
  if (changed) saveMeta(scope, scopeId, meta);
  return warnings;
}

// ---------------------------------------------------------------------------
// Expiry / display helpers
// ---------------------------------------------------------------------------

export function isExpired(entry: MetaEntry | undefined, now: Date): boolean {
  if (!entry) return false;
  if (entry.durable) return false;
  if (entry.state === 'expired') return true;
  if (entry.expiresAt) return new Date(entry.expiresAt) <= now;
  return false;
}

/** One-line meta summary for `list --verbose`. */
export function summarize(entry: MetaEntry | undefined, now: Date): string {
  if (!entry) return '(no meta — legacy)';
  const ageDays = Math.floor((now.getTime() - new Date(entry.createdAt).getTime()) / MS_PER_DAY);
  const parts = [`author=${entry.author}`, `age=${ageDays}d`, `state=${entry.state}`];
  if (entry.durable) parts.push('durable');
  if (entry.expiresAt) parts.push(`expires=${entry.expiresAt}${isExpired(entry, now) ? ' (EXPIRED)' : ''}`);
  if (entry.reason) parts.push(`reason="${entry.reason}"`);
  return parts.join(' ');
}

// ---------------------------------------------------------------------------
// Garbage collection (design §6.5)
// ---------------------------------------------------------------------------

export interface GcOptions {
  /** Restrict to one scope; otherwise all scopes. `'profile'` = `'namespace'`. */
  scope?: StateScopeInput;
  /** Explicit scope id (session name / namespace) when scope is set. */
  scopeId?: string;
  /** Only entries authored by this session (gc --mine). */
  mine?: string;
  /** Report only; change nothing. */
  dryRun?: boolean;
  /** Hard-delete archived entries immediately, ignoring the 30d window. */
  purge?: boolean;
}

export interface GcAction {
  stage: 'archive' | 'hard-delete';
  scope: StateScope;
  scopeId?: string;
  key: string;
  detail: string;
}

export interface GcReport {
  dryRun: boolean;
  actions: GcAction[];
  warnings: string[];
}

interface Target {
  scope: StateScope;
  scopeId?: string;
}

function listIds(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir)
      .filter(n => n.endsWith('.json') && !n.endsWith('.meta.json'))
      .map(n => n.replace(/\.json$/, ''));
  } catch {
    return [];
  }
}

/** All live value stores to scan for gc. */
function resolveTargets(opts: GcOptions): Target[] {
  if (opts.scope) {
    return [{ scope: normalizeScope(opts.scope), scopeId: opts.scopeId }];
  }
  const targets: Target[] = [{ scope: 'global' }];
  for (const id of listIds(path.join(stateRoot(), 'sessions'))) {
    targets.push({ scope: 'session', scopeId: id });
  }
  // Union of canonical namespaces/ and legacy profiles/ (de-duplicated).
  for (const id of listNamespacesWithState()) {
    targets.push({ scope: 'namespace', scopeId: id });
  }
  return targets;
}

/** Archive value stores to scan for hard-delete. */
function resolveArchiveTargets(opts: GcOptions): Target[] {
  const scopes: StateScope[] = opts.scope
    ? [normalizeScope(opts.scope)]
    : ['global', 'session', 'namespace'];
  const targets: Target[] = [];
  for (const scope of scopes) {
    // Namespace archives: canonical archive/namespace/ + legacy archive/profile/.
    const dirs = scope === 'namespace' ? [archiveDir(scope), archiveDir('profile')] : [archiveDir(scope)];
    if (!dirs.some(d => fs.existsSync(d))) continue;
    if (opts.scope && opts.scopeId) {
      targets.push({ scope, scopeId: opts.scopeId });
      continue;
    }
    const ids = new Set<string>();
    for (const d of dirs) for (const id of listIds(d)) ids.add(id);
    for (const id of [...ids].sort()) {
      targets.push({ scope, scopeId: scope === 'global' ? undefined : id });
    }
  }
  return targets;
}

/** Relative archive file label for messages (e.g. `archive/session/foo.json`). */
export function archiveLabel(scope: StateScope, scopeId?: string): string {
  return `archive/${scope}/${archiveIdFor(scope, scopeId)}.json`;
}

/**
 * Archive-first primitive shared by gc stage 1 and session-scope drop/rename:
 * merge `keys` of `values`/`meta` into the scope's archive store
 * (`archive/<scope>/<id>.json` + `.meta.json`), stamping `state: 'archived'` +
 * `archivedAt`. Archived entries are hard-deleted by gc stage 2 after
 * {@link ARCHIVE_RETENTION_DAYS} (or `gc --purge`). Does NOT modify the live
 * store — callers remove the keys/files afterwards.
 */
export function archiveEntries(
  scope: StateScope,
  scopeId: string | undefined,
  keys: string[],
  values: Record<string, unknown>,
  meta: MetaStore
): void {
  if (keys.length === 0) return;
  const aVals = readJsonObject(archiveValuePath(scope, scopeId));
  const aMeta = readJsonObject(archiveMetaPath(scope, scopeId)) as MetaStore;
  const stamp = nowIso();
  for (const key of keys) {
    aVals[key] = values[key];
    const entry: MetaEntry = {
      ...(meta[key] ?? { createdAt: stamp, author: 'unknown', state: 'active' }),
    };
    entry.state = 'archived';
    entry.archivedAt = stamp;
    aMeta[key] = entry;
  }
  atomicWriteJson(archiveWriteValuePath(scope, scopeId), aVals);
  atomicWriteJson(archiveWriteMetaPath(scope, scopeId), aMeta);
}

export function runGc(opts: GcOptions): GcReport {
  const now = nowDate();
  const report: GcReport = { dryRun: !!opts.dryRun, actions: [], warnings: [] };

  // ---- STAGE 1: archive-first (live stores) ----
  for (const t of resolveTargets(opts)) {
    report.warnings.push(...reconcile(t.scope, t.scopeId));
    const values = readJsonObject(valuePathFor(t.scope, t.scopeId));
    const meta = loadMeta(t.scope, t.scopeId);

    const toArchive: string[] = [];
    for (const key of Object.keys(values)) {
      const entry = meta[key];
      if (entry?.durable) continue; // never touch durable
      if (!isExpired(entry, now)) continue;
      if (opts.mine && entry?.author !== opts.mine) continue;
      toArchive.push(key);
    }

    for (const key of toArchive) {
      report.actions.push({
        stage: 'archive',
        scope: t.scope,
        scopeId: t.scopeId,
        key,
        detail: `-> ${archiveLabel(t.scope, t.scopeId)}`,
      });
    }

    if (!opts.dryRun && toArchive.length > 0) {
      archiveEntries(t.scope, t.scopeId, toArchive, values, meta);
      const removed = toArchive.map(key => ({
        key,
        from: values[key],
        // ttl: its --ttl expiresAt passed; gc: marked expired some other way.
        cause: (meta[key]?.expiresAt && new Date(meta[key]!.expiresAt!) <= now ? 'ttl' : 'gc') as
          | 'ttl'
          | 'gc',
      }));
      for (const key of toArchive) {
        delete values[key];
        delete meta[key];
      }
      atomicWriteJson(writeValuePath(t.scope, t.scopeId), values);
      saveMeta(t.scope, t.scopeId, meta);
      // History AFTER the live store was rewritten (never throws).
      const target = historyTarget(t.scope, t.scopeId);
      for (const r of removed) recordHistory({ op: 'unset', ...target, key: r.key, from: r.from, cause: r.cause });
    }
  }

  // ---- STAGE 2: hard-delete from archive (retention or --purge) ----
  const retentionMs = ARCHIVE_RETENTION_DAYS * MS_PER_DAY;
  for (const t of resolveArchiveTargets(opts)) {
    const aVals = readJsonObject(archiveValuePath(t.scope, t.scopeId));
    const aMeta = readJsonObject(archiveMetaPath(t.scope, t.scopeId)) as MetaStore;

    const toDelete: string[] = [];
    for (const key of Object.keys(aVals)) {
      const entry = aMeta[key];
      if (opts.mine && entry?.author !== opts.mine) continue;
      let eligible = !!opts.purge;
      if (!eligible && entry?.archivedAt) {
        eligible = now.getTime() - new Date(entry.archivedAt).getTime() >= retentionMs;
      }
      if (eligible) toDelete.push(key);
    }

    for (const key of toDelete) {
      report.actions.push({
        stage: 'hard-delete',
        scope: t.scope,
        scopeId: t.scopeId,
        key,
        detail: opts.purge ? 'purge (immediate)' : `retention ${ARCHIVE_RETENTION_DAYS}d elapsed`,
      });
    }

    if (!opts.dryRun && toDelete.length > 0) {
      for (const key of toDelete) {
        delete aVals[key];
        delete aMeta[key];
      }
      atomicWriteJson(archiveWriteValuePath(t.scope, t.scopeId), aVals);
      atomicWriteJson(archiveWriteMetaPath(t.scope, t.scopeId), aMeta);
    }
  }

  return report;
}

// ---------------------------------------------------------------------------
// Migration PLAN (dry-run only; never mutates — design §7)
// ---------------------------------------------------------------------------

/** The ~15 durable shared-contract keys (design §1.3) to flag durable. */
export const DURABLE_CONTRACT_KEYS: readonly string[] = [
  'default_cli',
  'pwd-guidance',
  'design-principle',
  'security-ssot-principle',
  'ist-identity-token-authority',
  'auth-token-contract',
  'consolidation-lens',
  'auth-credential-schema',
  'snapshot-version-contract',
  'snapshot-tier-access',
  'entitlement-contract',
  'dev-isolation-contract',
  'dev-rule-qa-cadence',
  'worker-recon-inline-path-convention',
  'snapshot-coherence-schema-contract',
];

export interface MigratePlanItem {
  key: string;
  action: 'backfill-createdAt' | 'mark-durable';
  detail: string;
}

/**
 * Build a migration plan for a scope WITHOUT mutating anything:
 *  - date-suffixed keys (…-YYYY-MM-DD) -> backfill createdAt from the suffix
 *  - known contract keys -> mark durable=true
 * Only keys lacking the corresponding meta are planned.
 */
export function migratePlan(scope: StateScopeInput = 'global', scopeId?: string): MigratePlanItem[] {
  const values = readJsonObject(valuePathFor(scope, scopeId));
  const meta = loadMeta(scope, scopeId);
  const plan: MigratePlanItem[] = [];
  const dateRe = /(\d{4}-\d{2}-\d{2})$/;

  for (const key of Object.keys(values)) {
    const entry = meta[key];
    const m = key.match(dateRe);
    if (m && !entry?.createdAt) {
      plan.push({
        key,
        action: 'backfill-createdAt',
        detail: `createdAt <- ${m[1]}T00:00:00Z (from key suffix)`,
      });
    }
    if (DURABLE_CONTRACT_KEYS.includes(key) && !entry?.durable) {
      plan.push({ key, action: 'mark-durable', detail: 'durable <- true (contract key)' });
    }
  }
  return plan;
}
