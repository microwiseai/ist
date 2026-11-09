import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getCurrentSessionIdAsync, getCurrentProfile } from './identity';

const KEYS = ['IST_SESSION_NAME', 'LOGSESSION_NAME', 'UCL_SESSION_ID', 'TMUX', 'IST_PROFILE', 'LOGSESSION_PROFILE'];

describe('identity', () => {
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('falls back to "default" with no env and no tmux', async () => {
    expect(await getCurrentSessionIdAsync()).toBe('default');
  });

  it('prefers IST_SESSION_NAME over aliases', async () => {
    process.env.UCL_SESSION_ID = 'ucl';
    process.env.LOGSESSION_NAME = 'log';
    expect(await getCurrentSessionIdAsync()).toBe('log');
    process.env.IST_SESSION_NAME = 'ist';
    expect(await getCurrentSessionIdAsync()).toBe('ist');
  });

  it('resolves profile from IST_PROFILE, then LOGSESSION_PROFILE', () => {
    expect(getCurrentProfile()).toBeUndefined();
    process.env.LOGSESSION_PROFILE = 'lp';
    expect(getCurrentProfile()).toBe('lp');
    process.env.IST_PROFILE = 'ip';
    expect(getCurrentProfile()).toBe('ip');
  });
});
