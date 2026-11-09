import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('./credentials.js', () => ({ readCredentials: vi.fn() }));

import { readCredentials, type Credentials } from './credentials.js';
import { loadCredentials, isExpired, hasValidCredentials } from './compat.js';

function makeToken(payload: Record<string, unknown>): string {
  const b64 = (o: unknown) =>
    Buffer.from(JSON.stringify(o)).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `h.${b64(payload)}.s`;
}

const futureExp = Math.floor(Date.now() / 1000) + 3600;
const pastExp = Math.floor(Date.now() / 1000) - 3600;

function creds(token: string): Credentials {
  return { uid: 'u', token, username: 'n', apiUrl: 'a', savedAt: 1 };
}

describe('compat adapters', () => {
  beforeEach(() => vi.clearAllMocks());

  it('loadCredentials aliases readCredentials', () => {
    const c = creds('t');
    vi.mocked(readCredentials).mockReturnValue(c);
    expect(loadCredentials()).toBe(c);
  });

  describe('isExpired', () => {
    it('true for missing credentials', () => {
      vi.mocked(readCredentials).mockReturnValue(null);
      expect(isExpired()).toBe(true);
    });
    it('false for a future-exp token', () => {
      expect(isExpired(creds(makeToken({ exp: futureExp })))).toBe(false);
    });
    it('true for a past-exp token', () => {
      expect(isExpired(creds(makeToken({ exp: pastExp })))).toBe(true);
    });
  });

  describe('hasValidCredentials', () => {
    it('true when stored token is unexpired', () => {
      vi.mocked(readCredentials).mockReturnValue(creds(makeToken({ exp: futureExp })));
      expect(hasValidCredentials()).toBe(true);
    });
    it('false when no credentials', () => {
      vi.mocked(readCredentials).mockReturnValue(null);
      expect(hasValidCredentials()).toBe(false);
    });
    it('false when token expired', () => {
      vi.mocked(readCredentials).mockReturnValue(creds(makeToken({ exp: pastExp })));
      expect(hasValidCredentials()).toBe(false);
    });
  });
});
