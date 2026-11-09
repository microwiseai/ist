import { describe, it, expect } from 'vitest';
import {
  evaluateEnvVar,
  filterEnvVars,
  parseEnvPairs,
} from './env-hygiene';

/**
 * Reproduces the xenv gate 6-scenario matrix against the thin mechanism-A hygiene filter.
 * Difference vs the retired xenv gate: NO allowlist — everything not reserved/malformed PASSES.
 */
describe('env-hygiene: evaluateEnvVar', () => {
  it('S1 allow — vendor CLAUDE_CODE_* passes', () => {
    expect(evaluateEnvVar('CLAUDE_CODE_EXPERIMENTAL_FOO', '1').decision).toBe('allow');
    expect(evaluateEnvVar('CLAUDE_CODE_OK', 'true').decision).toBe('allow');
  });

  it('S1b allow — arbitrary non-reserved name passes (no allowlist)', () => {
    // The old xenv gate would deny this (not CLAUDE_CODE_). Mechanism A allows it.
    expect(evaluateEnvVar('MY_TOOL_FLAG', 'x').decision).toBe('allow');
    expect(evaluateEnvVar('CODEX_EXPERIMENTAL', 'on').decision).toBe('allow');
  });

  it('S2 deny — reserved ist/secret prefixes & exact', () => {
    for (const k of ['IST_SESSION_TOKEN', 'IST_CLI_TYPE', 'CHOOK_HOME', 'JWT_SECRET']) {
      const v = evaluateEnvVar(k, 'x');
      expect(v.decision, k).toBe('deny');
      expect(v.reason, k).toBe('reserved-name');
    }
  });

  it('S2c allow — non-ist prefixes are not reserved', () => {
    for (const k of ['ACME_ENV', 'ACME_PROFILE', 'acme_env']) {
      const v = evaluateEnvVar(k, 'dev');
      expect(v.decision, k).toBe('allow');
      expect(v.reason, k).toBeUndefined();
    }
  });

  it('S2b deny — secret-bearing suffixes (case-insensitive)', () => {
    for (const k of ['AWS_SECRET_ACCESS_KEY', 'MY_API_TOKEN', 'FOO_SECRET', 'x_token']) {
      expect(evaluateEnvVar(k, 'x').reason, k).toBe('reserved-name');
    }
  });

  it('S3 deny — invalid POSIX key', () => {
    expect(evaluateEnvVar('1BAD', 'x').reason).toBe('invalid-key');
    expect(evaluateEnvVar('has-dash', 'x').reason).toBe('invalid-key');
    expect(evaluateEnvVar('', 'x').reason).toBe('invalid-key');
  });

  it('S4 deny — value injection guard (control chars + shell metachar/whitespace)', () => {
    expect(evaluateEnvVar('CLAUDE_CODE_X', 'a\nb').reason).toBe('invalid-value');
    expect(evaluateEnvVar('CLAUDE_CODE_X', 'a\0b').reason).toBe('invalid-value');
    expect(evaluateEnvVar('CLAUDE_CODE_X', 'a b').reason).toBe('invalid-value'); // space splits tmux -e token
    expect(evaluateEnvVar('CLAUDE_CODE_X', 'x"; rm -rf ~').reason).toBe('invalid-value'); // injection
    expect(evaluateEnvVar('CLAUDE_CODE_X', '$(evil)').reason).toBe('invalid-value');
  });

  it('reserved-name wins even with a safe value (precedence)', () => {
    expect(evaluateEnvVar('IST_ANYTHING', 'safe').reason).toBe('reserved-name');
  });
});

describe('env-hygiene: filterEnvVars (no silent drops)', () => {
  it('S5 accepts allowed, drops reserved, reports every verdict', () => {
    const { accepted, verdicts } = filterEnvVars({
      CLAUDE_CODE_A: '1',
      MY_FLAG: 'ok',
      IST_SESSION_TOKEN: 'forged',
      SECRET_KEY: 'nope',
    });
    expect(accepted).toEqual({ CLAUDE_CODE_A: '1', MY_FLAG: 'ok' });
    expect(verdicts).toHaveLength(4); // one verdict per candidate — nothing silently dropped
    expect(verdicts.filter((v) => v.decision === 'deny').map((v) => v.key).sort()).toEqual([
      'IST_SESSION_TOKEN',
      'SECRET_KEY',
    ]);
  });
});

describe('env-hygiene: parseEnvPairs', () => {
  it('S6 parses KEY=VAL, last-wins, collects malformed', () => {
    const { pairs, errors } = parseEnvPairs([
      'CLAUDE_CODE_A=1',
      'CLAUDE_CODE_A=2', // last wins
      'CLAUDE_CODE_B=x=y', // value may contain =
      'NOEQUALS',
      '=noKey',
    ]);
    expect(pairs).toEqual({ CLAUDE_CODE_A: '2', CLAUDE_CODE_B: 'x=y' });
    expect(errors).toEqual(['NOEQUALS', '=noKey']);
  });
});
