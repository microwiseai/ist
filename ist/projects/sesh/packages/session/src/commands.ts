/**
 * @ist/sesh-session - CLI command handlers
 */

import * as fs from 'fs';
import * as path from 'path';
import { CliType } from '@ist/sesh-core';
import { FileSystemRegistry, AdapterRegistry } from '@ist/loggable-core';
import type { Profile } from '@ist/loggable-core';

import {
  createSession,
  listSessions,
  getSession,
  setSessionField,
  deleteSession,
  archiveSession,
  sessionExists,
  saveSession,
  renameSession,
  type DeleteSessionResult,
} from './session';
import {
  defaultLayout,
  planPrune,
  executePrune,
  restorePrune,
  listBatches,
  parseAge,
  MANAGER_RULE,
  PROTECT_LABEL,
  isManager,
  PROFILE_SOURCES,
  type PruneLayout,
  type PrunePlan,
  type ProtectReason,
} from './prune';
import { startSession, isTmuxSessionRunning, getRunningSessionNames, passthrough } from './logsession';
import { parseEnvPairs, filterEnvVars } from './env-hygiene';
import { checkCliAvailability } from './cli-availability';

/**
 * EPIPE guard: when stdout is closed early by the reader (`isesh list | head`), Node emits an
 * unhandled 'error' event on process.stdout and crashes with a stack trace. A closed pipe means
 * the consumer has everything it wants, so exit quietly (0) instead. Installed once, lazily, on
 * first print. Other stdout errors are re-thrown unchanged.
 */
const epipeGuarded = new WeakSet<NodeJS.WriteStream>();
export function installEpipeGuard(stream: NodeJS.WriteStream = process.stdout): void {
  if (epipeGuarded.has(stream)) return;
  epipeGuarded.add(stream);
  stream.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EPIPE') {
      process.exit(0);
      return;
    }
    throw e;
  });
}

/** Output helpers */
function print(msg: string): void {
  installEpipeGuard();
  console.log(msg);
}

function printError(msg: string): void {
  console.error(`Error: ${msg}`);
}

/**
 * Canonical install instructions per AI CLI, keyed by adapter type.
 *
 * The adapter interface (@ist/adapters-core) only carries the runtime `command`
 * (binary name), not how to obtain it, so the install string cannot be derived
 * from the registry alone and is maintained here. Each entry is cross-checked
 * against the corresponding adapter's canonical package/binary:
 *   - claude → binary `claude`        → npm @anthropic-ai/claude-code
 *   - codex  → binary `codex`         → npm @openai/codex
 *   - gemini → binary `gemini`        → npm @google/gemini-cli
 *                                       (github.com/google-gemini/gemini-cli)
 *   - cursor → binary `cursor-agent`  → curl installer (not published to npm)
 *
 * Unknown/newly-registered types fall back to a generic hint via
 * {@link getInstallHint}, so the "No AI CLI found" guidance never silently
 * omits a type returned by AdapterRegistry.listTypes().
 */
const CLI_INSTALL_HINTS: Record<string, string> = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  gemini: 'npm install -g @google/gemini-cli',
  cursor: 'curl https://cursor.com/install -fsS | bash',
};

/** Install hint for an adapter type, with a generic fallback for unknown types. */
function getInstallHint(type: string): string {
  return (
    CLI_INSTALL_HINTS[type] ||
    `see the ${type} CLI documentation for install instructions`
  );
}

/** Handle session create command */
export function handleCreate(
  name: string | undefined,
  options: { profile?: string; workspace?: string; cli?: string; from?: string }
): number {
  if (!name) {
    printError(
      'Usage: isesh create <name> [--profile <p>] [--workspace <w>] [--cli <c>] [--from <session>]'
    );
    return 1;
  }

  const result = createSession(name, options);
  if (!result.success) {
    printError(result.error);
    return 1;
  }

  const config = result.data;
  print(`Created session: ${name}`);
  if (config.profile) print(`  Profile: ${config.profile}`);
  if (config.workspace) print(`  Workspace: ${config.workspace}`);
  if (config.cli) print(`  CLI: ${config.cli}`);

  return 0;
}

/** Handle session start command */
export async function handleStart(
  name: string | undefined,
  options: { detach: boolean; cli?: CliType; profile?: string; workspace?: string; envVar?: string[] }
): Promise<number> {
  if (!name) {
    printError('Usage: isesh start <name> [--detach] [-p profile] [-w workspace]');
    return 1;
  }

  let session = getSession(name);
  let isNewSession = false;

  if (!session) {
    // Auto-create session config in ~/.ist/logs/{name}/config.json
    session = {
      name,
      profile: options.profile,
      workspace: options.workspace || process.cwd(),
      cli: options.cli,
    };

    const saveResult = saveSession(session);
    if (!saveResult.success) {
      printError(`Failed to create session config: ${saveResult.error}`);
      return 1;
    }
    isNewSession = true;
  } else {
    // Merge provided options into existing session config
    let updated = false;
    if (options.profile && session.profile !== options.profile) {
      session.profile = options.profile;
      updated = true;
    }
    if (options.cli && session.cli !== options.cli) {
      session.cli = options.cli;
      updated = true;
    }
    if (options.workspace && session.workspace !== options.workspace) {
      session.workspace = options.workspace;
      updated = true;
    }
    if (updated) {
      const saveResult = saveSession(session);
      if (!saveResult.success) {
        printError(`Failed to update session config: ${saveResult.error}`);
        return 1;
      }
    }
  }

  // Roll back an AUTO-CREATED session config on any subsequent failure. Without this,
  // a missing prerequisite (workspace / AI CLI / tmux) or a failed launch leaves a
  // "classified but never launched" orphan config (e.g. profile=my-manager with the
  // system prompt never delivered). Only newly-created configs are removed; an existing
  // session being re-started is never deleted.
  const rollbackNewSession = (): void => {
    if (isNewSession) {
      deleteSession(name);
      // Tell the user the just-created config was removed (rollback is otherwise
      // silent). stderr, matching printError's channel but without its "Error: "
      // prefix so the exact "Warning: ..." wording is preserved.
      console.error(`Warning: Session start failed — rolled back newly created session profile "${name}".`);
    }
  };

  // Check if workspace exists
  if (session.workspace && !fs.existsSync(session.workspace)) {
    printError(`Workspace does not exist: ${session.workspace}`);
    printError('');
    printError('To fix this, update the workspace path:');
    printError(`  isesh set ${name} workspace /path/to/new/workspace`);
    rollbackNewSession();
    return 1;
  }

  // Determine CLI type (option > session config > 'claude')
  const defaultCli: CliType = 'claude';
  let cliType: CliType;

  if (options.cli) {
    // Explicit CLI option takes priority
    cliType = options.cli;
  } else if (session.cli) {
    // Session config CLI
    cliType = session.cli;
  } else {
    cliType = defaultCli;
  }

  // Check if the chosen CLI binary is actually available. Ask the adapter which executable it
  // launches (resolveLaunchPrefix → resolveExecutable → command), so an adapter-resolved install
  // path (e.g. agy's %LOCALAPPDATA% fallback on win32) passes even when the bare name is not on
  // PATH. Messages name the executable actually checked. See cli-availability.ts.
  const checkCli = (type: string) => checkCliAvailability(AdapterRegistry.tryGet(type), type);
  const primary = checkCli(cliType);
  const cliCommand = primary.checked;
  const isCliAvailable = (type: string): boolean => (type === cliType ? primary.ok : checkCli(type).ok);
  const getCliCommand = (type: string): string => checkCli(type).checked;

  if (!isCliAvailable(cliType)) {
    // If user explicitly specified --cli, don't fallback - error immediately
    if (options.cli) {
      printError(`CLI '${cliType}' (binary: '${cliCommand}') is not installed or not in PATH.`);
      printError('');
      printError('Install it and ensure it is available in your PATH, then try again.');
      rollbackNewSession();
      return 1;
    }

    // Auto-fallback: try other CLIs in order
    const fallbackOrder = AdapterRegistry.listTypes();
    let foundCli: string | null = null;

    for (const candidate of fallbackOrder) {
      if (candidate === cliType) continue;
      if (isCliAvailable(candidate)) {
        foundCli = candidate;
        break;
      }
    }

    if (foundCli) {
      print(`\u26a0\ufe0f  CLI '${cliType}' (binary: '${cliCommand}') not found. Falling back to '${foundCli}'.`);
      cliType = foundCli as CliType;
    } else {
      printError(`No AI CLI found. Tried: ${fallbackOrder.map(k => `${k} (${getCliCommand(k)})`).join(', ')}`);
      printError('');
      printError('Install at least one of the following:');
      // Print an install hint for every registered adapter type so this stays
      // in sync with AdapterRegistry.listTypes() (no per-CLI copy-paste drift).
      for (const type of fallbackOrder) {
        const cmd = getCliCommand(type);
        const hint = getInstallHint(type);
        printError(`  ${type} (${cmd}): ${hint}`);
      }
      rollbackNewSession();
      return 1;
    }
  }

  if (isNewSession) {
    print(`Created and starting session: ${name}`);
  } else {
    print(`Starting session: ${name}`);
  }
  if (session.profile) print(`  Profile: ${session.profile}`);
  if (session.workspace) print(`  Workspace: ${session.workspace}`);
  if (cliType !== 'claude') {
    print(`  CLI: ${cliType}`);
  }
  print('');

  // Mechanism-A env injection: parse `--env-var KEY=VAL` → thin hygiene-deny → session-local -e.
  // Not a security boundary (see REPORT-phase5a-*): a minimal self-foot/intent-clarity filter only.
  // Every drop is reported to stderr (no silent caps). Reserved-name/malformed drops do NOT abort
  // the launch — the session still starts without those keys.
  let acceptedEnvVars: Record<string, string> | undefined;
  if (options.envVar?.length) {
    const { pairs, errors } = parseEnvPairs(options.envVar);
    for (const bad of errors) {
      console.error(`  [drop]  ${bad}  (not KEY=VAL)`);
    }
    const { accepted, verdicts } = filterEnvVars(pairs);
    for (const v of verdicts) {
      if (v.decision === 'allow') {
        console.error(`  [env]   ${v.key}`);
      } else {
        console.error(`  [drop]  ${v.key}  (${v.reason})`);
      }
    }
    if (Object.keys(accepted).length > 0) {
      acceptedEnvVars = accepted;
      print(`  Env vars: ${Object.keys(accepted).join(', ')}`);
    }
  }

  let exitCode: number;
  try {
    exitCode = await startSession(session, {
      detach: options.detach,
      cli: cliType,
      envVars: acceptedEnvVars,
    });
  } catch (error) {
    // Defensive: startSession catches launch failures and returns a non-zero code
    // rather than throwing, but guard against unexpected throws so a new session is
    // still rolled back (error message preserved — never silent).
    printError(error instanceof Error ? error.message : String(error));
    rollbackNewSession();
    return 1;
  }

  // A failed launch (e.g. tmux not installed → startSession returns 1) must not leave
  // a freshly-created session config behind. Existing sessions are left intact.
  if (exitCode !== 0) {
    rollbackNewSession();
  }
  return exitCode;
}

/** Session list item for JSON output */
interface SessionListItem {
  name: string;
  profile?: string;
  workspace?: string;
  status: 'running' | 'stopped' | 'archived';
  cli?: string;
}

/** Options for {@link handleList}. */
export interface ListOptions {
  profile?: string;
  json?: boolean;
  /** Show every session (stopped + archived too). Default output is running-only. */
  all?: boolean;
  /**
   * Deprecated: running-only is now the default. Kept so `isesh list -r` keeps working; it is a
   * no-op for text output. For `--json` it still selects running-only (see below).
   */
  running?: boolean;
  job?: string;
}

type ListStatus = SessionListItem['status'];

/**
 * Resolve the effective "running-only" filter.
 *
 * Text output: running-only unless `--all` (itda-style default).
 * JSON output: machine contract kept stable — full list unless `--running` is passed explicitly,
 * so existing `isesh list --json` consumers that expect stopped/archived entries do not break.
 * `--all` always wins.
 */
export function resolveRunningOnly(options: ListOptions): boolean {
  if (options.all) return false;
  if (options.json) return !!options.running;
  return true;
}

/** Handle session list command */
export async function handleList(options: ListOptions): Promise<number> {
  // Load each config once (was re-read 2-3x per session across filters/status/print).
  let entries = listSessions().map((name) => ({ name, cfg: getSession(name) }));

  // Filter by job type if specified
  if (options.job) {
    const registry = new FileSystemRegistry();
    entries = entries.filter(({ cfg }) => {
      if (!cfg?.profile) return false;
      try {
        const profile: Profile | null = registry.loadProfile(cfg.profile);
        return profile?.job === options.job;
      } catch {
        return false;
      }
    });
  }

  // Filter by profile if specified
  if (options.profile) {
    entries = entries.filter(({ cfg }) => cfg?.profile === options.profile);
  }

  // Resolve status once per session. One batched backend query; per-session fallback only if the
  // backend could not be listed.
  const liveSet = await getRunningSessionNames();
  const statusOf = async (name: string, archived: boolean | undefined): Promise<ListStatus> => {
    if (archived) return 'archived';
    const live = liveSet ? liveSet.has(name) : await isTmuxSessionRunning(name);
    return live ? 'running' : 'stopped';
  };
  const withStatus: Array<{ name: string; cfg: ReturnType<typeof getSession>; status: ListStatus }> = [];
  for (const e of entries) {
    withStatus.push({ ...e, status: await statusOf(e.name, e.cfg?.archived) });
  }

  const runningOnly = resolveRunningOnly(options);
  const shown = runningOnly ? withStatus.filter((e) => e.status === 'running') : withStatus;
  const hidden = withStatus.length - shown.length;

  // JSON output mode (schema unchanged)
  if (options.json) {
    const items: SessionListItem[] = shown.map(({ name, cfg, status }) => ({
      name,
      profile: cfg?.profile,
      workspace: cfg?.workspace,
      status,
      cli: cfg?.cli,
    }));
    print(JSON.stringify(items, null, 2));
    return 0;
  }

  // Text output mode
  if (shown.length === 0) {
    if (runningOnly) {
      print(options.profile ? `(no running sessions with profile '${options.profile}')` : '(no running sessions)');
    } else if (options.profile) {
      print(`(no sessions with profile '${options.profile}')`);
    } else {
      print('(no sessions)');
    }
  }

  const STATUS_LABEL: Record<ListStatus, string> = {
    archived: '\x1b[33m[archived]\x1b[0m',
    running: '\x1b[32m[running]\x1b[0m',
    stopped: '\x1b[90m[stopped]\x1b[0m',
  };

  for (const { name, cfg, status } of shown) {
    let line = `- ${name}`;
    if (cfg?.profile) line += ` (${cfg.profile})`;
    line += ` ${STATUS_LABEL[status]}`;

    if (cfg?.workspace) {
      // Shorten workspace path
      const shortPath = cfg.workspace
        .replace(/^\/home\/[^/]+\//, '~/')
        .replace(/^(.{50}).*$/, '$1...');
      line += `\n    ${shortPath}`;
    }
    print(line);
  }

  // Hint goes to stderr so `isesh list | wc -l` / scripts see only session lines.
  if (runningOnly && hidden > 0) {
    console.error(`(${hidden} stopped/archived hidden — use -a to show all)`);
  }

  return 0;
}

/** Handle session show command */
export function handleShow(name: string | undefined): number {
  if (!name) {
    printError('Usage: isesh show <name>');
    return 1;
  }

  const session = getSession(name);
  if (!session) {
    printError(`Session not found: ${name}`);
    return 1;
  }

  print(JSON.stringify(session, null, 2));
  return 0;
}

/** Handle session set command */
export function handleSet(
  name: string | undefined,
  key: string | undefined,
  value: string | undefined
): number {
  if (!name || !key) {
    printError('Usage: isesh set <name> <key> <value>');
    return 1;
  }

  if (!sessionExists(name)) {
    printError(`Session not found: ${name}`);
    return 1;
  }

  const result = setSessionField(name, key, value || '');
  if (!result.success) {
    printError(result.error);
    return 1;
  }

  print(`Set ${key} = ${value || ''}`);
  return 0;
}

/** Human summary of what deleteSession removed. */
function describeDeleted(deleted: DeleteSessionResult): string {
  const parts: string[] = ['config'];
  if (deleted.prompts) parts.push('prompts');
  if (deleted.logs) parts.push('logs');
  if (deleted.activeFile) parts.push('active-file');
  return parts.join(', ');
}

/** Handle session delete command. Refuses to delete a running session. */
export async function handleDelete(
  name: string | undefined,
  options: { all?: boolean; configOnly?: boolean } = {}
): Promise<number> {
  if (!name) {
    printError('Usage: isesh delete <name> [--all] [--config-only]');
    return 1;
  }

  if (await isTmuxSessionRunning(name)) {
    printError(`Session '${name}' is running. Stop it first: isesh stop ${name}`);
    return 1;
  }

  const result = deleteSession(name, options);
  if (!result.success) {
    printError(result.error);
    return 1;
  }

  print(`Deleted session: ${name}`);
  print(`  Cleaned: ${describeDeleted(result.data)}`);
  return 0;
}

/** Convert glob pattern to regex */
function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')  // Escape special chars
    .replace(/\*/g, '.*')                    // * -> .*
    .replace(/\?/g, '.');                    // ? -> .
  return new RegExp(`^${escaped}$`);
}

/** Handle session delete with pattern. Running sessions are skipped, never deleted. */
export async function handleDeletePattern(
  pattern: string,
  options: { all?: boolean; configOnly?: boolean; dryRun?: boolean } = {}
): Promise<number> {
  const sessions = listSessions();
  const regex = globToRegex(pattern);
  const matches = sessions.filter(s => regex.test(s));

  if (matches.length === 0) {
    print(`No sessions matching pattern: ${pattern}`);
    return 0;
  }

  const liveSet = await getRunningSessionNames();
  const isLive = async (s: string) => (liveSet ? liveSet.has(s) : await isTmuxSessionRunning(s));
  const running: string[] = [];
  const targets: string[] = [];
  for (const s of matches) (await isLive(s) ? running : targets).push(s);

  // Dry run mode
  if (options.dryRun) {
    print(`Sessions matching '${pattern}' (${targets.length}):`);
    targets.forEach(s => print(`  - ${s}`));
    if (running.length > 0) {
      print(`Skipped (running, ${running.length}):`);
      running.forEach(s => print(`  - ${s}`));
    }
    print('');
    print('Run without --dry-run to delete.');
    return 0;
  }

  // Delete each matching session
  print(`Deleting ${targets.length} sessions matching '${pattern}'...`);
  let successCount = 0;
  let errorCount = 0;

  for (const name of running) {
    print(`  - ${name}: skipped (running)`);
  }
  for (const name of targets) {
    const result = deleteSession(name, options);
    if (result.success) {
      print(`  ✓ ${name} (${describeDeleted(result.data)})`);
      successCount++;
    } else {
      print(`  ✗ ${name}: ${result.error}`);
      errorCount++;
    }
  }

  print('');
  print(`Done: ${successCount} deleted, ${errorCount} failed, ${running.length} skipped (running)`);
  return errorCount > 0 ? 1 : 0;
}

/** Handle session archive command */
export function handleArchive(name: string | undefined): number {
  if (!name) {
    printError('Usage: isesh archive <name>');
    return 1;
  }

  const result = archiveSession(name);
  if (!result.success) {
    printError(result.error);
    return 1;
  }

  print(`Archived session: ${name}`);
  print('');
  print('To create a new session from this archive:');
  print(`   isesh create <new-name> --from ${name}`);

  return 0;
}

/** Handle passthrough to loggable */
export async function handlePassthrough(args: string[]): Promise<number> {
  return passthrough(args);
}

/** Handle session rename command */
export async function handleRename(
  oldName: string | undefined,
  newName: string | undefined
): Promise<number> {
  if (!oldName || !newName) {
    printError('Usage: isesh rename <old-name> <new-name>');
    return 1;
  }

  if (oldName === newName) {
    printError('Old and new names must be different');
    return 1;
  }

  const result = await renameSession(oldName, newName);
  if (!result.success) {
    printError(result.error);
    return 1;
  }

  const renamed = result.data;
  const parts: string[] = [];
  if (renamed.config) parts.push('config');
  if (renamed.prompts) parts.push('prompts');
  if (renamed.logs) parts.push('logs');
  if (renamed.activeSession) parts.push('active-session');
  if (renamed.metadata) parts.push('metadata');
  if (renamed.tmux) parts.push('terminal-session');

  print(`Renamed session: ${oldName} → ${newName}`);
  if (parts.length > 0) {
    print(`  Updated: ${parts.join(', ')}`);
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------
// isesh prune
// ---------------------------------------------------------------------------------------------

/** Options for {@link handlePrune}. */
export interface PruneOptions {
  olderThan?: string;
  profile?: string[];
  orphans?: boolean;
  /** Actually archive. Without it the command is a dry run. */
  yes?: boolean;
  /** `--restore [batch]`: true = list batches; string = batch to restore. */
  restore?: string | boolean;
  json?: boolean;
  verbose?: boolean;
}

/** Test seams. Production uses the sesh-core layout and the live terminal backend. */
export interface PruneDeps {
  layout?: PruneLayout;
  runningNames?: () => Promise<Set<string> | null>;
  now?: number;
}

const MB = (b: number) => `${(b / 1e6).toFixed(1)} MB`;
const bucketOf = (p: string | undefined) => p ?? '(none)';

function printPlan(plan: PrunePlan, opts: PruneOptions, layout: PruneLayout): void {
  const days = (plan.olderThanMs / 86400e3).toFixed(plan.olderThanMs % 86400e3 ? 1 : 0);
  const cutoff = new Date(plan.cutoff).toISOString().slice(0, 10);
  print(opts.yes ? 'isesh prune' : 'isesh prune — DRY RUN (nothing is moved; re-run with --yes to archive)');
  print(`  idle threshold : ${opts.olderThan} (${days}d; last activity before ${cutoff})`);
  print('  last activity  : newest of log files/dir, config, active-session file');
  print(`  manager rule   : ${MANAGER_RULE} — always protected, no override`);
  print(`  profile source : ${PROFILE_SOURCES} — manager if ANY says tda-manager; none -> not a manager`);
  if (plan.profiles?.length) print(`  profile filter : ${plan.profiles.join(', ')}`);
  print(`  orphans        : ${plan.orphans ? 'included' : 'excluded (logs-only dirs; use --orphans)'}`);
  print('');

  // Per-profile table: candidates vs kept.
  const byProfile = new Map<string, { cand: number; candBytes: number; kept: number }>();
  for (const r of plan.records) {
    const k = bucketOf(r.profile);
    const row = byProfile.get(k) ?? { cand: 0, candBytes: 0, kept: 0 };
    if (r.verdict === 'prune') {
      row.cand++;
      row.candBytes += r.bytes;
    } else row.kept++;
    byProfile.set(k, row);
  }
  const rows = [...byProfile.entries()].sort((a, b) => b[1].cand - a[1].cand || b[1].kept - a[1].kept);
  print(`  ${'profile'.padEnd(28)}${'to archive'.padStart(12)}${'size'.padStart(12)}${'kept'.padStart(8)}`);
  for (const [k, r] of rows) {
    print(`  ${k.padEnd(28)}${String(r.cand).padStart(12)}${MB(r.candBytes).padStart(12)}${String(r.kept).padStart(8)}`);
  }
  print('');

  // Protection breakdown.
  const reasons = new Map<ProtectReason, number>();
  for (const r of plan.records) if (r.reason) reasons.set(r.reason, (reasons.get(r.reason) ?? 0) + 1);
  print('  kept (first matching rule):');
  for (const reason of Object.keys(PROTECT_LABEL) as ProtectReason[]) {
    const n = reasons.get(reason) ?? 0;
    if (n > 0) print(`    ${PROTECT_LABEL[reason].padEnd(36)}${String(n).padStart(6)}`);
  }
  // Managers are counted by profile even when an earlier rule (running) matched first.
  const mgrTotal = plan.records.filter((r) => isManager(r.profile)).length;
  print(`    ${'= tda-manager sessions protected'.padEnd(36)}${String(mgrTotal).padStart(6)}`);
  print('');

  const total = plan.candidates.reduce((s, c) => s + c.bytes, 0);
  print(`  ${opts.yes ? 'archiving' : 'would archive'}: ${plan.candidates.length} sessions, ${MB(total)} of logs`);
  print(`  destination   : ${path.join(layout.archiveRoot, 'prune-<date>')}/  (restore: isesh prune --restore <batch>)`);
  const list = opts.verbose ? plan.candidates : plan.candidates.slice(0, 10);
  if (list.length > 0) {
    print(opts.verbose ? '  candidates:' : '  sample (use -v for all):');
    for (const c of list) {
      const age = Math.floor((plan.now - c.lastUsed) / 86400e3);
      print(`    - ${c.name} (${bucketOf(c.profile)}) idle ${age}d${c.hasConfig ? '' : ' [orphan]'}`);
    }
  }
}

/**
 * Handle `isesh prune`. `names` are the positional args (only used with `--restore <batch>`
 * to restore a subset).
 */
export async function handlePrune(opts: PruneOptions, names: string[] = [], deps: PruneDeps = {}): Promise<number> {
  const layout = deps.layout ?? defaultLayout();
  const runningNames = deps.runningNames ?? getRunningSessionNames;

  // --restore without a batch: list batches.
  if (opts.restore === true) {
    const batches = listBatches(layout);
    if (opts.json) {
      print(JSON.stringify(batches, null, 2));
      return 0;
    }
    if (batches.length === 0) {
      print(`(no prune batches under ${layout.archiveRoot})`);
      return 0;
    }
    print('Prune batches (newest first):');
    for (const b of batches) {
      print(`  ${b.batch}  ${b.createdAt ?? ''}  sessions=${b.sessions} restored=${b.restored}`);
    }
    print('');
    print('Restore: isesh prune --restore <batch> [names...]');
    return 0;
  }
  if (typeof opts.restore === 'string') {
    return handlePruneRestore(opts.restore, names, { layout });
  }

  const olderThan = opts.olderThan ?? '30d';
  const olderThanMs = parseAge(olderThan);
  if (olderThanMs === null) {
    printError(`Invalid --older-than '${olderThan}' (use e.g. 30d, 2w, 12h)`);
    return 1;
  }

  const live = await runningNames();
  if (!live) {
    // Without a liveness snapshot we cannot honour the "never prune running" rule.
    printError('Cannot list live sessions from the terminal backend; refusing to plan a prune.');
    return 1;
  }

  const plan = planPrune({
    olderThanMs,
    profiles: opts.profile,
    orphans: opts.orphans,
    now: deps.now,
    running: live,
    layout,
  });

  if (!opts.yes) {
    if (opts.json) {
      print(JSON.stringify(planToJson(plan), null, 2));
    } else {
      printPlan(plan, { ...opts, olderThan }, layout);
    }
    return 0;
  }

  if (plan.candidates.length === 0) {
    print('Nothing to prune.');
    return 0;
  }

  if (!opts.json) printPlan(plan, { ...opts, olderThan }, layout);

  // Fresh snapshot right before moving: a session started after planning is skipped.
  const liveNow = await runningNames();
  if (!liveNow) {
    printError('Cannot re-check live sessions before archiving; aborting (nothing moved).');
    return 1;
  }
  const res = executePrune(plan, layout, (n) => liveNow.has(n));

  if (opts.json) {
    print(JSON.stringify({ batchDir: res.batchDir, archived: res.archived.length, skipped: res.skipped, errors: res.errors }, null, 2));
  } else {
    print('');
    print(`Archived ${res.archived.length} sessions -> ${res.batchDir}`);
    if (res.skipped.length) print(`Skipped at execution: ${res.skipped.map((s) => `${s.name} (${s.reason})`).join(', ')}`);
    for (const e of res.errors) print(`  ✗ ${e.name}: ${e.error}`);
    print(`Undo: isesh prune --restore ${path.basename(res.batchDir)}`);
  }
  return res.errors.length > 0 ? 1 : 0;
}

/** Handle `isesh prune --restore <batch> [names...]`. */
export function handlePruneRestore(batch: string, names: string[], deps: PruneDeps = {}): number {
  const layout = deps.layout ?? defaultLayout();
  let res;
  try {
    res = restorePrune(layout, batch, names);
  } catch (e) {
    printError(e instanceof Error ? e.message : String(e));
    return 1;
  }
  print(`Restored ${res.restored.length} sessions from ${batch}`);
  for (const c of res.conflicts) print(`  ! ${c.name}: ${c.path} exists — left in archive (resolve, then re-run)`);
  for (const n of res.notFound) print(`  ? ${n}: not in batch (or already restored)`);
  return res.conflicts.length > 0 || res.notFound.length > 0 ? 1 : 0;
}

function planToJson(plan: PrunePlan) {
  const kept: Record<string, number> = {};
  for (const r of plan.records) if (r.reason) kept[r.reason] = (kept[r.reason] ?? 0) + 1;
  return {
    dryRun: true,
    cutoff: new Date(plan.cutoff).toISOString(),
    managerRule: MANAGER_RULE,
    candidates: plan.candidates.map((c) => ({
      name: c.name,
      profile: c.profile ?? null,
      lastUsed: new Date(c.lastUsed).toISOString(),
      bytes: c.bytes,
      orphan: !c.hasConfig,
    })),
    kept,
    totalBytes: plan.candidates.reduce((s, c) => s + c.bytes, 0),
  };
}
