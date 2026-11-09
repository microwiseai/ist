/**
 * @ist/sesh CLI - Passthrough tests
 * Tests passthrough command detection and routing
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock dependencies
vi.mock('@ist/sesh-session', () => ({
  attachSession: vi.fn().mockResolvedValue(0),
  stopSession: vi.fn().mockResolvedValue(0),
  passthrough: vi.fn().mockResolvedValue(0),
}));

vi.mock('@ist/loggable-core', () => ({
  LoggableSession: {
    showLogs: vi.fn(),
  },
  createRegistryFromWorkspace: vi.fn().mockReturnValue({}),
}));

import { isPassthroughCommand, passthrough, PASSTHROUGH_COMMANDS } from './passthrough';
import { attachSession, stopSession } from '@ist/sesh-session';
import { LoggableSession } from '@ist/loggable-core';

describe('passthrough', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('PASSTHROUGH_COMMANDS', () => {
    it('should include attach, stop, kill, logs', () => {
      expect(PASSTHROUGH_COMMANDS).toContain('attach');
      expect(PASSTHROUGH_COMMANDS).toContain('stop');
      expect(PASSTHROUGH_COMMANDS).toContain('kill');
      expect(PASSTHROUGH_COMMANDS).toContain('logs');
    });
  });

  describe('isPassthroughCommand', () => {
    it('should return true for passthrough commands', () => {
      expect(isPassthroughCommand('attach')).toBe(true);
      expect(isPassthroughCommand('stop')).toBe(true);
      expect(isPassthroughCommand('kill')).toBe(true);
      expect(isPassthroughCommand('logs')).toBe(true);
    });

    it('should return false for non-passthrough commands', () => {
      expect(isPassthroughCommand('create')).toBe(false);
      expect(isPassthroughCommand('list')).toBe(false);
      expect(isPassthroughCommand('show')).toBe(false);
      expect(isPassthroughCommand('delete')).toBe(false);
      expect(isPassthroughCommand('unknown')).toBe(false);
    });
  });

  describe('passthrough function', () => {
    it('should handle attach command', async () => {
      const result = await passthrough(['attach', 'my-session']);

      expect(attachSession).toHaveBeenCalledWith('my-session');
      expect(result).toBe(0);
    });

    it('should handle stop command', async () => {
      const result = await passthrough(['stop', 'my-session']);

      expect(stopSession).toHaveBeenCalledWith('my-session');
      expect(result).toBe(0);
    });

    it('should handle kill command (same as stop)', async () => {
      const result = await passthrough(['kill', 'my-session']);

      expect(stopSession).toHaveBeenCalledWith('my-session');
      expect(result).toBe(0);
    });

    it('should handle logs command', async () => {
      const result = await passthrough(['logs', 'my-session']);

      expect(LoggableSession.showLogs).toHaveBeenCalledWith('my-session', expect.anything());
      expect(result).toBe(0);
    });

    it('should return 1 when session name is missing', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const result = await passthrough(['attach']);

      expect(result).toBe(1);
      expect(consoleErrorSpy).toHaveBeenCalled();

      consoleErrorSpy.mockRestore();
    });

    it('should handle logs error gracefully', async () => {
      vi.mocked(LoggableSession.showLogs).mockImplementation(() => {
        throw new Error('Logs not found');
      });

      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const result = await passthrough(['logs', 'error-session']);

      expect(result).toBe(1);
      expect(consoleErrorSpy).toHaveBeenCalled();

      consoleErrorSpy.mockRestore();
    });
  });
});
