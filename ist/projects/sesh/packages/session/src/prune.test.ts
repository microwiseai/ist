/**
 * @ist/sesh-session - isesh prune: rules, archive-first execution, restore, CLI handler.
 * Runs entirely against a temp-dir fixture; @ist/sesh-core is ALSO pointed at the temp dir so a
 * bug falling back to the default layout can never reach the real ~/.ist.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const p = require('path') as typeof import('path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const o = require('os') as typeof import('os');
  return { base: p.join(o.tmpdir(), `sesh-prune-guard-${process.pid}`) };
});

vi.mock('@ist/sesh-core', () => ({
  IST_BASE: h.base,
  getLogsDir: () => `${h.base}/logs`,
  getSessionConfigPath: (n: string) => `${h.base}/sesh/configs/${n}.json`,
  getSessionPromptsDir: (n: string) => `${h.base}/prompts/sessions/${n}`,
  getSessionLogsDir: (n: string) => `${h.base}/logs/${n}`,
  SETTABLE_CONFIG_FIELDS: [],
  ok: <T>(data: T) => ({ success: true as const, data }),
  err: (error: string) => ({ success: false as const, error }),
}));
vi.mock('@ist/loggable-core', () => ({
  AdapterRegistry: { tryGet: vi.fn(), listTypes: () => [] },
  FileSystemRegistry: vi.fn(),
  LoggableSession: vi.fn(),
  createRegistryFromWorkspace: vi.fn(),
  tmuxSessionExists: vi.fn(async () => false),
}));
vi.mock('@ist/terminal-backend', () => ({ pickBackend: vi.fn() }));
vi.mock('@ist/terminal-display', () => ({ setProcessTitle: vi.fn(), resetTerminalTabTitle: vi.fn() }));
vi.mock('@ist/cli-prompt-inject', () => ({ injectSystemPrompt: vi.fn() }));

import {
  planPrune,
  executePrune,
  restorePrune,
  listBatches,
  isManager,
  parseAge,
  defaultLayout,
  type PruneLayout,
} from './prune';
import { handlePrune } from './commands';

const DAY = 86400e3;
const NOW = Date.parse('2026-10-01T12:00:00Z');

let root: string;
let L: PruneLayout;
/** State files live OUTSIDE the prune layout: prune must ignore them (state decoupling). */
let STATE_DIR: string;

function layoutFor(r: string): PruneLayout {
  return {
    configs: path.join(r, 'sesh/configs'),
    promptsSessions: path.join(r, 'prompts/sessions'),
    logs: path.join(r, 'logs'),
    active: path.join(r, 'sessions'),
    archiveRoot: path.join(r, 'archive'),
  };
}

function touch(p: string, ageDays: number): void {
  const t = (NOW - ageDays * DAY) / 1000;
  fs.utimesSync(p, t, t);
}

interface Fx {
  profile?: string;
  age: number; // days since last activity
  config?: boolean; // default true
  archived?: boolean;
  /** write a state file whose meta marks a durable key (prune must ignore it) */
  durable?: boolean;
  state?: number; // state file age in days (optional; prune must ignore it)
  prompts?: boolean;
  active?: boolean;
  /** loggable logs/<n>/metadata.json profile_name */
  metaProfile?: string;
}

function mk(name: string, fx: Fx): void {
  const logDir = path.join(L.logs, name);
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, '2026-01-01_00-00-00.txt');
  fs.writeFileSync(logFile, `log of ${name}\n`.repeat(10));
  touch(logFile, fx.age);
  touch(logDir, fx.age);
  if (fx.metaProfile) {
    const m = path.join(logDir, 'metadata.json');
    fs.writeFileSync(m, JSON.stringify({ name, profile_name: fx.metaProfile }));
    touch(m, fx.age);
    touch(logDir, fx.age);
  }
  if (fx.config !== false) {
    const cfg = path.join(L.configs, `${name}.json`);
    fs.writeFileSync(cfg, JSON.stringify({ name, profile: fx.profile, archived: fx.archived || undefined }));
    touch(cfg, fx.age);
  }
  if (fx.durable || fx.state !== undefined) {
    const st = path.join(STATE_DIR, `${name}.json`);
    const meta = path.join(STATE_DIR, `${name}.meta.json`);
    fs.writeFileSync(st, JSON.stringify({ k: 'v' }));
    fs.writeFileSync(meta, JSON.stringify({ k: { createdAt: 'x', author: name, state: 'active', durable: !!fx.durable } }));
    touch(st, fx.state ?? fx.age);
    touch(meta, fx.state ?? fx.age);
  }
  if (fx.prompts) {
    const pd = path.join(L.promptsSessions, name);
    fs.mkdirSync(pd, { recursive: true });
    fs.writeFileSync(path.join(pd, 'p.md'), 'prompt');
    touch(path.join(pd, 'p.md'), fx.age);
  }
  if (fx.active) {
    const a = path.join(L.active, `${name}.json`);
    fs.writeFileSync(a, JSON.stringify({ tmux_session: `ist--${name}`, profile: fx.profile }));
    touch(a, fx.age);
  }
}

/** Recursive listing (relative paths) for "nothing changed" assertions. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      out.push(path.relative(dir, p));
      if (e.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sesh-prune-'));
  L = layoutFor(root);
  STATE_DIR = path.join(root, 'state/sessions');
  for (const d of [L.configs, STATE_DIR, L.promptsSessions, L.logs, L.active]) fs.mkdirSync(d, { recursive: true });

  mk('w-old', { profile: 'tda-worker', age: 60, state: 60, prompts: true, active: true });
  mk('w-recent', { profile: 'tda-worker', age: 5 });
  mk('w-state-recent', { profile: 'tda-worker', age: 90, state: 3 }); // logs old, state fresh -> state ignored -> prune
  mk('m-old', { profile: 'tda-manager', age: 200 });
  mk('legacy-mgr', { age: 200 }); // no profile: the name does NOT make it a manager
  mk('legacy-mgr-w1', { age: 200 });
  mk('run-old', { profile: 'tda-worker', age: 60 });
  mk('dur-old', { profile: 'tda-worker', age: 60, durable: true }); // durable state key no longer protects
  mk('tmpl-old', { profile: 'tda-worker', age: 60, archived: true });
  mk('orphan-old', { age: 60, config: false });
  mk('orphan-mgr', { age: 60, config: false }); // logs-only, "-mgr" name, no profile anywhere
  mk('orphan-act-mgr', { profile: 'tda-manager', age: 60, config: false, active: true }); // profile only via active file
  // Owner decision: logs metadata profile_name is NOT a profile source -> none of these are managers.
  mk('orphan-meta-mgr', { age: 60, config: false, metaProfile: 'tda-manager' });
  mk('noprof-meta-mgr', { age: 200, metaProfile: 'tda-manager' });
  mk('disagree', { profile: 'tda-worker', age: 200, metaProfile: 'tda-manager' });
  mk('orphan-meta-w', { age: 60, config: false, metaProfile: 'tda-worker' });
  mk('sbot-old', { profile: 'sbot', age: 45 });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const plan = (extra: Partial<Parameters<typeof planPrune>[0]> = {}) =>
  planPrune({ olderThanMs: 30 * DAY, now: NOW, running: new Set(['run-old']), layout: L, ...extra });
const verdicts = (p: ReturnType<typeof plan>) =>
  Object.fromEntries(p.records.map((r) => [r.name, r.verdict === 'prune' ? 'PRUNE' : r.reason]));

describe('rules', () => {
  it('isManager: profile tda-manager is the only criterion', () => {
    expect(isManager('tda-manager')).toBe(true);
    expect(isManager('tda-worker')).toBe(false);
    expect(isManager('tda-manager-x')).toBe(false);
    expect(isManager(undefined)).toBe(false);
  });

  it('parseAge', () => {
    expect(parseAge('30d')).toBe(30 * DAY);
    expect(parseAge('2w')).toBe(14 * DAY);
    expect(parseAge('12h')).toBe(12 * 3600e3);
    expect(parseAge('0d')).toBeNull();
    expect(parseAge('30')).toBeNull();
    expect(parseAge('abc')).toBeNull();
    expect(parseAge(undefined)).toBeNull();
  });
});

describe('planPrune', () => {
  it('classifies every session with the first matching rule', () => {
    expect(verdicts(plan())).toEqual({
      'w-old': 'PRUNE',
      'w-recent': 'recent',
      'w-state-recent': 'PRUNE',
      'm-old': 'manager',
      'legacy-mgr': 'PRUNE',
      'legacy-mgr-w1': 'PRUNE',
      'run-old': 'running',
      'dur-old': 'PRUNE',
      'tmpl-old': 'archived-template',
      'orphan-old': 'orphan',
      'orphan-mgr': 'orphan',
      'orphan-act-mgr': 'manager',
      'orphan-meta-mgr': 'orphan',
      'noprof-meta-mgr': 'PRUNE',
      'disagree': 'PRUNE',
      'orphan-meta-w': 'orphan',
      'sbot-old': 'PRUNE',
    });
  });

  it('--orphans adds logs-only dirs; a "-mgr" name alone does not protect, a tda-manager active file does', () => {
    const v = verdicts(plan({ orphans: true }));
    expect(v['orphan-old']).toBe('PRUNE');
    expect(v['orphan-mgr']).toBe('PRUNE');
    expect(v['orphan-act-mgr']).toBe('manager');
    expect(v['orphan-meta-mgr']).toBe('PRUNE');
    expect(v['orphan-meta-w']).toBe('PRUNE');
  });

  it('logs metadata profile_name is NOT a profile source (owner decision)', () => {
    const p = plan({ orphans: true });
    const rec = (n: string) => p.records.find((r) => r.name === n)!;
    expect(rec('orphan-meta-w').profile).toBeUndefined();
    expect(rec('orphan-meta-mgr').profile).toBeUndefined();
    expect(rec('noprof-meta-mgr').profile).toBeUndefined();
    expect(rec('disagree').profile).toBe('tda-worker');
    for (const n of ['orphan-meta-mgr', 'noprof-meta-mgr', 'disagree']) expect(rec(n).verdict).toBe('prune');
  });

  it('active-session file profile still counts (config missing or profile-less)', () => {
    expect(verdicts(plan({ orphans: true }))['orphan-act-mgr']).toBe('manager');
  });

  it('--profile narrows candidates; asking for tda-manager still prunes no manager', () => {
    const v = verdicts(plan({ profiles: ['tda-worker', 'tda-manager'] }));
    expect(v['w-old']).toBe('PRUNE');
    expect(v['sbot-old']).toBe('profile-filter');
    expect(v['legacy-mgr-w1']).toBe('profile-filter');
    expect(v['m-old']).toBe('manager');
  });

  it('managers are protected at any age', () => {
    const v = verdicts(plan({ olderThanMs: 1 * DAY, orphans: true }));
    expect(v['m-old']).toBe('manager');
    expect(v['orphan-act-mgr']).toBe('manager');
  });

  it('is read-only', () => {
    const before = tree(root);
    plan({ orphans: true });
    expect(tree(root)).toEqual(before);
  });
});

describe('executePrune + restorePrune', () => {
  it('moves every artifact of candidates into the batch, journals them, leaves the rest', () => {
    const p = plan();
    const res = executePrune(p, L, () => false);
    expect(res.errors).toEqual([]);
    expect(res.archived.map((e) => e.name).sort()).toEqual(['disagree', 'dur-old', 'legacy-mgr', 'legacy-mgr-w1', 'noprof-meta-mgr', 'sbot-old', 'w-old', 'w-state-recent']);
    expect(path.basename(res.batchDir)).toBe('prune-2026-10-01');

    // originals gone (all 4 artifact kinds for w-old)
    for (const p2 of [
      `${L.configs}/w-old.json`,
      `${L.promptsSessions}/w-old`,
      `${L.logs}/w-old`,
      `${L.active}/w-old.json`,
    ]) {
      expect(fs.existsSync(p2)).toBe(false);
    }
    expect(fs.readFileSync(`${res.batchDir}/logs/w-old/2026-01-01_00-00-00.txt`, 'utf-8')).toContain('log of w-old');
    expect(res.archived.find((e) => e.name === 'w-old')!.items.map((i) => i.kind)).toEqual([
      'configs', 'prompts', 'logs', 'active',
    ]);
    // state files are not isesh's: never moved by prune
    for (const n of ['w-old', 'dur-old', 'w-state-recent']) {
      expect(fs.existsSync(`${STATE_DIR}/${n}.json`)).toBe(true);
      expect(fs.existsSync(`${STATE_DIR}/${n}.meta.json`)).toBe(true);
    }

    // protected sessions untouched
    for (const n of ['m-old', 'orphan-act-mgr', 'run-old', 'tmpl-old', 'w-recent', 'orphan-old']) {
      expect(fs.existsSync(`${L.logs}/${n}`)).toBe(true);
    }

    const manifest = JSON.parse(fs.readFileSync(`${res.batchDir}/manifest.json`, 'utf-8'));
    expect(manifest).toMatchObject({ version: 1, batch: 'prune-2026-10-01', candidates: 8 });
    expect(fs.readFileSync(`${res.batchDir}/entries.jsonl`, 'utf-8').trim().split('\n')).toHaveLength(8);
  });

  it('execution re-reads profile sources from disk: a candidate that became tda-manager is skipped', () => {
    const p = plan();
    fs.writeFileSync(`${L.configs}/w-old.json`, JSON.stringify({ name: 'w-old', profile: 'tda-manager' }));
    const res = executePrune(p, L, () => false);
    expect(res.skipped).toContainEqual({ name: 'w-old', reason: 'manager' });
    expect(fs.existsSync(`${L.configs}/w-old.json`)).toBe(true);
  });

  it('skips a candidate that started running after planning', () => {
    const res = executePrune(plan(), L, (n) => n === 'w-old');
    expect(res.skipped).toEqual([{ name: 'w-old', reason: 'running' }]);
    expect(fs.existsSync(`${L.logs}/w-old`)).toBe(true);
  });

  it('re-asserts the manager rule even if a forged plan lists a manager', () => {
    const p = plan();
    const forged = { ...p, candidates: [...p.candidates, p.records.find((r) => r.name === 'm-old')!] };
    const res = executePrune(forged, L, () => false);
    expect(res.skipped).toContainEqual({ name: 'm-old', reason: 'manager' });
    expect(fs.existsSync(`${L.logs}/m-old`)).toBe(true);
  });

  it('second batch on the same day gets a -2 suffix; listBatches shows both', () => {
    executePrune(plan(), L, () => false);
    mk('w-old2', { profile: 'tda-worker', age: 60 });
    const r2 = executePrune(plan(), L, () => false);
    expect(path.basename(r2.batchDir)).toBe('prune-2026-10-01-2');
    expect(listBatches(L).map((b) => b.batch).sort()).toEqual(['prune-2026-10-01', 'prune-2026-10-01-2']);
  });

  it('restore puts everything back byte-identically', () => {
    const before = tree(root);
    const res = executePrune(plan(), L, () => false);
    const r = restorePrune(L, path.basename(res.batchDir));
    expect(r.restored.sort()).toEqual(['disagree', 'dur-old', 'legacy-mgr', 'legacy-mgr-w1', 'noprof-meta-mgr', 'sbot-old', 'w-old', 'w-state-recent']);
    expect(r.conflicts).toEqual([]);
    const after = tree(root).filter((p) => !p.startsWith('archive'));
    expect(after).toEqual(before);
    // idempotent
    expect(restorePrune(L, path.basename(res.batchDir)).restored).toEqual([]);
  });

  it('restore of a subset, and never overwrites a re-created session', () => {
    const res = executePrune(plan(), L, () => false);
    const batch = path.basename(res.batchDir);
    // a new session re-used the name "w-old"
    fs.writeFileSync(`${L.configs}/w-old.json`, JSON.stringify({ name: 'w-old', profile: 'new' }));
    const r = restorePrune(L, batch, ['w-old', 'sbot-old', 'nope']);
    expect(r.restored).toEqual(['sbot-old']);
    expect(r.conflicts).toEqual([{ name: 'w-old', path: `${L.configs}/w-old.json` }]);
    expect(r.notFound).toEqual(['nope']);
    expect(JSON.parse(fs.readFileSync(`${L.configs}/w-old.json`, 'utf-8')).profile).toBe('new');
    expect(fs.existsSync(`${L.logs}/legacy-mgr-w1`)).toBe(false); // not requested
  });

  it('rejects batch names that escape the archive root', () => {
    expect(() => restorePrune(L, '../sesh')).toThrow(/Invalid batch/);
    expect(() => restorePrune(L, 'prune-../../x')).toThrow(/Invalid batch/);
    expect(() => restorePrune(L, 'prune-missing')).toThrow(/not found/);
  });

  it('defaultLayout derives from sesh-core (here: the guard dir, never real ~/.ist)', () => {
    expect(defaultLayout().configs).toBe(`${h.base}/sesh/configs`);
    expect(defaultLayout().archiveRoot).toBe(`${h.base}/archive`);
  });
});

describe('handlePrune', () => {
  let out: string[];
  let err: string[];
  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => { out.push(String(m)); });
    vi.spyOn(console, 'error').mockImplementation((m: unknown) => { err.push(String(m)); });
  });
  const deps = (running: Set<string> | null = new Set(['run-old'])) => ({
    layout: L,
    now: NOW,
    runningNames: async () => running,
  });

  it('dry run by default: moves nothing, prints rule + per-profile + protected counts', async () => {
    const before = tree(root);
    expect(await handlePrune({ olderThan: '30d' }, [], deps())).toBe(0);
    expect(tree(root)).toEqual(before);
    const text = out.join('\n');
    expect(text).toContain('DRY RUN');
    expect(text).toMatch(/manager rule\s+: profile == tda-manager \(session names are NOT considered\)/);
    expect(text).toMatch(/no override/);
    // no name-based rule anywhere in the header / kept breakdown (candidate names may contain -mgr)
    expect(text.split('would archive')[0]).not.toMatch(/\*-mgr|name matches/);
    expect(text).toMatch(/- legacy-mgr \(\(none\)\) idle 200d/);
    expect(text).toMatch(/profile source : session config, else active-session file \(logs metadata is NOT used\)/);
    expect(text).toMatch(/manager \(profile=tda-manager\)\s+2/);
    expect(text).toMatch(/= tda-manager sessions protected\s+2/);
    expect(text).toMatch(/running\s+1/);
    expect(text).toMatch(/would archive: 8 sessions/);
    expect(text).toMatch(/tda-worker\s+4\s+[\d.]+ MB\s+3/);
    expect(text).toMatch(/tda-manager\s+0\s+0\.0 MB\s+2/);
  });

  it('--json dry run lists candidates and kept counts', async () => {
    await handlePrune({ olderThan: '30d', json: true }, [], deps());
    const j = JSON.parse(out.join('\n'));
    expect(j.dryRun).toBe(true);
    expect(j.candidates.map((c: { name: string }) => c.name).sort()).toEqual(['disagree', 'dur-old', 'legacy-mgr', 'legacy-mgr-w1', 'noprof-meta-mgr', 'sbot-old', 'w-old', 'w-state-recent']);
    expect(j.kept).toMatchObject({ manager: 2, running: 1, orphan: 4 });
    expect(j.managerRule).toBe('profile == tda-manager (session names are NOT considered)');
  });

  it('--yes archives; --restore lists and restores', async () => {
    expect(await handlePrune({ olderThan: '30d', yes: true }, [], deps())).toBe(0);
    expect(fs.existsSync(`${L.logs}/w-old`)).toBe(false);
    expect(out.join('\n')).toMatch(/Archived 8 sessions -> .*prune-2026-10-01/);

    out = [];
    await handlePrune({ restore: true }, [], deps());
    expect(out.join('\n')).toMatch(/prune-2026-10-01 .* sessions=8 restored=0/);

    expect(await handlePrune({ restore: 'prune-2026-10-01' }, ['w-old'], deps())).toBe(0);
    expect(fs.existsSync(`${L.logs}/w-old`)).toBe(true);
    expect(fs.existsSync(`${L.logs}/sbot-old`)).toBe(false);
  });

  it('refuses to run when live sessions cannot be listed', async () => {
    const before = tree(root);
    expect(await handlePrune({ olderThan: '30d', yes: true }, [], deps(null))).toBe(1);
    expect(err.join('\n')).toMatch(/refusing/);
    expect(tree(root)).toEqual(before);
  });

  it('aborts with nothing moved if the pre-execution liveness re-check fails', async () => {
    const before = tree(root);
    let calls = 0;
    const d = { layout: L, now: NOW, runningNames: async () => (++calls === 1 ? new Set<string>() : null) };
    expect(await handlePrune({ olderThan: '30d', yes: true }, [], d)).toBe(1);
    expect(tree(root)).toEqual(before);
  });

  it('rejects an invalid --older-than', async () => {
    expect(await handlePrune({ olderThan: 'soon' }, [], deps())).toBe(1);
  });
});
