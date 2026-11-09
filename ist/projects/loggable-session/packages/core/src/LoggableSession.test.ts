/**
 * @ist/loggable-core - Tests for LoggableSession preflight checks
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as child_process from 'child_process';
import type { ISessionRegistry } from './registry/ISessionRegistry';

// Track which binaries are "available"
let availableBinaries: string[] = [];

// Mock child_process
// tmux-dip (a), executor seam (ii): the tmux preflight now goes through terminal-backend
// isAvailable() = execFile('which', ['tmux']) (argv). The execFile mock answers from the same
// availableBinaries table the execSync('which <bin>') mock uses.
vi.mock('child_process', () => ({
  execSync: vi.fn(),
  exec: vi.fn(),
  spawn: vi.fn(),
  execFile: Object.assign(vi.fn(), {
    [Symbol.for('nodejs.util.promisify.custom')]: (file: string, args: string[]) => {
      if (file === 'which') {
        return availableBinaries.includes(args[0])
          ? Promise.resolve({ stdout: `/usr/bin/${args[0]}\n`, stderr: '' })
          : Promise.reject(Object.assign(new Error(`${args[0]} not found`), { code: 1 }));
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    },
  }),
}));

// tmux-dip :178 (approved): the CLI preflight is an in-process PATH lookup (find-executable).
// Its answer comes from the same availableBinaries table the 'which <bin>' mock used.
vi.mock('./find-executable', () => ({
  findExecutable: (name: string) => (availableBinaries.includes(name) ? `/usr/bin/${name}` : null),
}));

// Mock util — narrowed: honor a function's promisify.custom (the execFile mock above, used by
// the inlined terminal-backend executor); anything else keeps the previous stub.
vi.mock('util', () => ({
  promisify: vi.fn((fn: any) => fn?.[Symbol.for('nodejs.util.promisify.custom')] ?? vi.fn()),
}));

// Mock utils - prevent real tmux calls
vi.mock('./utils', () => ({
  createTimestamp: vi.fn().mockReturnValue('20260504_120000'),
  getISOTimestamp: vi.fn().mockReturnValue('2026-05-04T12:00:00Z'),
  tmuxSessionExists: vi.fn().mockReturnValue(false),
}));

// Mock adapter-shim
// Provides both get() (error-centralization path: buildArgv/start sessionId)
// and tryGet() (soft preflight path). Adapters are resolved per CLI type so the
// preflight `<probe> <command>` check sees the correct binary name.
const ADAPTER_COMMANDS: Record<string, string> = {
  claude: 'claude',
  codex: 'codex',
  cursor: 'cursor-agent',
  gemini: 'gemini',
  copilot: 'copilot',
};
function makeMockAdapter(type: string) {
  const command = ADAPTER_COMMANDS[type] ?? type;
  return {
    type,
    command,
    defaultArgs: [],
    buildArgs: vi.fn().mockReturnValue([command]),
    buildCommand: vi.fn().mockReturnValue(command),
    generateSessionId: vi.fn().mockResolvedValue('mock-session-id'),
    getDisplayConfig: vi.fn().mockReturnValue({ color: '#fff', icon: '>' }),
    getStartupPromptHandlers: vi.fn().mockReturnValue([]),
  };
}
vi.mock('./adapter-shim', () => ({
  AdapterRegistry: {
    // get() mirrors adapters-core 0.4.2: returns adapter, throws rich error if missing.
    get: vi.fn((type: string) => {
      if (type in ADAPTER_COMMANDS) return makeMockAdapter(type);
      throw new Error(`Adapter '${type}' not found. Available: ${Object.keys(ADAPTER_COMMANDS).join(', ')}.`);
    }),
    tryGet: vi.fn((type: string) =>
      type in ADAPTER_COMMANDS ? makeMockAdapter(type) : undefined
    ),
  },
}));

// Mock @ist/terminal-display
vi.mock('@ist/terminal-display', () => ({
  applySessionDisplay: vi.fn(),
  getProcessTitle: vi.fn((name: string, cliType = 'claude') => `<${cliType}>${name}`),
}));

// Mock config
vi.mock('./config', () => ({
  getProcessorType: vi.fn().mockReturnValue('simple'),
}));

// Mock processors
vi.mock('./processors/ProcessorFactory', () => ({
  ProcessorFactory: {
    create: vi.fn(),
  },
}));

// We don't need to mock FileSystemRegistry since we'll pass our own registry

import { LoggableSession } from './LoggableSession';

function createMockRegistry(): ISessionRegistry {
  return {
    getAppDir: vi.fn().mockReturnValue('/tmp/ist-test'),
    getLogsDir: vi.fn().mockReturnValue('/tmp/ist-test/logs'),
    getSessionsDir: vi.fn().mockReturnValue('/tmp/ist-test/sessions'),
    getConfigPath: vi.fn().mockReturnValue('/tmp/ist-test/config.json'),
    getTmuxPrefix: vi.fn().mockReturnValue('ist'),
    initAppDir: vi.fn(),
    loadConfig: vi.fn().mockReturnValue({}),
    saveConfig: vi.fn(),
    loadMetadata: vi.fn().mockReturnValue(null),
    saveMetadata: vi.fn(),
    loadActiveSession: vi.fn().mockReturnValue(null),
    saveActiveSession: vi.fn(),
    removeActiveSession: vi.fn(),
    getProfilesDir: vi.fn().mockReturnValue('/tmp/ist-test/profiles'),
    loadProfile: vi.fn().mockReturnValue(null),
    saveProfile: vi.fn(),
    listProfiles: vi.fn().mockReturnValue([]),
    deleteProfile: vi.fn(),
  };
}

describe('LoggableSession preflight checks', () => {
  beforeEach(() => {
    availableBinaries = [];
    vi.clearAllMocks();

    // Reset rate limiting between tests
    (LoggableSession as any).lastStartAttempt?.clear?.();

    vi.mocked(child_process.execSync).mockImplementation((cmd: string) => {
      const cmdStr = String(cmd);
      if (cmdStr.startsWith('which ')) {
        const binary = cmdStr.replace('which ', '');
        if (availableBinaries.includes(binary)) {
          return Buffer.from(`/usr/bin/${binary}`);
        }
        throw new Error(`${binary} not found`);
      }
      return Buffer.from('');
    });
  });

  it('should throw error when tmux is not installed', async () => {
    availableBinaries = ['claude'];

    const session = new LoggableSession('test-session', createMockRegistry());

    await expect(session.start()).rejects.toThrow('tmux is not installed');
    // Re-create to avoid rate limiting
    (LoggableSession as any).lastStartAttempt?.clear?.();
    const session2 = new LoggableSession('test-session2', createMockRegistry());
    await expect(session2.start()).rejects.toThrow('brew install tmux');
  });

  it('should throw error when CLI binary is not installed', async () => {
    availableBinaries = ['tmux'];

    const session = new LoggableSession('test-cli-check', createMockRegistry());

    await expect(session.start()).rejects.toThrow('is not installed or not in PATH');
  });

  it('should throw error with specific CLI name when custom cliType is missing', async () => {
    availableBinaries = ['tmux'];

    const session = new LoggableSession('test-codex-check', createMockRegistry());

    await expect(session.start({ cliType: 'codex' })).rejects.toThrow(
      "CLI binary 'codex' is not installed or not in PATH"
    );
  });

  it('should pass preflight checks when both tmux and CLI are available', async () => {
    availableBinaries = ['tmux', 'claude'];

    const session = new LoggableSession('test-pass-preflight', createMockRegistry());

    // start() will pass preflight but may fail later (tmux session creation etc.)
    try {
      await session.start();
    } catch (e: any) {
      // Should NOT be a preflight error
      expect(e.message).not.toContain('tmux is not installed');
      expect(e.message).not.toContain('is not installed or not in PATH');
    }
  });

  it('should check cursor-agent binary for cursor CLI type', async () => {
    availableBinaries = ['tmux']; // cursor-agent NOT available

    const session = new LoggableSession('test-cursor-check', createMockRegistry());

    await expect(session.start({ cliType: 'cursor' })).rejects.toThrow(
      "CLI binary 'cursor-agent' is not installed or not in PATH"
    );
  });

  // win-dev: adapter launch prefix (resolveLaunchPrefix, duck-typed) overrides the PATH lookup.
  it('uses adapter resolveLaunchPrefix()[0] (absolute path) and names it in the error', async () => {
    availableBinaries = ['tmux', 'claude'];
    const { AdapterRegistry } = await import('./adapter-shim');
    const missing = '/nonexistent/agy/bin/agy';
    vi.mocked(AdapterRegistry.tryGet).mockReturnValueOnce({
      ...makeMockAdapter('claude'),
      resolveLaunchPrefix: () => [missing],
    } as any);

    const session = new LoggableSession('test-prefix-check', createMockRegistry());

    await expect(session.start()).rejects.toThrow(
      `CLI binary '${missing}' is not installed or not in PATH`
    );
  });

  it('uses adapter resolveExecutable() when there is no launch prefix and names it in the error', async () => {
    availableBinaries = ['tmux', 'claude'];
    const { AdapterRegistry } = await import('./adapter-shim');
    const missing = 'C:\\nonexistent\\agy\\bin\\agy.exe';
    vi.mocked(AdapterRegistry.tryGet).mockReturnValueOnce({
      ...makeMockAdapter('claude'),
      resolveExecutable: () => missing,
    } as any);

    const session = new LoggableSession('test-resolve-exe', createMockRegistry());

    await expect(session.start()).rejects.toThrow(
      `CLI binary '${missing}' is not installed or not in PATH`
    );
  });

  it('falls back to adapter.command when resolveLaunchPrefix throws', async () => {
    availableBinaries = ['tmux'];
    const { AdapterRegistry } = await import('./adapter-shim');
    vi.mocked(AdapterRegistry.tryGet).mockReturnValueOnce({
      ...makeMockAdapter('claude'),
      resolveLaunchPrefix: () => { throw new Error('boom'); },
    } as any);

    const session = new LoggableSession('test-prefix-throw', createMockRegistry());

    await expect(session.start()).rejects.toThrow(
      "CLI binary 'claude' is not installed or not in PATH"
    );
  });
});
