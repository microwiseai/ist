/**
 * @ist/sesh-prompt - Unit tests for command handlers
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { removeTmp, resetTmp } from '../test/tmp';
import * as fs from 'fs';
import * as path from 'path';

const TMP_PREFIX = 'sesh-test-prompt-commands-';
const TEST_DIR = await vi.hoisted(async () => (await import('../test/tmp')).makeTmp('sesh-test-prompt-commands-'));
const TEST_SESSION = 'test-session';

// Mock @ist/sesh-core
vi.mock('@ist/sesh-core', () => ({
  getGlobalPromptsDir: () => path.join(TEST_DIR, 'global'),
  getProfilePromptsDir: (profile: string) =>
    path.join(TEST_DIR, 'profiles', profile, 'prompts'),
  getSessionPromptsDir: (session: string) =>
    path.join(TEST_DIR, 'sessions', session, 'prompts'),
  getPromptPath: (name: string, scope: string, scopeId?: string) => {
    let dir: string;
    if (scope === 'global') {
      dir = path.join(TEST_DIR, 'global');
    } else if (scope === 'profile') {
      dir = path.join(TEST_DIR, 'profiles', scopeId || '', 'prompts');
    } else {
      dir = path.join(TEST_DIR, 'sessions', scopeId || TEST_SESSION, 'prompts');
    }
    return path.join(dir, `${name}.md`);
  },
  getCurrentSessionId: () => TEST_SESSION,
  getCurrentSessionIdAsync: async () => TEST_SESSION, // tmux-dip: async counterpart, same value
  getCurrentProfile: () => 'default',
  ok: <T>(data: T) => ({ success: true as const, data }),
  err: (error: string) => ({ success: false as const, error }),
}));

// Mock @ist/sesh-session
vi.mock('@ist/sesh-session', () => ({
  getSession: (sessionId: string) => {
    if (sessionId === TEST_SESSION) {
      return {
        name: TEST_SESSION,
        workspace: '/test/workspace',
        profile: 'default',
        cli: 'claude',
        variables: {
          author: 'TestAuthor',
        },
      };
    }
    return null;
  },
}));

// Capture console output
let consoleOutput: string[] = [];
let consoleErrors: string[] = [];

vi.spyOn(console, 'log').mockImplementation((msg: string) => {
  consoleOutput.push(msg);
});

vi.spyOn(console, 'error').mockImplementation((msg: string) => {
  consoleErrors.push(msg);
});

import { handlePrompt } from './commands';

describe('handlePrompt command', () => {
  beforeEach(() => {
    consoleOutput = [];
    consoleErrors = [];

    resetTmp(TEST_DIR, TMP_PREFIX);
    fs.mkdirSync(path.join(TEST_DIR, 'global'), { recursive: true });
    fs.mkdirSync(path.join(TEST_DIR, 'sessions', TEST_SESSION, 'prompts'), {
      recursive: true,
    });
  });

  afterAll(() => {
    removeTmp(TEST_DIR, TMP_PREFIX);
  });

  describe('show subcommand', () => {
    it('should show prompt content with config variables substituted', async () => {
      // Create prompt with config placeholders
      const promptContent = `Working in {{workspace}} using {{cli}}`;
      fs.writeFileSync(
        path.join(TEST_DIR, 'global', 'workspace-info.md'),
        promptContent
      );

      const result = await handlePrompt('show', 'workspace-info', {
        raw: false,
        verbose: false,
      });

      expect(result).toBe(0);
      expect(consoleOutput.join('\n')).toContain(
        'Working in /test/workspace using claude'
      );
    });

    it('leaves non-config placeholders unresolved (no state lookup)', async () => {
      const promptContent = `Project: {{projectName}}, Env: {{environment}}`;
      fs.writeFileSync(
        path.join(TEST_DIR, 'global', 'project-info.md'),
        promptContent
      );

      const result = await handlePrompt('show', 'project-info', {
        raw: false,
        verbose: false,
      });

      expect(result).toBe(0);
      expect(consoleOutput.join('\n')).toContain(
        'Project: {{projectName}}, Env: {{environment}}'
      );
    });

    it('should show prompt with custom variables from session config', async () => {
      const promptContent = `Author: {{author}}`;
      fs.writeFileSync(
        path.join(TEST_DIR, 'global', 'author-info.md'),
        promptContent
      );

      const result = await handlePrompt('show', 'author-info', {
        raw: false,
        verbose: false,
      });

      expect(result).toBe(0);
      expect(consoleOutput.join('\n')).toContain('Author: TestAuthor');
    });

    it('should show raw content without substitution when raw=true', async () => {
      const promptContent = `Working in {{workspace}}`;
      fs.writeFileSync(
        path.join(TEST_DIR, 'global', 'raw-test.md'),
        promptContent
      );

      const result = await handlePrompt('show', 'raw-test', {
        raw: true,
        verbose: false,
      });

      expect(result).toBe(0);
      expect(consoleOutput.join('\n')).toContain('Working in {{workspace}}');
    });

    it('should return error for non-existent prompt', async () => {
      const result = await handlePrompt('show', 'nonexistent', {
        raw: false,
        verbose: false,
      });

      expect(result).toBe(1);
      expect(consoleErrors.join('\n')).toContain('Prompt not found');
    });

    it('should require prompt name', async () => {
      const result = await handlePrompt('show', undefined, {
        raw: false,
        verbose: false,
      });

      expect(result).toBe(1);
      expect(consoleErrors.join('\n')).toContain('Usage:');
    });

    it('substitutes config variables and leaves the rest as-is', async () => {
      const promptContent = `{{projectName}} by {{author}} at {{workspace}}`;
      fs.writeFileSync(
        path.join(TEST_DIR, 'global', 'mixed-vars.md'),
        promptContent
      );

      const result = await handlePrompt('show', 'mixed-vars', {
        raw: false,
        verbose: false,
      });

      expect(result).toBe(0);
      const output = consoleOutput.join('\n');
      expect(output).toContain('{{projectName}}');
      expect(output).toContain('TestAuthor');
      expect(output).toContain('/test/workspace');
    });
  });
});
