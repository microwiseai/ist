/**
 * @ist/sesh-session - Unit tests for session CRUD operations
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

// Mock @ist/sesh-core - matches actual core paths
const TMP_PREFIX = 'sesh-test-sessions-';
const TEST_DIR = await vi.hoisted(async () => (await import('../test/tmp')).makeTmp('sesh-test-sessions-'));

vi.mock('@ist/sesh-core', () => {
  const testDir = TEST_DIR;
  return {
    IST_BASE: testDir,
    SETTABLE_CONFIG_FIELDS: ['profile', 'workspace', 'cli'] as const,
    getLogsDir: () => path.join(testDir, 'logs'),
    getSessionConfigPath: (name: string) =>
      path.join(testDir, 'configs', `${name}.json`),
    getSessionPromptsDir: (name: string) =>
      path.join(testDir, 'prompts', name),
    getSessionLogsDir: (name: string) => path.join(testDir, 'logs', name),
    ok: <T>(data: T) => ({ success: true as const, data }),
    err: (error: string) => ({ success: false as const, error }),
  };
});

// F1: mock @ist/terminal-backend so the win32 rename-delegation branch of renameTmuxSession can be
// asserted without a real ConPTY daemon (hoisted spies so the vi.mock factory can close over them).
const backendMocks = vi.hoisted(() => ({
  hasSession: vi.fn(),
  renameSession: vi.fn(),
  pickBackend: vi.fn(),
}));
vi.mock('@ist/terminal-backend', () => ({
  pickBackend: (...args: unknown[]) => {
    backendMocks.pickBackend(...args);
    return { hasSession: backendMocks.hasSession, renameSession: backendMocks.renameSession };
  },
}));

import { removeTmp, resetTmp } from '../test/tmp';
import {
  sessionExists,
  getSession,
  saveSession,
  listSessions,
  deleteSession,
  createSession,
  archiveSession,
  setSessionField,
  renameSession,
} from './session';

const CONFIGS_DIR = path.join(TEST_DIR, 'configs');
const STATE_DIR = path.join(TEST_DIR, 'state');
const PROMPTS_DIR = path.join(TEST_DIR, 'prompts');
const LOGS_DIR = path.join(TEST_DIR, 'logs');
const SESSIONS_DIR = path.join(TEST_DIR, 'sessions');

describe('session CRUD', () => {
  beforeEach(() => {
    // Fresh contents in this file's own mkdtemp dir (guarded delete).
    resetTmp(TEST_DIR, TMP_PREFIX);
    // Create all required directories
    fs.mkdirSync(CONFIGS_DIR, { recursive: true });
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.mkdirSync(PROMPTS_DIR, { recursive: true });
    fs.mkdirSync(LOGS_DIR, { recursive: true });
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  });

  afterAll(() => {
    removeTmp(TEST_DIR, TMP_PREFIX);
  });

  describe('sessionExists', () => {
    it('should return false for non-existent session', () => {
      expect(sessionExists('nonexistent')).toBe(false);
    });

    it('should return true for existing session', () => {
      fs.writeFileSync(
        path.join(CONFIGS_DIR, 'test-session.json'),
        JSON.stringify({ name: 'test-session' })
      );
      expect(sessionExists('test-session')).toBe(true);
    });
  });

  describe('getSession', () => {
    it('should return null for non-existent session', () => {
      expect(getSession('nonexistent')).toBeNull();
    });

    it('should return session config for existing session', () => {
      const config = { name: 'my-session', profile: 'dev' };
      fs.writeFileSync(
        path.join(CONFIGS_DIR, 'my-session.json'),
        JSON.stringify(config)
      );

      const result = getSession('my-session');
      expect(result).toEqual(config);
    });
  });

  describe('saveSession', () => {
    it('should save session config to file', () => {
      const config = { name: 'new-session', workspace: '/home/user/project' };
      const result = saveSession(config);

      expect(result.success).toBe(true);
      const filePath = path.join(CONFIGS_DIR, 'new-session.json');
      expect(fs.existsSync(filePath)).toBe(true);

      const saved = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      expect(saved).toEqual(config);
    });
  });

  describe('listSessions', () => {
    it('should return empty array when no sessions', () => {
      const sessions = listSessions();
      expect(sessions).toEqual([]);
    });

    it('should return list of session names', () => {
      // listSessions reads directories from logsDir (for log directories)
      fs.mkdirSync(path.join(LOGS_DIR, 'session1'), { recursive: true });
      fs.mkdirSync(path.join(LOGS_DIR, 'session2'), { recursive: true });

      const sessions = listSessions();
      expect(sessions).toContain('session1');
      expect(sessions).toContain('session2');
      expect(sessions).toHaveLength(2);
    });

    it('should ignore non-directory entries', () => {
      fs.mkdirSync(path.join(LOGS_DIR, 'session1'), { recursive: true });
      fs.writeFileSync(path.join(LOGS_DIR, 'readme.txt'), 'readme');

      const sessions = listSessions();
      expect(sessions).toEqual(['session1']);
    });
  });

  describe('deleteSession', () => {
    it('should return error for non-existent session', () => {
      const result = deleteSession('nonexistent');
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('not found');
      }
    });

    it('should delete existing session config', () => {
      const configPath = path.join(CONFIGS_DIR, 'to-delete.json');
      fs.writeFileSync(configPath, JSON.stringify({ name: 'to-delete' }));

      const result = deleteSession('to-delete');
      expect(result.success).toBe(true);
      expect(fs.existsSync(configPath)).toBe(false);
    });

    it('removes the stale active-session file and never touches state files', () => {
      fs.mkdirSync(SESSIONS_DIR, { recursive: true });
      const files = {
        config: path.join(CONFIGS_DIR, 'gap.json'),
        state: path.join(STATE_DIR, 'gap.json'),
        meta: path.join(STATE_DIR, 'gap.meta.json'),
        active: path.join(SESSIONS_DIR, 'gap.json'),
      };
      for (const f of Object.values(files)) fs.writeFileSync(f, '{}');

      const result = deleteSession('gap');
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual({ config: true, prompts: false, logs: false, activeFile: true });
      }
      expect(fs.existsSync(files.config)).toBe(false);
      expect(fs.existsSync(files.active)).toBe(false);
      // state files are not isesh's: left in place
      expect(fs.existsSync(files.state)).toBe(true);
      expect(fs.existsSync(files.meta)).toBe(true);
    });

    it('--config-only keeps state, meta and active file', () => {
      fs.mkdirSync(SESSIONS_DIR, { recursive: true });
      fs.writeFileSync(path.join(CONFIGS_DIR, 'co.json'), '{}');
      fs.writeFileSync(path.join(STATE_DIR, 'co.meta.json'), '{}');
      fs.writeFileSync(path.join(SESSIONS_DIR, 'co.json'), '{}');
      const result = deleteSession('co', { configOnly: true });
      expect(result.success).toBe(true);
      expect(fs.existsSync(path.join(STATE_DIR, 'co.meta.json'))).toBe(true);
      expect(fs.existsSync(path.join(SESSIONS_DIR, 'co.json'))).toBe(true);
    });
  });

  describe('createSession', () => {
    it('should create new session with name only', () => {
      const result = createSession('minimal', {});

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.name).toBe('minimal');
      }
      expect(sessionExists('minimal')).toBe(true);
    });

    it('should create session with all options', () => {
      const result = createSession('full', {
        profile: 'prod',
        workspace: '/home/user/app',
        cli: 'cursor',
      });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual({
          name: 'full',
          profile: 'prod',
          workspace: '/home/user/app',
          cli: 'cursor',
        });
      }
    });

    it('should fail if session already exists', () => {
      createSession('duplicate', {});
      const result = createSession('duplicate', {});

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('already exists');
      }
    });

    it('should create session from archived session', () => {
      // Create and archive source session
      createSession('source', { profile: 'dev', workspace: '/old/path' });
      archiveSession('source');

      // Create new session from archived
      const result = createSession('derived', { from: 'source' });

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.profile).toBe('dev');
        expect(result.data.workspace).toBe('/old/path');
      }
    });

    it('should fail when creating from non-archived session', () => {
      createSession('active', { profile: 'dev' });

      const result = createSession('new', { from: 'active' });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('not archived');
      }
    });

    it('should fail when source session not found', () => {
      const result = createSession('new', { from: 'nonexistent' });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('not found');
      }
    });
  });

  describe('archiveSession', () => {
    it('should archive existing session', () => {
      createSession('to-archive', { profile: 'test' });
      const result = archiveSession('to-archive');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.archived).toBe(true);
        expect(result.data.archivedAt).toBeDefined();
      }
    });

    it('should fail for non-existent session', () => {
      const result = archiveSession('nonexistent');
      expect(result.success).toBe(false);
    });

    it('should fail for already archived session', () => {
      createSession('archived', {});
      archiveSession('archived');

      const result = archiveSession('archived');
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('already archived');
      }
    });
  });

  describe('setSessionField', () => {
    beforeEach(() => {
      createSession('editable', { profile: 'dev' });
    });

    it('should update profile field', () => {
      const result = setSessionField('editable', 'profile', 'prod');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.profile).toBe('prod');
      }
    });

    it('should update workspace field', () => {
      const result = setSessionField('editable', 'workspace', '/new/path');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.workspace).toBe('/new/path');
      }
    });

    it('should update cli as a top-level field (not in variables)', () => {
      const result = setSessionField('editable', 'cli', 'claude');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.cli).toBe('claude');
        expect(result.data.variables?.cli).toBeUndefined();
      }
    });

    it('should store custom fields in variables', () => {
      const result = setSessionField('editable', 'custom_key', 'custom_value');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.variables?.custom_key).toBe('custom_value');
      }
    });

    it('should fail for non-existent session', () => {
      const result = setSessionField('nonexistent', 'profile', 'test');
      expect(result.success).toBe(false);
    });
  });

  describe('renameSession', () => {
    beforeEach(() => {
      // Create a session with config
      fs.writeFileSync(
        path.join(CONFIGS_DIR, 'old-session.json'),
        JSON.stringify({ name: 'old-session', profile: 'dev' })
      );
    });

    it('should rename session config', async () => {
      const result = await renameSession('old-session', 'new-session');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.config).toBe(true);
      }

      // Old config should be gone
      expect(
        fs.existsSync(path.join(CONFIGS_DIR, 'old-session.json'))
      ).toBe(false);

      // New config should exist with updated name
      const newConfigPath = path.join(CONFIGS_DIR, 'new-session.json');
      expect(fs.existsSync(newConfigPath)).toBe(true);

      const newConfig = JSON.parse(fs.readFileSync(newConfigPath, 'utf-8'));
      expect(newConfig.name).toBe('new-session');
      expect(newConfig.profile).toBe('dev');
    });

    it('does not move state files (not owned by isesh)', async () => {
      fs.writeFileSync(
        path.join(STATE_DIR, 'old-session.json'),
        JSON.stringify({ key: 'value' })
      );

      const result = await renameSession('old-session', 'new-session');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).not.toHaveProperty('state');
      }

      expect(
        fs.existsSync(path.join(STATE_DIR, 'old-session.json'))
      ).toBe(true);
      expect(
        fs.existsSync(path.join(STATE_DIR, 'new-session.json'))
      ).toBe(false);
    });

    it('should rename prompts directory if exists', async () => {
      // Create prompts directory with a file
      fs.mkdirSync(path.join(PROMPTS_DIR, 'old-session'), { recursive: true });
      fs.writeFileSync(
        path.join(PROMPTS_DIR, 'old-session', 'test.md'),
        '# Test'
      );

      const result = await renameSession('old-session', 'new-session');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.prompts).toBe(true);
      }

      expect(fs.existsSync(path.join(PROMPTS_DIR, 'old-session'))).toBe(false);
      expect(fs.existsSync(path.join(PROMPTS_DIR, 'new-session'))).toBe(true);
      expect(
        fs.existsSync(path.join(PROMPTS_DIR, 'new-session', 'test.md'))
      ).toBe(true);
    });

    it('should rename logs directory if exists', async () => {
      // Create logs directory
      fs.mkdirSync(path.join(LOGS_DIR, 'old-session'), { recursive: true });
      fs.writeFileSync(
        path.join(LOGS_DIR, 'old-session', 'log.txt'),
        'log content'
      );

      const result = await renameSession('old-session', 'new-session');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.logs).toBe(true);
      }

      expect(fs.existsSync(path.join(LOGS_DIR, 'old-session'))).toBe(false);
      expect(fs.existsSync(path.join(LOGS_DIR, 'new-session'))).toBe(true);
    });

    it('should update metadata.json name field', async () => {
      // Create logs directory with metadata
      fs.mkdirSync(path.join(LOGS_DIR, 'old-session'), { recursive: true });
      fs.writeFileSync(
        path.join(LOGS_DIR, 'old-session', 'metadata.json'),
        JSON.stringify({ name: 'old-session', started_at: '2026-01-01' })
      );

      const result = await renameSession('old-session', 'new-session');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.metadata).toBe(true);
      }

      const metadataPath = path.join(LOGS_DIR, 'new-session', 'metadata.json');
      expect(fs.existsSync(metadataPath)).toBe(true);

      const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf-8'));
      expect(metadata.name).toBe('new-session');
    });

    it('should rename active session file if exists', async () => {
      // Create active session file
      fs.writeFileSync(
        path.join(SESSIONS_DIR, 'old-session.json'),
        JSON.stringify({
          tmux_session: 'ist--old-session',
          log_dir: path.join(TEST_DIR, 'logs', 'old-session'),
        })
      );

      const result = await renameSession('old-session', 'new-session');

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.activeSession).toBe(true);
      }

      expect(
        fs.existsSync(path.join(SESSIONS_DIR, 'old-session.json'))
      ).toBe(false);

      const newPath = path.join(SESSIONS_DIR, 'new-session.json');
      expect(fs.existsSync(newPath)).toBe(true);

      const activeSession = JSON.parse(fs.readFileSync(newPath, 'utf-8'));
      expect(activeSession.tmux_session).toBe('ist--new-session');
      expect(activeSession.log_dir).toBe(
        path.join(TEST_DIR, 'logs', 'new-session')
      );
    });

    it('should fail if new name already exists', async () => {
      // Create target session
      fs.writeFileSync(
        path.join(CONFIGS_DIR, 'new-session.json'),
        JSON.stringify({ name: 'new-session' })
      );

      const result = await renameSession('old-session', 'new-session');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('already exists');
      }
    });

    it('win32: delegates the live rename to backend.renameSession(oldTmux, newTmux, newLogFile)', async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      backendMocks.hasSession.mockReset().mockResolvedValue(true);
      backendMocks.renameSession.mockReset().mockResolvedValue(undefined);
      backendMocks.pickBackend.mockReset();
      try {
        // Active session with a current_log_file → newLogFile must be derived under the new log dir.
        fs.mkdirSync(SESSIONS_DIR, { recursive: true });
        fs.writeFileSync(
          path.join(SESSIONS_DIR, 'old-session.json'),
          JSON.stringify({
            tmux_session: 'ist--old-session',
            current_log_file: '20260101_00-00-00.txt',
          })
        );

        const result = await renameSession('old-session', 'new-session');

        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data.tmux).toBe(true);
        }
        // prefix '' + autoStartDaemon:false — a rename must never spawn a daemon.
        // tmux-dip: one unified pickBackend call — exact object (conpty unchanged; tmux options
        // are the byte-identical legacy convention, see rename-tmux.golden.test.ts).
        expect(backendMocks.pickBackend).toHaveBeenCalledWith({
          tmux: { prefix: '', quoteTarget: false },
          conpty: { prefix: '', autoStartDaemon: false },
        });
        expect(backendMocks.hasSession).toHaveBeenCalledWith({ session: 'ist--old-session' });
        expect(backendMocks.renameSession).toHaveBeenCalledWith(
          { session: 'ist--old-session' },
          'ist--new-session',
          path.join(LOGS_DIR, 'new-session', '20260101_00-00-00.txt')
        );
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      }
    });

    it('should fail if old session does not exist', async () => {
      const result = await renameSession('nonexistent', 'new-session');

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error).toContain('not found');
      }
    });
  });
});
