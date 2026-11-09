/**
 * @ist/sesh-session - Unit tests for logsession integration
 * Tests isTmuxSessionRunning and startSession with mocks
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Create mock functions that persist across tests
const mockStart = vi.fn().mockResolvedValue(undefined);
const mockAttach = vi.fn().mockResolvedValue(undefined);
const mockStop = vi.fn().mockResolvedValue(undefined);

// Mock external dependencies
vi.mock('@ist/loggable-core', () => {
  // Use a proper class for LoggableSession mock
  const MockLoggableSession = class {
    name: string;
    constructor(name: string) {
      this.name = name;
    }
    async start(options?: any) {
      return mockStart(options);
    }
    async attach() {
      return mockAttach();
    }
    async stop() {
      return mockStop();
    }
  };

  return {
    LoggableSession: MockLoggableSession,
    createRegistryFromWorkspace: vi.fn().mockReturnValue({
      loadProfile: vi.fn().mockReturnValue(null),
      loadActiveSession: vi.fn().mockReturnValue(null),
    }),
    tmuxSessionExists: vi.fn(),
  };
});

vi.mock('@ist/terminal-display', () => ({
  setProcessTitle: vi.fn(),
  resetTerminalTabTitle: vi.fn(),
}));

import { isTmuxSessionRunning, startSession, attachSession, stopSession } from './logsession';
import { tmuxSessionExists, createRegistryFromWorkspace } from '@ist/loggable-core';
import { resetTerminalTabTitle } from '@ist/terminal-display';

describe('logsession', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStart.mockResolvedValue(undefined);
    mockAttach.mockResolvedValue(undefined);
    mockStop.mockResolvedValue(undefined);
    // Default: session exists (for attach/stop tests)
    vi.mocked(tmuxSessionExists).mockResolvedValue(true);
  });

  describe('isTmuxSessionRunning', () => {
    it('should check for tmux session with ist-- prefix', async () => {
      vi.mocked(tmuxSessionExists).mockResolvedValue(false);

      const result = await isTmuxSessionRunning('my-session');

      expect(tmuxSessionExists).toHaveBeenCalledWith('ist--my-session');
      expect(result).toBe(false);
    });

    it('should return true when session exists', async () => {
      vi.mocked(tmuxSessionExists).mockResolvedValue(true);

      const result = await isTmuxSessionRunning('active-session');

      expect(result).toBe(true);
    });
  });

  describe('startSession', () => {
    it('should start session with default options', async () => {
      const config = { name: 'test-session' };
      const result = await startSession(config);

      expect(mockStart).toHaveBeenCalled();
      expect(result).toBe(0);
    });

    it('should reset the terminal tab title after start returns (detach/exit)', async () => {
      const config = { name: 'reset-session' };

      await startSession(config);

      // Outer terminal title must be reset when the interactive attach returns,
      // so ${sequence}-based tabs fall back to the shell name.
      expect(resetTerminalTabTitle).toHaveBeenCalledTimes(1);
    });

    it('should reset the terminal tab title even when start fails', async () => {
      mockStart.mockRejectedValue(new Error('boom'));
      const config = { name: 'reset-on-error' };

      const result = await startSession(config);

      expect(result).toBe(1);
      expect(resetTerminalTabTitle).toHaveBeenCalledTimes(1);
    });

    it('should start session with cli option', async () => {
      const config = { name: 'cursor-session', cli: 'cursor' as const };
      const result = await startSession(config, { cli: 'cursor' });

      expect(result).toBe(0);
    });

    it('should start session in detach mode', async () => {
      const config = { name: 'bg-session' };

      await startSession(config, { detach: true });

      expect(mockStart).toHaveBeenCalledWith(
        expect.objectContaining({ detach: true })
      );
    });

    it('passes the loaded profile (incl. sessionRole) to start unchanged — status bar identity source', async () => {
      // The tmux status bar shows <profile> · <role>. loggable-core's start() reads
      // profile.name + profile.sessionRole (the role SSOT); sesh must forward the loaded profile
      // object verbatim — no role derivation or rewriting on the sesh side.
      const loaded = { name: 'demo-worker', sessionRole: 'worker' };
      const loadProfile = vi.fn().mockReturnValue(loaded);
      vi.mocked(createRegistryFromWorkspace).mockReturnValueOnce({ loadProfile } as any);

      await startSession({ name: 'role-session', profile: 'demo-worker' }, { detach: true });

      expect(loadProfile).toHaveBeenCalledWith('demo-worker');
      const opts = mockStart.mock.calls[0][0];
      expect(opts.profile).toBe(loaded);
      expect(opts.profile.sessionRole).toBe('worker');
    });

    it('no profile configured -> start receives profile undefined (identity omitted)', async () => {
      await startSession({ name: 'no-profile' });

      expect(mockStart.mock.calls[0][0].profile).toBeUndefined();
    });

    it('parent AI-CLI markers are absent from process.env during start() and restored after', async () => {
      const saved = { ...process.env };
      process.env.CLAUDECODE = '1';
      process.env.CLAUDE_CODE_CHILD_SESSION = '1';
      process.env.CLAUDE_CODE_USE_BEDROCK = 'keep';
      let seen: Record<string, string | undefined> = {};
      mockStart.mockImplementation(async () => {
        seen = {
          CLAUDECODE: process.env.CLAUDECODE,
          CLAUDE_CODE_CHILD_SESSION: process.env.CLAUDE_CODE_CHILD_SESSION,
          CLAUDE_CODE_USE_BEDROCK: process.env.CLAUDE_CODE_USE_BEDROCK,
        };
      });
      try {
        await startSession({ name: 'env-session' }, { detach: true });
        expect(seen).toEqual({ CLAUDECODE: undefined, CLAUDE_CODE_CHILD_SESSION: undefined, CLAUDE_CODE_USE_BEDROCK: 'keep' });
        expect(process.env.CLAUDECODE).toBe('1');
        expect(process.env.CLAUDE_CODE_CHILD_SESSION).toBe('1');
      } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
      }
    });

    it('ISESH_DEBUG prints the names of the markers not passed on', async () => {
      const had = { c: process.env.CLAUDECODE, d: process.env.ISESH_DEBUG };
      process.env.CLAUDECODE = '1';
      process.env.ISESH_DEBUG = '1';
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockStart.mockResolvedValue(undefined);
      try {
        await startSession({ name: 'env-debug' }, { detach: true });
        expect(err).toHaveBeenCalledWith(expect.stringMatching(/^\[debug\] parent CLI env markers not passed on: .*\bCLAUDECODE\b/));
      } finally {
        err.mockRestore();
        if (had.c === undefined) delete process.env.CLAUDECODE; else process.env.CLAUDECODE = had.c;
        if (had.d === undefined) delete process.env.ISESH_DEBUG; else process.env.ISESH_DEBUG = had.d;
      }
    });

    it('markers are restored even when start() fails', async () => {
      const had = process.env.CLAUDECODE;
      process.env.CLAUDECODE = '1';
      mockStart.mockRejectedValue(new Error('Failed'));
      try {
        expect(await startSession({ name: 'env-fail' })).toBe(1);
        expect(process.env.CLAUDECODE).toBe('1');
      } finally {
        if (had === undefined) delete process.env.CLAUDECODE;
        else process.env.CLAUDECODE = had;
      }
    });

    it('should return 1 on error', async () => {
      mockStart.mockRejectedValue(new Error('Failed'));

      const config = { name: 'error-session' };
      const result = await startSession(config);

      expect(result).toBe(1);
    });
  });

  describe('attachSession', () => {
    it('should attach to session', async () => {
      const result = await attachSession('my-session');

      expect(mockAttach).toHaveBeenCalled();
      expect(result).toBe(0);
    });

    it('should reset the terminal tab title after attach returns (detach/exit)', async () => {
      await attachSession('my-session');

      expect(resetTerminalTabTitle).toHaveBeenCalledTimes(1);
    });

    it('should NOT reset the title when the session is not running (never attached)', async () => {
      vi.mocked(tmuxSessionExists).mockResolvedValue(false);

      await attachSession('not-running');

      // We never set the title (no attach happened), so nothing to reset.
      expect(resetTerminalTabTitle).not.toHaveBeenCalled();
    });

    it('should return 1 when session not running', async () => {
      vi.mocked(tmuxSessionExists).mockResolvedValue(false);

      const result = await attachSession('not-running');

      expect(mockAttach).not.toHaveBeenCalled();
      expect(result).toBe(1);
    });

    it('should return 1 on attach error', async () => {
      mockAttach.mockRejectedValue(new Error('Cannot attach'));

      const result = await attachSession('error-session');
      expect(result).toBe(1);
    });
  });

  describe('stopSession', () => {
    it('should stop session', async () => {
      const result = await stopSession('running-session');

      expect(mockStop).toHaveBeenCalled();
      expect(result).toBe(0);
    });

    it('should return 1 when session not running', async () => {
      vi.mocked(tmuxSessionExists).mockResolvedValue(false);

      const result = await stopSession('not-running');

      expect(mockStop).not.toHaveBeenCalled();
      expect(result).toBe(1);
    });

    it('should return 1 on stop error', async () => {
      mockStop.mockRejectedValue(new Error('Cannot stop'));

      const result = await stopSession('error-session');
      expect(result).toBe(1);
    });
  });
});
