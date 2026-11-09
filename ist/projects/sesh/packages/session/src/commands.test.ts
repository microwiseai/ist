/**
 * @ist/sesh-session - Tests for handleStart CLI auto-fallback logic
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as child_process from 'child_process';
import * as fs from 'fs';

// Mock child_process
vi.mock('child_process', () => ({
  execSync: vi.fn(),
  execFileSync: vi.fn(),
}));

// Mock fs
vi.mock('fs', () => ({
  existsSync: vi.fn().mockReturnValue(true),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn(),
}));

// Track which CLIs are "available"
let availableClis: string[] = [];

// Configure execSync mock based on available CLIs
beforeEach(() => {
  availableClis = [];
  vi.mocked(child_process.execSync).mockImplementation((cmd: string) => {
    const cmdStr = String(cmd);
    if (cmdStr.startsWith('which ')) {
      const binary = cmdStr.replace('which ', '');
      if (availableClis.includes(binary)) {
        return Buffer.from(`/usr/bin/${binary}`);
      }
      throw new Error(`${binary} not found`);
    }
    return Buffer.from('');
  });
  // cli-availability probes as argv: execFileSync('which', [binary]) — no shell.
  vi.mocked(child_process.execFileSync).mockImplementation(((file: string, args?: readonly string[]) => {
    const binary = String(args?.[0]);
    if (file === 'which' && availableClis.includes(binary)) return Buffer.from(`/usr/bin/${binary}`);
    throw new Error(`${binary} not found`);
  }) as any);
});

// Mock adapter data for AdapterRegistry
const mockAdapters: Record<string, { type: string; command: string; [k: string]: unknown }> = {
  claude: { type: 'claude', command: 'claude' },
  cursor: { type: 'cursor', command: 'cursor-agent' },
  codex: { type: 'codex', command: 'codex' },
  gemini: { type: 'gemini', command: 'gemini' },
};

// Mock @ist/loggable-core
vi.mock('@ist/loggable-core', () => ({
  AdapterRegistry: {
    tryGet: (type: string) => mockAdapters[type] || undefined,
    listTypes: () => Object.keys(mockAdapters),
  },
  FileSystemRegistry: vi.fn().mockImplementation(() => ({
    initAppDir: vi.fn(),
    getTmuxPrefix: vi.fn().mockReturnValue('ist'),
  })),
}));

// Mock @ist/sesh-core
vi.mock('@ist/sesh-core', () => ({
  IST_BASE: '/tmp/sesh-test',
  getLogsDir: () => '/tmp/sesh-test/logs',
  getSessionConfigPath: (name: string) => `/tmp/sesh-test/configs/${name}.json`,
  getSessionPromptsDir: (name: string) => `/tmp/sesh-test/prompts/${name}`,
  getSessionLogsDir: (name: string) => `/tmp/sesh-test/logs/${name}`,
  ok: <T>(data: T) => ({ success: true as const, data }),
  err: (error: string) => ({ success: false as const, error }),
}));

// Mock ./session
vi.mock('./session', () => ({
  getSession: vi.fn().mockReturnValue({
    name: 'test-session',
    workspace: '/tmp/test-workspace',
  }),
  saveSession: vi.fn().mockReturnValue({ success: true, data: {} }),
  createSession: vi.fn(),
  listSessions: vi.fn(),
  setSessionField: vi.fn(),
  deleteSession: vi.fn(),
  archiveSession: vi.fn(),
  sessionExists: vi.fn(),
  renameSession: vi.fn(),
}));

// Mock ./logsession - startSession should resolve so we can test the fallback logic
vi.mock('./logsession', () => ({
  startSession: vi.fn().mockResolvedValue(0),
  isTmuxSessionRunning: vi.fn().mockResolvedValue(false),
  passthrough: vi.fn(),
}));

import { handleStart } from './commands';
import { getSession, deleteSession } from './session';

describe('handleStart CLI fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Suppress console output during tests
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('should use default CLI (claude) when it is available', async () => {
    availableClis = ['claude'];

    const result = await handleStart('test-session', { detach: false });

    expect(result).toBe(0);
    // startSession should be called (session starts successfully)
    const { startSession } = await import('./logsession');
    expect(startSession).toHaveBeenCalled();
  });

  it('should auto-fallback to next available CLI when default is unavailable', async () => {
    // claude not available, but codex is
    availableClis = ['codex'];

    const result = await handleStart('test-session', { detach: false });

    expect(result).toBe(0);
    // Should have logged fallback warning
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Falling back to 'codex'")
    );
  });

  it('should try fallback CLIs in order: claude, cursor, codex, gemini', async () => {
    // Only cursor-agent is available (cursor's binary name)
    availableClis = ['cursor-agent'];

    const result = await handleStart('test-session', { detach: false });

    expect(result).toBe(0);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Falling back to 'cursor'")
    );
  });

  it('should error immediately when --cli is explicit and CLI not found (no fallback)', async () => {
    availableClis = ['codex']; // codex is available but user wants claude

    const result = await handleStart('test-session', {
      detach: false,
      cli: 'claude' as any,
    });

    expect(result).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("CLI 'claude'")
    );
    // startSession should NOT be called
    const { startSession } = await import('./logsession');
    expect(startSession).not.toHaveBeenCalled();
  });

  it('should return 1 and show install guidance when no CLI is found at all', async () => {
    // No CLIs available
    availableClis = [];

    const result = await handleStart('test-session', { detach: false });

    expect(result).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('No AI CLI found')
    );
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('Install at least one')
    );
  });

  describe('install guidance content', () => {
    // Collect every string passed to console.error (printError prefixes "Error: ").
    const errorLines = (): string[] =>
      vi.mocked(console.error).mock.calls.map((c) => String(c[0]));

    // The per-CLI install-hint lines have the form `  <type> (<binary>): <hint>`.
    // This distinguishes them from the "No AI CLI found. Tried: ..." summary.
    const hintLineFor = (type: string): string | undefined =>
      errorLines().find((l) => new RegExp(`\\b${type} \\([^)]+\\): `).test(l));

    beforeEach(() => {
      availableClis = [];
    });

    it('prints an install hint for every registered adapter type', async () => {
      await handleStart('test-session', { detach: false });

      // fallbackOrder === AdapterRegistry.listTypes() === all mock adapters.
      for (const type of Object.keys(mockAdapters)) {
        expect(hintLineFor(type)).toBeDefined();
      }
    });

    it('points gemini at @google/gemini-cli (not the claude-code package)', async () => {
      await handleStart('test-session', { detach: false });
      const geminiLine = hintLineFor('gemini');

      expect(geminiLine).toBeDefined();
      expect(geminiLine).toContain('@google/gemini-cli');
      expect(geminiLine).not.toContain('@anthropic-ai/claude-code');
    });

    it('gives each CLI its own correct package (no copy-paste drift)', async () => {
      await handleStart('test-session', { detach: false });

      expect(hintLineFor('claude')).toContain('@anthropic-ai/claude-code');
      expect(hintLineFor('codex')).toContain('@openai/codex');
      expect(hintLineFor('gemini')).toContain('@google/gemini-cli');
      // cursor ships via a curl installer, not npm.
      expect(hintLineFor('cursor')).toContain('cursor.com/install');
    });

    it('includes cursor in the guidance (binary cursor-agent)', async () => {
      await handleStart('test-session', { detach: false });
      const cursorLine = hintLineFor('cursor');

      expect(cursorLine).toBeDefined();
      expect(cursorLine).toContain('cursor-agent');
    });
  });

  it('should fallback to gemini if only gemini is available', async () => {
    availableClis = ['gemini'];

    const result = await handleStart('test-session', { detach: false });

    expect(result).toBe(0);
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("Falling back to 'gemini'")
    );
  });

  describe('adapter-resolved executable (agy %LOCALAPPDATA% case)', () => {
    const AGY_EXE = 'C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe';
    afterEach(() => {
      delete (mockAdapters as Record<string, unknown>).agy;
      vi.mocked(fs.existsSync).mockReturnValue(true);
    });

    it('agy not on PATH but adapter.resolveExecutable() → existing absolute path → starts', async () => {
      (mockAdapters as Record<string, unknown>).agy = { type: 'agy', command: 'agy', resolveExecutable: () => AGY_EXE };
      availableClis = []; // `which agy` fails
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p) === AGY_EXE || String(p) === '/tmp/test-workspace');

      const result = await handleStart('test-session', { detach: true, cli: 'agy' as any });

      expect(result).toBe(0);
      const { startSession } = await import('./logsession');
      expect(startSession).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ cli: 'agy' }));
    });

    it('resolveLaunchPrefix() is preferred over resolveExecutable()', async () => {
      (mockAdapters as Record<string, unknown>).agy = {
        type: 'agy', command: 'agy',
        resolveLaunchPrefix: () => [AGY_EXE],
        resolveExecutable: () => 'C:\\nowhere\\agy.exe',
      };
      availableClis = [];
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p) === AGY_EXE || String(p) === '/tmp/test-workspace');

      expect(await handleStart('test-session', { detach: true, cli: 'agy' as any })).toBe(0);
    });

    it('not on PATH and the resolved path does not exist → the "not in PATH" error naming the checked path', async () => {
      (mockAdapters as Record<string, unknown>).agy = { type: 'agy', command: 'agy', resolveExecutable: () => AGY_EXE };
      availableClis = [];
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p) === '/tmp/test-workspace');

      const result = await handleStart('test-session', { detach: true, cli: 'agy' as any });

      expect(result).toBe(1);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining(`CLI 'agy' (binary: '${AGY_EXE}') is not installed or not in PATH.`)
      );
    });

    it('both fail (bare name, no adapter resolution) → the unchanged "not in PATH" error', async () => {
      (mockAdapters as Record<string, unknown>).agy = { type: 'agy', command: 'agy' };
      availableClis = [];
      expect(await handleStart('test-session', { detach: true, cli: 'agy' as any })).toBe(1);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("CLI 'agy' (binary: 'agy') is not installed or not in PATH.")
      );
    });

    it('auto-fallback scan picks a candidate available only through resolveExecutable()', async () => {
      (mockAdapters as Record<string, unknown>).agy = { type: 'agy', command: 'agy', resolveExecutable: () => AGY_EXE };
      availableClis = []; // nothing on PATH, incl. the default claude
      vi.mocked(fs.existsSync).mockImplementation((p) => String(p) === AGY_EXE || String(p) === '/tmp/test-workspace');
      // Fresh config (earlier --cli tests persist `cli` onto the shared mock object).
      vi.mocked(getSession).mockReturnValueOnce({ name: 'test-session', workspace: '/tmp/test-workspace' } as any);

      const result = await handleStart('test-session', { detach: true });

      expect(result).toBe(0);
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Falling back to 'agy'"));
      const { startSession } = await import('./logsession');
      expect(startSession).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ cli: 'agy' }));
    });

    it('resolveExecutable() returning the bare name keeps the PATH check (on PATH → starts)', async () => {
      (mockAdapters as Record<string, unknown>).agy = { type: 'agy', command: 'agy', resolveExecutable: () => 'agy' };
      availableClis = ['agy'];
      expect(await handleStart('test-session', { detach: true, cli: 'agy' as any })).toBe(0);
    });
  });
});

/**
 * Regression: a newly auto-created session config must NOT survive a failed
 * prerequisite/launch (no "classified but never launched" orphan). Existing
 * sessions being re-started must NEVER be deleted. Error output is preserved.
 */
describe('handleStart new-session rollback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  // Make handleStart treat this run as a brand-new session (getSession → null).
  const asNewSession = () => vi.mocked(getSession).mockReturnValueOnce(null);

  it('NEW session + no AI CLI → rolls back (deleteSession) and returns 1, still errors', async () => {
    asNewSession();
    availableClis = []; // no CLI at all

    const result = await handleStart('new-orphan', { detach: false });

    expect(result).toBe(1);
    // rollback fired for the just-created config
    expect(deleteSession).toHaveBeenCalledWith('new-orphan');
    // error message preserved (not silent)
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('No AI CLI found')
    );
    // launch never attempted
    const { startSession } = await import('./logsession');
    expect(startSession).not.toHaveBeenCalled();
  });

  it('NEW session + explicit --cli missing → rolls back and returns 1', async () => {
    asNewSession();
    availableClis = ['codex']; // user asks for claude, only codex present

    const result = await handleStart('new-orphan', {
      detach: false,
      cli: 'claude' as never,
    });

    expect(result).toBe(1);
    expect(deleteSession).toHaveBeenCalledWith('new-orphan');
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("CLI 'claude'")
    );
  });

  it('NEW session + missing workspace → rolls back and returns 1', async () => {
    asNewSession();
    availableClis = ['claude'];
    // workspace existence check is the first fs.existsSync call in handleStart
    vi.mocked(fs.existsSync).mockReturnValueOnce(false);

    const result = await handleStart('new-orphan', {
      detach: false,
      workspace: '/no/such/dir',
    });

    expect(result).toBe(1);
    expect(deleteSession).toHaveBeenCalledWith('new-orphan');
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('Workspace does not exist')
    );
  });

  it('NEW session + launch fails (startSession returns 1, e.g. tmux missing) → rolls back', async () => {
    asNewSession();
    availableClis = ['claude'];
    const { startSession } = await import('./logsession');
    vi.mocked(startSession).mockResolvedValueOnce(1);

    const result = await handleStart('new-orphan', { detach: true, cli: 'claude' as never });

    expect(startSession).toHaveBeenCalled();
    expect(result).toBe(1);
    expect(deleteSession).toHaveBeenCalledWith('new-orphan');
  });

  it('NEW session happy path → does NOT roll back', async () => {
    asNewSession();
    availableClis = ['claude'];
    const { startSession } = await import('./logsession');
    vi.mocked(startSession).mockResolvedValueOnce(0);

    const result = await handleStart('new-ok', { detach: true, cli: 'claude' as never });

    expect(result).toBe(0);
    expect(startSession).toHaveBeenCalled();
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it('EXISTING session + no AI CLI → does NOT delete (no rollback)', async () => {
    // default getSession mock returns an existing session (isNewSession=false)
    availableClis = [];

    const result = await handleStart('test-session', { detach: false });

    expect(result).toBe(1);
    expect(deleteSession).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('No AI CLI found')
    );
  });

  it('EXISTING session + launch fails → does NOT delete (no rollback)', async () => {
    availableClis = ['claude'];
    const { startSession } = await import('./logsession');
    vi.mocked(startSession).mockResolvedValueOnce(1);

    const result = await handleStart('test-session', { detach: true, cli: 'claude' as never });

    expect(result).toBe(1);
    expect(deleteSession).not.toHaveBeenCalled();
  });
});
