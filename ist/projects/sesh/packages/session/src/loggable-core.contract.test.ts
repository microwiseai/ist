/**
 * Contract tests against the REAL @ist/loggable-core (no vi.mock) — one block per use site in
 * src/logsession.ts and src/commands.ts. The other test files mock loggable-core entirely, so
 * these are what break if a loggable-core upgrade changes behavior sesh-session relies on.
 *
 * Isolation: HOME is a temp dir (test/home.setup.ts); tmux runs on a PRIVATE server only
 * (TMUX unset, TMUX_TMPDIR = own mkdtemp dir) — the real tmux server is never touched.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execFileSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  LoggableSession,
  FileSystemRegistry,
  AdapterRegistry,
  createRegistryFromWorkspace,
  tmuxSessionExists,
} from '@ist/loggable-core';
import type { Profile } from '@ist/loggable-core';
import { makeTmp, removeTmp } from '../test/tmp';

const TMUX_PREFIX = 'hx-lgc-tmux-';
const REG_PREFIX = 'hx-lgc-reg-';
const saved = { TMUX: process.env.TMUX, TMUX_TMPDIR: process.env.TMUX_TMPDIR };
let tmuxDir: string;
let regDir: string;

function isoTmux(args: string[]): void {
  execFileSync('tmux', args, { stdio: 'ignore', env: { ...process.env } });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeAll(() => {
  tmuxDir = makeTmp(TMUX_PREFIX);
  regDir = makeTmp(REG_PREFIX);
  delete process.env.TMUX;
  process.env.TMUX_TMPDIR = tmuxDir;
});

afterAll(() => {
  try {
    isoTmux(['kill-server']); // private server only (TMUX_TMPDIR still points at tmuxDir)
  } catch {
    /* no server */
  }
  if (saved.TMUX === undefined) delete process.env.TMUX;
  else process.env.TMUX = saved.TMUX;
  if (saved.TMUX_TMPDIR === undefined) delete process.env.TMUX_TMPDIR;
  else process.env.TMUX_TMPDIR = saved.TMUX_TMPDIR;
  removeTmp(tmuxDir, TMUX_PREFIX);
  removeTmp(regDir, REG_PREFIX);
});

describe('loggable-core contract: exports used by sesh-session', () => {
  it('exposes every symbol logsession.ts / commands.ts import', () => {
    expect(typeof LoggableSession).toBe('function');
    expect(typeof FileSystemRegistry).toBe('function');
    expect(typeof createRegistryFromWorkspace).toBe('function');
    expect(typeof tmuxSessionExists).toBe('function');
    expect(typeof AdapterRegistry.tryGet).toBe('function');
    expect(typeof AdapterRegistry.listTypes).toBe('function');
    const p = LoggableSession.prototype as unknown as Record<string, unknown>;
    for (const m of ['start', 'attach', 'stop']) expect(typeof p[m]).toBe('function');
  });
});

describe('loggable-core contract: AdapterRegistry (commands.ts CLI resolution)', () => {
  // Adapters are loggable-core OPTIONAL deps (not installed in this dev tree), so the list may be
  // empty — the contract is the shape: string types, each resolvable to an adapter with a command.
  it('listTypes() returns string types and tryGet(type) carries a command for each', () => {
    const types = AdapterRegistry.listTypes();
    expect(Array.isArray(types)).toBe(true);
    for (const t of types) {
      expect(typeof t).toBe('string');
      expect(typeof AdapterRegistry.tryGet(t)?.command).toBe('string');
    }
  });

  it('tryGet(unknown) is falsy, not a throw', () => {
    expect(AdapterRegistry.tryGet('no-such-cli-xyz' as never)).toBeFalsy();
  });
});

describe('loggable-core contract: registries (handleList --job, startSession profile)', () => {
  const md = [
    '---',
    'name: demo-worker',
    'job: worker',
    'sessionRole: worker',
    'permissions:',
    '  allow:',
    '    - Bash(git status)',
    '  deny:',
    '    - Bash(rm -rf)',
    '---',
    'You are a demo worker.',
    '',
  ].join('\n');

  it('new FileSystemRegistry() reads ~/.ist profiles as written (job used by handleList)', () => {
    const reg = new FileSystemRegistry();
    expect(reg.getProfilesDir().startsWith(process.env.HOME!)).toBe(true); // temp HOME, never real
    fs.mkdirSync(reg.getProfilesDir(), { recursive: true });
    fs.writeFileSync(path.join(reg.getProfilesDir(), 'demo-worker.md'), md);

    const profile: Profile | null = reg.loadProfile('demo-worker');
    expect(profile?.job).toBe('worker');
    expect(profile?.sessionRole).toBe('worker');
    expect(reg.loadProfile('missing-profile')).toBeNull();
  });

  it('createRegistryFromWorkspace() (no workspace config) loads the same profiles and active sessions', () => {
    const reg = createRegistryFromWorkspace(regDir);
    expect(reg.loadProfile('demo-worker')?.job).toBe('worker');
    expect(reg.loadActiveSession('nobody')).toBeNull();
  });
});

describe('loggable-core contract: tmuxSessionExists (isTmuxSessionRunning)', () => {
  it('true for a live session, false otherwise (private server)', async () => {
    isoTmux(['new-session', '-d', '-s', 'hx-lgc-exists']);
    expect(await tmuxSessionExists('hx-lgc-exists')).toBe(true);
    expect(await tmuxSessionExists('hx-lgc-nope')).toBe(false);
    isoTmux(['kill-session', '-t', 'hx-lgc-exists']);
  });
});

describe('loggable-core contract: LoggableSession.stop() (stopSession)', () => {
  function record(reg: FileSystemRegistry, name: string, tmux: string): void {
    reg.initAppDir();
    reg.saveActiveSession(name, {
      tmux_session: tmux,
      log_dir: path.join(regDir, 'logs', name),
      started_at: new Date().toISOString(),
      current_log_file: 'x.txt',
      current_timestamp: 'x',
    } as never);
  }

  it('kills the tmux session via the backend and removes the active record', async () => {
    const reg = new FileSystemRegistry({ basePath: path.join(regDir, 'a'), prefix: 'hxlgc' });
    const tmux = `${reg.getTmuxPrefix()}-stopme`;
    isoTmux(['new-session', '-d', '-s', tmux]);
    record(reg, 'stopme', tmux);

    await new LoggableSession('stopme', reg).stop();

    expect(await tmuxSessionExists(tmux)).toBe(false);
    expect(reg.loadActiveSession('stopme')).toBeNull();
  });

  it('does NOT pattern-kill unrelated processes whose command line names the session (pkill -f regression, <=0.9.0-beta.3)', async () => {
    const reg = new FileSystemRegistry({ basePath: path.join(regDir, 'b'), prefix: 'hxlgc' });
    const tmux = `${reg.getTmuxPrefix()}-victim`;
    // Matches the old `pkill -f 'node.*<tmux_session>'` pattern exactly.
    let bystander: ChildProcess | undefined;
    try {
      bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', tmux], { stdio: 'ignore' });
      await new Promise((r) => setTimeout(r, 200));
      expect(alive(bystander.pid!)).toBe(true);

      isoTmux(['new-session', '-d', '-s', tmux]);
      record(reg, 'victim', tmux);
      await new LoggableSession('victim', reg).stop();

      await new Promise((r) => setTimeout(r, 200));
      expect(alive(bystander.pid!)).toBe(true);
      expect(reg.loadActiveSession('victim')).toBeNull();
    } finally {
      bystander?.kill('SIGKILL');
    }
  });

  it('throws for an unknown session (stopSession maps it to exit 1)', async () => {
    const reg = new FileSystemRegistry({ basePath: path.join(regDir, 'c'), prefix: 'hxlgc' });
    await expect(new LoggableSession('ghost', reg).stop()).rejects.toThrow(/not found/);
  });
});
