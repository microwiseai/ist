import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('./credentials.js', () => ({ readCredentials: vi.fn() }));

import { readCredentials } from './credentials.js';
import {
  getProxyAuthToken,
  decodeTokenPayload,
  getTokenExp,
  isTokenExpired,
} from './token.js';

/** Build an unsigned JWT-shaped token with the given payload. */
function makeToken(payload: Record<string, unknown>): string {
  const b64 = (o: unknown) =>
    Buffer.from(JSON.stringify(o)).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

describe('token', () => {
  const OLD_ENV = process.env.IST_SESSION_TOKEN;
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.IST_SESSION_TOKEN;
  });
  afterEach(() => {
    if (OLD_ENV === undefined) delete process.env.IST_SESSION_TOKEN;
    else process.env.IST_SESSION_TOKEN = OLD_ENV;
  });

  describe('getProxyAuthToken', () => {
    it('prefers the IST_SESSION_TOKEN env override', () => {
      process.env.IST_SESSION_TOKEN = 'env-jwt';
      vi.mocked(readCredentials).mockReturnValue({
        uid: 'u', token: 'file-jwt', username: 'n', apiUrl: 'a', savedAt: 1,
      });
      expect(getProxyAuthToken()).toBe('env-jwt');
    });

    it('falls back to credentials .token', () => {
      vi.mocked(readCredentials).mockReturnValue({
        uid: 'u', token: 'file-jwt', username: 'n', apiUrl: 'a', savedAt: 1,
      });
      expect(getProxyAuthToken()).toBe('file-jwt');
    });

    it('returns null when neither is present', () => {
      vi.mocked(readCredentials).mockReturnValue(null);
      expect(getProxyAuthToken()).toBeNull();
    });
  });

  describe('decode / exp', () => {
    it('decodes a payload', () => {
      const t = makeToken({ uid: 'abc', exp: 123 });
      expect(decodeTokenPayload(t)).toMatchObject({ uid: 'abc', exp: 123 });
    });

    it('returns null for malformed tokens', () => {
      expect(decodeTokenPayload('not-a-jwt')).toBeNull();
    });

    it('reads exp', () => {
      expect(getTokenExp(makeToken({ exp: 999 }))).toBe(999);
      expect(getTokenExp(makeToken({}))).toBeNull();
    });
  });

  describe('isTokenExpired', () => {
    it('true when exp is in the past', () => {
      const past = Math.floor(Date.now() / 1000) - 60;
      expect(isTokenExpired(makeToken({ exp: past }))).toBe(true);
    });

    it('false when exp is in the future', () => {
      const future = Math.floor(Date.now() / 1000) + 3600;
      expect(isTokenExpired(makeToken({ exp: future }))).toBe(false);
    });

    it('false when no exp claim (non-expiring)', () => {
      expect(isTokenExpired(makeToken({ uid: 'x' }))).toBe(false);
    });
  });
});
