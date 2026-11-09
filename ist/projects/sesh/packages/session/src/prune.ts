/**
 * @ist/sesh-session - `isesh prune`: archive-first cleanup of long-idle sessions.
 *
 * Owner rules (hard, no override path exists in code):
 *   - Managers are NEVER pruned. Manager == profile 'tda-manager' and nothing else; the session
 *     name is not considered (a "-mgr" suffix does not make a manager).
 *   - Running sessions are never pruned.
 *   - Archived templates (config.archived) are kept.
 *   - Logs-only orphans (log dir, no config) are only considered with `orphans: true`.
 *
 * Nothing is deleted: each pruned session's artifacts are MOVED into
 *   <archiveRoot>/prune-<YYYY-MM-DD>[-N]/{configs,prompts,logs,active}/
 * with a manifest.json header and an append-only entries.jsonl journal (one line per session,
 * written after its moves, so a crash mid-run still leaves an exact record). `restorePrune`
 * moves them back (never overwriting).
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  IST_BASE,
  getLogsDir,
  getSessionConfigPath,
  getSessionPromptsDir,
} from '@ist/sesh-core';

// ---------------------------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------------------------

/** Where per-session artifacts live. Injectable so tests run against a temp dir. */
export interface PruneLayout {
  configs: string;
  promptsSessions: string;
  logs: string;
  /** loggable active-session files (`<n>.json`), FileSystemRegistry.getSessionsDir() under IST_BASE */
  active: string;
  archiveRoot: string;
}

/** Default layout, derived from the @ist/sesh-core path SSOT. */
export function defaultLayout(): PruneLayout {
  return {
    configs: path.dirname(getSessionConfigPath('_')),
    promptsSessions: path.dirname(getSessionPromptsDir('_')),
    logs: getLogsDir(),
    active: path.join(IST_BASE, 'sessions'),
    archiveRoot: path.join(IST_BASE, 'archive'),
  };
}

/** Artifact kinds archived per session, in move order. */
export type ArtifactKind = 'configs' | 'prompts' | 'logs' | 'active';

function artifactPaths(layout: PruneLayout, name: string): Array<{ kind: ArtifactKind; dir: string; base: string }> {
  return [
    { kind: 'configs', dir: layout.configs, base: `${name}.json` },
    { kind: 'prompts', dir: layout.promptsSessions, base: name },
    { kind: 'logs', dir: layout.logs, base: name },
    { kind: 'active', dir: layout.active, base: `${name}.json` },
  ];
}

// ---------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------

export const MANAGER_PROFILE = 'tda-manager';
/** Human-readable manager rule, printed in dry-run output. */
export const MANAGER_RULE = `profile == ${MANAGER_PROFILE} (session names are NOT considered)`;

/** Where a session's profile is recorded. */
export const PROFILE_SOURCES = 'session config, else active-session file (logs metadata is NOT used)';

/**
 * Manager detection — owner rule: the profile is the ONLY criterion. A "-mgr" in the name means
 * nothing.
 */
export function isManager(profile: string | undefined): boolean {
  return profile === MANAGER_PROFILE;
}

/** Every place a session's profile is recorded. */
export interface ProfileSources {
  /** sesh config `profile` */
  config?: string;
  /** loggable active-session file `profile` (only present while/after running) */
  active?: string;
  // Owner decision: loggable logs/<n>/metadata.json `profile_name` is deliberately NOT a source.
  // Manager == what `itda list -a` shows == config/active-file profile tda-manager.
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** Read all profile sources for a session from disk. */
export function readProfileSources(layout: PruneLayout, name: string): ProfileSources {
  return {
    config: str(readJson(path.join(layout.configs, `${name}.json`))?.profile),
    active: str(readJson(path.join(layout.active, `${name}.json`))?.profile),
  };
}

/** Manager if ANY source says tda-manager (sources can disagree; protection wins). */
export function isManagerSession(src: ProfileSources): boolean {
  return isManager(src.config) || isManager(src.active);
}

/** Effective profile for display/filtering: tda-manager if any source says so, else first known. */
export function effectiveProfile(src: ProfileSources): string | undefined {
  return isManagerSession(src) ? MANAGER_PROFILE : src.config || src.active;
}

/** Parse `30d`, `12h`, `2w`, `90m` → ms. Returns null when invalid or non-positive. */
export function parseAge(input: string | undefined): number | null {
  const m = /^\s*(\d+)\s*([mhdw])\s*$/i.exec(input ?? '');
  if (!m) return null;
  const n = Number(m[1]);
  if (!(n > 0)) return null;
  const unit = { m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 }[m[2].toLowerCase() as 'm' | 'h' | 'd' | 'w'];
  return n * unit;
}

// ---------------------------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------------------------

export type ProtectReason =
  | 'running'
  | 'manager'
  | 'archived-template'
  | 'recent'
  | 'orphan'
  | 'profile-filter';

export const PROTECT_LABEL: Record<ProtectReason, string> = {
  running: 'running',
  manager: `manager (profile=${MANAGER_PROFILE})`,
  'archived-template': 'archived template',
  recent: 'recently used',
  orphan: 'logs-only orphan (use --orphans)',
  'profile-filter': 'excluded by --profile',
};

export interface SessionRecord {
  name: string;
  profile?: string;
  /** epoch ms of the newest activity signal (0 if none) */
  lastUsed: number;
  hasConfig: boolean;
  hasLogs: boolean;
  bytes: number;
  verdict: 'prune' | 'keep';
  reason?: ProtectReason;
}

export interface PrunePlan {
  now: number;
  olderThanMs: number;
  cutoff: number;
  orphans: boolean;
  profiles?: string[];
  records: SessionRecord[];
  candidates: SessionRecord[];
}

export interface PlanOptions {
  olderThanMs: number;
  /** Restrict candidates to these profiles (managers stay protected regardless). */
  profiles?: string[];
  orphans?: boolean;
  now?: number;
  /** Names (without tmux prefix) of live sessions. */
  running: Set<string>;
  layout: PruneLayout;
}

function mtimeMs(p: string): number {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

function readJson(p: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(fs.readFileSync(p, 'utf-8'));
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function safeReaddir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Total size + newest mtime of the files directly inside a log dir (log dirs are flat). */
function scanDir(dir: string): { bytes: number; newest: number } {
  let bytes = 0;
  let newest = 0;
  for (const e of safeReaddir(dir)) {
    try {
      const st = fs.statSync(path.join(dir, e.name));
      bytes += st.size;
      if (st.mtimeMs > newest) newest = st.mtimeMs;
    } catch {
      /* raced away */
    }
  }
  return { bytes, newest };
}

/**
 * Build the prune plan. Read-only: only stats/reads files.
 *
 * Last activity = newest of: log file mtimes, log dir mtime, config mtime, active-session file
 * mtime. Deliberately conservative (config can be written by `isesh set`) — anything recently
 * touched is kept.
 */
export function planPrune(opts: PlanOptions): PrunePlan {
  const { layout, running } = opts;
  const now = opts.now ?? Date.now();
  const cutoff = now - opts.olderThanMs;

  const logNames = new Set(safeReaddir(layout.logs).filter((d) => d.isDirectory()).map((d) => d.name));
  const cfgNames = new Set(
    safeReaddir(layout.configs)
      .filter((d) => d.isFile() && d.name.endsWith('.json'))
      .map((d) => d.name.slice(0, -'.json'.length)),
  );
  const names = [...new Set([...logNames, ...cfgNames])].sort();

  const records: SessionRecord[] = names.map((name) => {
    const cfgPath = path.join(layout.configs, `${name}.json`);
    const activePath = path.join(layout.active, `${name}.json`);
    const logDir = path.join(layout.logs, name);

    const hasConfig = cfgNames.has(name);
    const hasLogs = logNames.has(name);
    const cfg = hasConfig ? readJson(cfgPath) : null;
    const sources = readProfileSources(layout, name);
    const profile = effectiveProfile(sources);

    const scan = hasLogs ? scanDir(logDir) : { bytes: 0, newest: 0 };
    const lastUsed = Math.max(
      scan.newest,
      hasLogs ? mtimeMs(logDir) : 0,
      hasConfig ? mtimeMs(cfgPath) : 0,
      mtimeMs(activePath),
    );

    const rec: SessionRecord = { name, profile, lastUsed, hasConfig, hasLogs, bytes: scan.bytes, verdict: 'keep' };

    // Order matters: the first matching reason is reported. Hard protections first.
    if (running.has(name)) rec.reason = 'running';
    else if (isManagerSession(sources)) rec.reason = 'manager';
    else if (cfg?.archived) rec.reason = 'archived-template';
    else if (lastUsed >= cutoff) rec.reason = 'recent';
    else if (!hasConfig && !opts.orphans) rec.reason = 'orphan';
    else if (opts.profiles && opts.profiles.length > 0 && !opts.profiles.includes(profile ?? '')) {
      rec.reason = 'profile-filter';
    } else rec.verdict = 'prune';
    return rec;
  });

  return {
    now,
    olderThanMs: opts.olderThanMs,
    cutoff,
    orphans: !!opts.orphans,
    profiles: opts.profiles,
    records,
    candidates: records.filter((r) => r.verdict === 'prune'),
  };
}


// ---------------------------------------------------------------------------------------------
// Execution (archive-first)
// ---------------------------------------------------------------------------------------------

export interface MovedItem {
  kind: ArtifactKind;
  from: string;
  to: string;
}

export interface JournalEntry {
  name: string;
  profile?: string;
  lastUsed: string;
  bytes: number;
  items: MovedItem[];
  error?: string;
}

export interface ExecuteResult {
  batchDir: string;
  archived: JournalEntry[];
  skipped: Array<{ name: string; reason: string }>;
  errors: Array<{ name: string; error: string }>;
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Pick a fresh batch dir: prune-<date>, then prune-<date>-2, -3, ... */
export function nextBatchDir(archiveRoot: string, now: number): string {
  const base = `prune-${localDate(now)}`;
  let candidate = path.join(archiveRoot, base);
  for (let i = 2; fs.existsSync(candidate); i++) candidate = path.join(archiveRoot, `${base}-${i}`);
  return candidate;
}

/** rename, falling back to copy+remove across filesystems. */
function movePath(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

function exists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Move every candidate's artifacts into a new batch dir.
 *
 * `stillRunning` is consulted per candidate immediately before its move (callers pass a fresh
 * liveness snapshot taken after planning), so a session started between plan and execute is
 * skipped rather than archived.
 */
export function executePrune(
  plan: PrunePlan,
  layout: PruneLayout,
  stillRunning: (name: string) => boolean,
): ExecuteResult {
  const batchDir = nextBatchDir(layout.archiveRoot, plan.now);
  fs.mkdirSync(batchDir, { recursive: true });
  fs.writeFileSync(
    path.join(batchDir, 'manifest.json'),
    JSON.stringify(
      {
        version: 1,
        tool: 'isesh prune',
        batch: path.basename(batchDir),
        createdAt: new Date(plan.now).toISOString(),
        olderThanMs: plan.olderThanMs,
        cutoff: new Date(plan.cutoff).toISOString(),
        orphans: plan.orphans,
        profiles: plan.profiles ?? null,
        managerRule: MANAGER_RULE,
        candidates: plan.candidates.length,
        layout,
        journal: 'entries.jsonl',
      },
      null,
      2,
    ) + '\n',
  );
  const journal = path.join(batchDir, 'entries.jsonl');

  const result: ExecuteResult = { batchDir, archived: [], skipped: [], errors: [] };
  for (const c of plan.candidates) {
    // Re-assert the hard rules at the point of no return (defence in depth): profile sources are
    // RE-READ from disk, not taken from the plan.
    if (isManager(c.profile) || isManagerSession(readProfileSources(layout, c.name))) {
      result.skipped.push({ name: c.name, reason: 'manager' });
      continue;
    }
    if (stillRunning(c.name)) {
      result.skipped.push({ name: c.name, reason: 'running' });
      continue;
    }

    const entry: JournalEntry = {
      name: c.name,
      profile: c.profile,
      lastUsed: new Date(c.lastUsed).toISOString(),
      bytes: c.bytes,
      items: [],
    };
    try {
      for (const a of artifactPaths(layout, c.name)) {
        const from = path.join(a.dir, a.base);
        if (!exists(from)) continue;
        const to = path.join(batchDir, a.kind, a.base);
        movePath(from, to);
        entry.items.push({ kind: a.kind, from, to });
      }
      result.archived.push(entry);
    } catch (e) {
      entry.error = e instanceof Error ? e.message : String(e);
      result.errors.push({ name: c.name, error: entry.error });
    }
    fs.appendFileSync(journal, JSON.stringify(entry) + '\n');
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------------------------

export interface BatchInfo {
  batch: string;
  dir: string;
  createdAt?: string;
  sessions: number;
  restored: number;
}

function readJournal(file: string): JournalEntry[] {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    return [];
  }
  const out: JournalEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as JournalEntry);
    } catch {
      /* torn last line from a crash — ignore */
    }
  }
  return out;
}

function restoredNames(batchDir: string): Set<string> {
  return new Set(readJournal(path.join(batchDir, 'restored.jsonl')).map((e) => e.name));
}

/** List prune batches under the archive root, newest first. */
export function listBatches(layout: PruneLayout): BatchInfo[] {
  return safeReaddir(layout.archiveRoot)
    .filter((d) => d.isDirectory() && d.name.startsWith('prune-'))
    .map((d) => {
      const dir = path.join(layout.archiveRoot, d.name);
      const manifest = readJson(path.join(dir, 'manifest.json'));
      return {
        batch: d.name,
        dir,
        createdAt: manifest?.createdAt as string | undefined,
        sessions: readJournal(path.join(dir, 'entries.jsonl')).filter((e) => e.items.length > 0).length,
        restored: restoredNames(dir).size,
      };
    })
    .sort((a, b) => (b.createdAt ?? b.batch).localeCompare(a.createdAt ?? a.batch));
}

export interface RestoreResult {
  restored: string[];
  conflicts: Array<{ name: string; path: string }>;
  notFound: string[];
}

/**
 * Move a batch's artifacts back to their original paths. Never overwrites: if the original path
 * exists again (e.g. a new session with the same name), that item is left in the archive and
 * reported as a conflict; the session is then not marked restored.
 */
export function restorePrune(layout: PruneLayout, batch: string, names?: string[]): RestoreResult {
  if (!/^prune-[A-Za-z0-9-]+$/.test(batch)) {
    throw new Error(`Invalid batch name: ${batch}`);
  }
  const batchDir = path.join(layout.archiveRoot, batch);
  if (path.dirname(path.resolve(batchDir)) !== path.resolve(layout.archiveRoot)) {
    throw new Error(`Invalid batch name: ${batch}`);
  }
  if (!fs.existsSync(path.join(batchDir, 'manifest.json'))) {
    throw new Error(`Batch not found: ${batch}`);
  }
  const done = restoredNames(batchDir);
  const entries = readJournal(path.join(batchDir, 'entries.jsonl')).filter((e) => !done.has(e.name));
  const wanted = names && names.length > 0 ? new Set(names) : null;
  const result: RestoreResult = { restored: [], conflicts: [], notFound: [] };
  if (wanted) {
    const known = new Set(entries.map((e) => e.name));
    result.notFound = [...wanted].filter((n) => !known.has(n));
  }

  for (const e of entries) {
    if (wanted && !wanted.has(e.name)) continue;
    let clean = true;
    for (const item of e.items) {
      if (!exists(item.to)) continue; // already moved back
      if (exists(item.from)) {
        result.conflicts.push({ name: e.name, path: item.from });
        clean = false;
        continue;
      }
      movePath(item.to, item.from);
    }
    if (clean) {
      fs.appendFileSync(
        path.join(batchDir, 'restored.jsonl'),
        JSON.stringify({ name: e.name, restoredAt: new Date().toISOString(), items: [] }) + '\n',
      );
      result.restored.push(e.name);
    }
  }
  return result;
}
