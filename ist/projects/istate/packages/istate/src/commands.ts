/**
 * @ist/istate - CLI command handlers
 *
 * Host-neutral: the handler does not know which CLI embeds it. The program
 * name shown in usage messages is injected via `options.programName`
 * (default `'isesh state'`, kept for output compatibility with the existing
 * host).
 */

import { StateScope, StateScopeInput, normalizeScope } from './types';
import { readValuePath } from './scope-paths';
import {
  getState,
  setState,
  deleteState,
  listState,
  listStateWithValues,
  getCurrentSessionId,
  getStateWithFallback,
  lookupState,
  lookupStateWithFallback,
  type StateLookup,
} from './state';
import * as meta from './meta';
import { dropSession, renameSession } from './session-scope';

/** Default program name used in usage strings (output-compatible default). */
export const DEFAULT_PROGRAM_NAME = 'isesh state';

/** Output helpers */
function print(msg: string): void {
  console.log(msg);
}

function printError(msg: string): void {
  console.error(`Error: ${msg}`);
}

/**
 * Resolve the namespace id and the word used to label it in output.
 *
 * Precedence: --namespace, --profile (alias), IST_STATE_NAMESPACE,
 * IST_PROFILE, LOGSESSION_PROFILE. The label is `'profile'` when the id came
 * from a profile-named source, so existing output is unchanged.
 */
function resolveNamespace(options: {
  namespace?: string;
  profile?: string;
}): { id?: string; label: 'namespace' | 'profile' } {
  if (options.namespace) return { id: options.namespace, label: 'namespace' };
  if (options.profile) return { id: options.profile, label: 'profile' };
  if (process.env.IST_STATE_NAMESPACE) {
    return { id: process.env.IST_STATE_NAMESPACE, label: 'namespace' };
  }
  const legacy = process.env.IST_PROFILE || process.env.LOGSESSION_PROFILE;
  return { id: legacy || undefined, label: 'profile' };
}

/** Get scope ID based on scope type */
function getScopeId(
  scope: StateScope,
  options: { session?: string; profile?: string; namespace?: string }
): string | undefined {
  switch (scope) {
    case 'global':
      return undefined;
    case 'namespace':
      return resolveNamespace(options).id;
    case 'session':
      return options.session || getCurrentSessionId();
  }
}

/** Error shown when the namespace scope has no id (legacy wording for `profile`). */
function missingNamespaceError(rawScope: StateScopeInput | undefined): string {
  return rawScope === 'profile'
    ? 'Profile scope requires --profile option or IST_PROFILE env var'
    : 'Namespace scope requires --namespace option or IST_STATE_NAMESPACE env var';
}

/** Handle state command options */
export interface StateCommandOptions {
  session?: string;
  /** Namespace id (for the namespace scope). */
  namespace?: string;
  /** @deprecated Alias of `namespace` (still honoured; `namespace` wins). */
  profile?: string;
  /** Scope; `'profile'` is accepted as an alias of `'namespace'`. */
  scope?: StateScopeInput;
  /** Program name shown in usage messages. Default: `'isesh state'`. */
  programName?: string;
  /** Explicit intent flag required (with `reason`) to write to GLOBAL scope */
  allowGlobal?: boolean;
  /** Human reason required (with `allowGlobal`) to write to GLOBAL scope */
  reason?: string;
  verbose: boolean;
  /** get: fail-closed exit codes (0 found / 2 missing / 1 read-parse error) */
  strict?: boolean;
  /** get: one-line JSON output ({found,value} | {found:false,reason} | {found:false,error}); implies strict */
  json?: boolean;
  /** set: per-key TTL ("7d"|"12h"|"30m"|combos) -> meta.expiresAt */
  ttl?: string;
  /** set: mark key as a durable shared contract (never expires / gc'd) */
  durable?: boolean;
  /** list: show only expired (stale) keys */
  stale?: boolean;
  /** gc: only entries authored by the current session */
  mine?: boolean;
  /** gc: report only, change nothing */
  dryRun?: boolean;
  /** gc: hard-delete archived entries immediately (skip 30d retention) */
  purge?: boolean;
  /** gc: print a migration PLAN only (never mutates) */
  migrate?: boolean;
  /** drop/rename: override the durable-key / existing-target refusal */
  force?: boolean;
}

/**
 * Global-write intent gate.
 *
 * Writing to GLOBAL state is reserved for shared contract keys and requires
 * EXPLICIT intent: both `--allow-global` and `--reason "<why>"`. This prevents
 * per-session/handoff/EOD notes from polluting ~/.ist/state/global.json.
 *
 * Only gates WRITES to global scope (set). Reads/fallback, list, delete, and
 * default session/namespace writes are unaffected.
 *
 * @returns null if allowed; an error message string if the write must be refused.
 */
function checkGlobalWriteGate(
  scope: StateScope,
  options: StateCommandOptions
): string | null {
  if (scope !== 'global') return null;
  // A valid reason must be non-empty after trimming — a whitespace-only
  // --reason "   " is treated the same as a missing flag (M1).
  const hasValidReason = !!options.reason && options.reason.trim().length > 0;
  if (options.allowGlobal && hasValidReason) return null;
  return (
    'Refusing to write to GLOBAL state. Global is reserved for shared contract ' +
    'keys and requires explicit intent. Pass BOTH --allow-global and ' +
    '--reason "<why>". (Tip: default writes without --scope go to your own ' +
    'session state.)'
  );
}

/** Print the keys of one scope, honoring --stale / --verbose (meta summary). */
function printScopeKeys(
  scope: StateScope,
  scopeId: string | undefined,
  indent: string,
  options: StateCommandOptions
): number {
  const values = listStateWithValues(scope, scopeId);
  const metaStore = meta.loadMeta(scope, scopeId);
  const now = meta.nowDate();
  let keys = Object.keys(values);
  if (options.stale) {
    keys = keys.filter(k => meta.isExpired(metaStore[k], now));
  }
  for (const k of keys) {
    if (options.verbose) {
      const v = values[k];
      const strVal = typeof v === 'object' ? JSON.stringify(v) : String(v);
      print(`${indent}- ${k}: ${strVal}`);
      print(`${indent}    ${meta.summarize(metaStore[k], now)}`);
    } else {
      const stale = meta.isExpired(metaStore[k], now);
      print(`${indent}- ${k}${stale ? ' (stale)' : ''}`);
    }
  }
  return keys.length;
}

/** `get` exit codes in strict / json mode (the fail-closed contract). */
export const GET_EXIT = { FOUND: 0, ERROR: 1, MISSING: 2 } as const;

/** Format a value for plain `get` output (objects pretty-printed). */
function formatValue(val: unknown): string {
  return typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val);
}

/**
 * Print a strict lookup and return its exit code:
 * 0 = found (stdout = value), 2 = missing (stdout empty), 1 = read/parse error
 * (reason on stderr). With `json`, stdout is always one JSON line.
 */
function printLookup(r: StateLookup, json: boolean): number {
  if (r.status === 'error') {
    if (json) print(JSON.stringify({ found: false, error: r.error }));
    printError(r.error);
    return GET_EXIT.ERROR;
  }
  if (r.status === 'missing') {
    if (json) {
      print(JSON.stringify({ found: false, reason: r.reason, ...('value' in r ? { value: r.value } : {}) }));
    }
    return GET_EXIT.MISSING;
  }
  print(json ? JSON.stringify({ found: true, value: r.value }) : formatValue(r.value));
  return GET_EXIT.FOUND;
}

/** Handle `state gc` (and `gc --migrate` plan). Never reached via other paths. */
function handleGc(options: StateCommandOptions): number {
  const author = getCurrentSessionId();

  const requested = options.scope ? normalizeScope(options.scope) : undefined;

  // Namespace scope (if explicitly requested) requires an id.
  if (requested === 'namespace' && !getScopeId('namespace', options)) {
    printError(missingNamespaceError(options.scope));
    return 1;
  }

  // --migrate: print a PLAN only; never mutate (design §7).
  if (options.migrate) {
    const scope: StateScope = requested || 'global';
    const scopeId = getScopeId(scope, options);
    const plan = meta.migratePlan(scope, scopeId);
    print(`# Migration plan (DRY-RUN, no changes) — scope: ${scope}${scopeId ? `/${scopeId}` : ''}`);
    if (plan.length === 0) {
      print('  (nothing to migrate)');
    } else {
      for (const item of plan) {
        print(`  [${item.action}] ${item.key}: ${item.detail}`);
      }
    }
    print(`\n${plan.length} planned change(s). This command made NO changes; apply only with owner approval.`);
    return 0;
  }

  const report = meta.runGc({
    scope: requested,
    scopeId: requested ? getScopeId(requested, options) : undefined,
    mine: options.mine ? author : undefined,
    dryRun: options.dryRun,
    purge: options.purge,
  });

  print(report.dryRun ? '# gc DRY-RUN (no changes)' : '# gc');
  for (const w of report.warnings) print(`  ! ${w}`);

  const archived = report.actions.filter(a => a.stage === 'archive');
  const deleted = report.actions.filter(a => a.stage === 'hard-delete');
  if (archived.length === 0 && deleted.length === 0 && report.warnings.length === 0) {
    print('  (nothing to collect)');
  }
  for (const a of archived) {
    print(`  [archive] ${a.scope}${a.scopeId ? `/${a.scopeId}` : ''}:${a.key} ${a.detail}`);
  }
  for (const a of deleted) {
    print(`  [hard-delete] ${a.scope}${a.scopeId ? `/${a.scopeId}` : ''}:${a.key} (${a.detail})`);
  }
  print(`\n${archived.length} archived, ${deleted.length} hard-deleted${report.dryRun ? ' (planned)' : ''}.`);
  return 0;
}

/**
 * Handle `drop --session <id>` (whole session scope, archive-first).
 * Requires an EXPLICIT --session: never drops the implicit current session.
 */
function handleDrop(options: StateCommandOptions): number {
  const prog = options.programName || DEFAULT_PROGRAM_NAME;
  if (!options.session) {
    printError(`Usage: ${prog} drop --session <id> [--dry-run] [--force] (--session is required)`);
    return 1;
  }
  const r = dropSession(options.session, { dryRun: options.dryRun, force: options.force });
  if (!r.ok) {
    printError(r.error || 'drop failed');
    return 1;
  }
  const tag = r.dryRun ? ' (DRY-RUN, no changes)' : '';
  print(`${r.dryRun ? 'Would drop' : 'Dropped'} session '${r.info.id}'${tag}`);
  print(
    r.archivedTo
      ? `  [archive] ${r.info.keys.length} key(s) -> ${r.archivedTo}`
      : '  (no keys to archive)'
  );
  if (r.info.durableKeys.length > 0) {
    print(`  [force] durable key(s): ${r.info.durableKeys.join(', ')}`);
  }
  print(`  [remove] ${r.info.valuePath} (+ .meta.json)`);
  return 0;
}

/** Handle `rename --session <old> <new>` (value + meta move). */
function handleRename(newId: string | undefined, options: StateCommandOptions): number {
  const prog = options.programName || DEFAULT_PROGRAM_NAME;
  if (!options.session || !newId) {
    printError(`Usage: ${prog} rename --session <old> <new> [--dry-run] [--force] (--session is required)`);
    return 1;
  }
  const r = renameSession(options.session, newId, { dryRun: options.dryRun, force: options.force });
  if (!r.ok) {
    printError(r.error || 'rename failed');
    return 1;
  }
  const tag = r.dryRun ? ' (DRY-RUN, no changes)' : '';
  if (r.to.exists) {
    print(
      r.archivedTo
        ? `  [force] existing '${r.to.id}' state (${r.to.keys.length} key(s)) -> ${r.archivedTo}`
        : `  [force] existing '${r.to.id}' state (no keys) removed`
    );
  }
  print(
    `${r.dryRun ? 'Would rename' : 'Renamed'} session state '${r.from.id}' -> '${r.to.id}' ` +
      `(${r.from.keys.length} key(s))${tag}`
  );
  return 0;
}

/** Handle state commands */
export function handleState(
  subcommand: string | undefined,
  key: string | undefined,
  value: string | undefined,
  options: StateCommandOptions
): number {
  // gc has its own scope semantics (all-scopes by default) — handle first.
  if (subcommand === 'gc') {
    return handleGc(options);
  }
  // Whole-session-scope operations (no --scope semantics).
  if (subcommand === 'drop') return handleDrop(options);
  if (subcommand === 'rename') return handleRename(key, options);

  const prog = options.programName || DEFAULT_PROGRAM_NAME;
  const scope: StateScope = normalizeScope(options.scope || 'session');
  const scopeId = getScopeId(scope, options);
  // Label echoed in "(scope: …)" output: the scope word the caller used.
  const scopeLabel: string = options.scope || 'session';

  // Validate namespace scope requires a namespace id
  if (scope === 'namespace' && !scopeId) {
    printError(missingNamespaceError(options.scope));
    return 1;
  }

  switch (subcommand) {
    case 'get': {
      if (!key) {
        printError(`Usage: ${prog} get <key> [--scope <scope>]`);
        return 1;
      }

      if (options.strict || options.json) {
        return printLookup(
          options.scope
            ? lookupState(key, scope, scopeId)
            : lookupStateWithFallback(key, options.session, resolveNamespace(options).id),
          !!options.json
        );
      }

      // If no scope specified, use fallback (session -> namespace -> global)
      const val = options.scope
        ? getState(key, scope, scopeId)
        : getStateWithFallback(key, options.session, resolveNamespace(options).id);

      if (val === undefined) {
        print('(undefined)');
      } else if (typeof val === 'object') {
        print(JSON.stringify(val, null, 2));
      } else {
        print(String(val));
      }
      return 0;
    }

    case 'set': {
      if (!key || value === undefined) {
        printError(`Usage: ${prog} set <key> <value> [--scope <scope>]`);
        return 1;
      }
      // Global-write intent gate: refuse global writes without explicit intent.
      const gateError = checkGlobalWriteGate(scope, options);
      if (gateError) {
        printError(gateError);
        return 1;
      }
      // Validate --ttl up front so an invalid duration never writes the value.
      if (options.ttl !== undefined && meta.parseDuration(options.ttl) === null) {
        printError(`Invalid --ttl "${options.ttl}". Use <num>d|h|m (e.g. 7d, 12h, 30m).`);
        return 1;
      }
      // Self-heal any orphan meta for this scope before writing.
      meta.reconcile(scope, scopeId);
      // Try to parse as JSON, otherwise use as string
      let parsedValue: unknown;
      try {
        parsedValue = JSON.parse(value);
      } catch {
        parsedValue = value;
      }
      const result = setState(key, parsedValue, scope, scopeId);
      if (!result.success) {
        printError(result.error);
        return 1;
      }
      // Stamp sidecar metadata (createdAt/author + optional ttl/durable/reason).
      const metaError = meta.stampSetMeta(scope, scopeId, key, {
        author: getCurrentSessionId(),
        ttl: options.ttl,
        durable: options.durable,
        reason: options.reason,
      });
      if (metaError) {
        printError(metaError);
        return 1;
      }
      if (scope === 'global') {
        // Conservative audit: echo intent to stdout (no schema change to the
        // stored JSON, so shared contract-key consumers are never affected).
        const setBy = getCurrentSessionId();
        print(
          `Set ${key} = ${value} (scope: global) [reason: ${options.reason} | by: ${setBy}]`
        );
      } else {
        print(`Set ${key} = ${value} (scope: ${scopeLabel})`);
      }
      return 0;
    }

    case 'list': {
      // If --scope specified, show only that scope (filtered view)
      if (options.scope) {
        const shown = printScopeKeys(scope, scopeId, '', options);
        if (shown === 0) {
          print(options.stale ? `(no stale keys) [${scopeLabel}]` : `(empty) [${scopeLabel}]`);
        }
        return 0;
      }

      // Default: show ALL scopes with labels
      const scopes: Array<{ name: StateScope; id?: string; label: string }> = [
        { name: 'global', label: '[global]' },
        { name: 'session', id: options.session || getCurrentSessionId(), label: '[session]' },
      ];

      // Add namespace if available
      const ns = resolveNamespace(options);
      if (ns.id) {
        scopes.splice(1, 0, { name: 'namespace', id: ns.id, label: `[${ns.label}: ${ns.id}]` });
      }

      let hasAny = false;
      for (const s of scopes) {
        // Peek whether this scope has anything to show under current filters.
        const metaStore = meta.loadMeta(s.name, s.id);
        const now = meta.nowDate();
        const allKeys = listState(s.name, s.id);
        const visible = options.stale
          ? allKeys.filter(k => meta.isExpired(metaStore[k], now))
          : allKeys;
        if (visible.length > 0) {
          hasAny = true;
          print(s.label);
          printScopeKeys(s.name, s.id, '  ', options);
        }
      }

      if (!hasAny) {
        print(options.stale ? '(no stale keys)' : '(empty)');
      }
      return 0;
    }

    case 'delete': {
      if (!key) {
        printError(`Usage: ${prog} delete <key> [--scope <scope>]`);
        return 1;
      }
      const result = deleteState(key, scope, scopeId);
      if (!result.success) {
        printError(result.error);
        return 1;
      }
      // Delete-sync: remove the sidecar meta entry too (§6.4 invariant).
      meta.deleteMetaKey(scope, scopeId, key);
      print(`Deleted: ${key} (scope: ${scopeLabel})`);
      return 0;
    }

    case 'path': {
      // Effective path (namespace: canonical, else legacy fallback).
      print(readValuePath(scope, scopeId));
      return 0;
    }

    default:
      printError(
        `Usage: ${prog} <get|set|list|delete|path> [key] [value] [--scope <scope>]`
      );
      return 1;
  }
}
