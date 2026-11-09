import { describe, it, expect } from 'vitest';
import { stripParentCliMarkers, PARENT_CLI_SESSION_MARKERS } from './parent-cli-env';

describe('stripParentCliMarkers', () => {
  it('removes parent CLI session markers and keeps everything else', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/home/u',
      CLAUDECODE: '1',
      CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_SSE_PORT: '1234',
      AI_AGENT: 'claude-code_x',
      CODEX_THREAD_ID: 't',
      ANTIGRAVITY_AGENT: '1',
      CURSOR_AGENT: '1',
      // user settings sharing the prefix must pass through
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_GIT_BASH_PATH: 'C:\\git\\bash.exe',
      CLAUDE_CODE_AUTO_CONNECT_IDE: 'false',
      IST_CLI_TYPE: 'claude',
    };
    const { removed } = stripParentCliMarkers(env);
    expect(removed.sort()).toEqual(
      ['AI_AGENT', 'ANTIGRAVITY_AGENT', 'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_ENTRYPOINT',
        'CLAUDE_CODE_SSE_PORT', 'CODEX_THREAD_ID', 'CURSOR_AGENT'].sort()
    );
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/u',
      CLAUDE_CODE_USE_BEDROCK: '1',
      CLAUDE_CODE_GIT_BASH_PATH: 'C:\\git\\bash.exe',
      CLAUDE_CODE_AUTO_CONNECT_IDE: 'false',
      IST_CLI_TYPE: 'claude',
    });
  });

  it('restore() puts the removed values back', () => {
    const env: NodeJS.ProcessEnv = { CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1', PATH: 'p' };
    const { restore } = stripParentCliMarkers(env);
    expect(env).toEqual({ PATH: 'p' });
    restore();
    expect(env).toEqual({ CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1', PATH: 'p' });
  });

  it('matches case-insensitively (win32 env names)', () => {
    const env: NodeJS.ProcessEnv = { ClaudeCode: '1', Path: 'p' };
    expect(stripParentCliMarkers(env).removed).toEqual(['ClaudeCode']);
    expect(env).toEqual({ Path: 'p' });
  });

  it('no markers → no-op', () => {
    const env: NodeJS.ProcessEnv = { PATH: 'p' };
    expect(stripParentCliMarkers(env).removed).toEqual([]);
  });

  it('marker list holds exact names only (no blanket CLAUDE_CODE_ prefix)', () => {
    expect(PARENT_CLI_SESSION_MARKERS).toContain('CLAUDE_CODE_CHILD_SESSION');
    expect(PARENT_CLI_SESSION_MARKERS.every((m) => /^[A-Z_]+$/.test(m))).toBe(true);
  });
});
