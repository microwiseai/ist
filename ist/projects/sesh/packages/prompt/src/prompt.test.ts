/**
 * @ist/sesh-prompt - Unit tests for prompt operations
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { removeTmp, resetTmp } from '../test/tmp';
import * as fs from 'fs';
import * as path from 'path';

const TMP_PREFIX = 'sesh-test-prompts-';
const TEST_DIR = await vi.hoisted(async () => (await import('../test/tmp')).makeTmp('sesh-test-prompts-'));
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
        workspace: '/home/user/workspace',
        profile: 'default',
        cli: 'claude',
        variables: {
          customVar: 'custom-value',
        },
      };
    }
    return null;
  },
}));

import { getPromptWithVariables, getConfigVariables } from './prompt';

describe('prompt operations', () => {
  beforeEach(() => {
    resetTmp(TEST_DIR, TMP_PREFIX);
    fs.mkdirSync(path.join(TEST_DIR, 'global'), { recursive: true });
    fs.mkdirSync(path.join(TEST_DIR, 'sessions', TEST_SESSION, 'prompts'), {
      recursive: true,
    });
  });

  afterAll(() => {
    removeTmp(TEST_DIR, TMP_PREFIX);
  });

  describe('getConfigVariables', () => {
    it('should return config variables from session', async () => {
      const vars = await getConfigVariables(TEST_SESSION);

      expect(vars.workspace).toBe('/home/user/workspace');
      expect(vars.profile).toBe('default');
      expect(vars.cli).toBe('claude');
      expect(vars.customVar).toBe('custom-value');
    });

    it('should return empty object for non-existent session', async () => {
      const vars = await getConfigVariables('nonexistent');
      expect(vars).toEqual({});
    });
  });

  describe('getPromptWithVariables', () => {
    it('should return prompt content with config variables substituted', async () => {
      // Create a prompt with placeholders
      const promptContent = `Working in {{workspace}} with {{cli}}.`;
      fs.writeFileSync(
        path.join(TEST_DIR, 'global', 'test-prompt.md'),
        promptContent
      );

      const result = await getPromptWithVariables('test-prompt', TEST_SESSION);

      expect(result).toBe('Working in /home/user/workspace with claude.');
    });

    it('does not resolve non-config placeholders (no state lookup)', async () => {
      const promptContent = `Project: {{projectName}} v{{version}}`;
      fs.writeFileSync(
        path.join(TEST_DIR, 'global', 'project-info.md'),
        promptContent
      );

      const result = await getPromptWithVariables('project-info', TEST_SESSION);

      expect(result).toBe('Project: {{projectName}} v{{version}}');
    });

    it('substitutes only config variables in mixed content', async () => {
      const promptContent = `{{projectName}} at {{workspace}} ({{customVar}})`;
      fs.writeFileSync(
        path.join(TEST_DIR, 'global', 'mixed.md'),
        promptContent
      );

      const result = await getPromptWithVariables('mixed', TEST_SESSION);

      expect(result).toBe('{{projectName}} at /home/user/workspace (custom-value)');
    });

    it('should return null for non-existent prompt', async () => {
      const result = await getPromptWithVariables('nonexistent', TEST_SESSION);
      expect(result).toBeNull();
    });

    it('should preserve unresolved placeholders', async () => {
      const promptContent = `Hello {{unknownVar}}!`;
      fs.writeFileSync(
        path.join(TEST_DIR, 'global', 'unknown.md'),
        promptContent
      );

      const result = await getPromptWithVariables('unknown', TEST_SESSION);

      expect(result).toBe('Hello {{unknownVar}}!');
    });
  });
});
