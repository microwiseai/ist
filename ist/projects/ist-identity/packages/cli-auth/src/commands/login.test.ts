import { describe, it, expect, beforeEach, vi } from 'vitest';
import { login, loginWithIdP } from './login.js';

// Mock dependencies
vi.mock('../credentials.js', () => ({
  readCredentials: vi.fn(),
  writeCredentials: vi.fn(),
}));

vi.mock('../config.js', () => ({
  getApiUrl: vi.fn(() => 'https://test-api.example.com'),
}));

// Browser loopback — return a fixed idToken without opening a server/browser.
const mockObtainIdToken = vi.fn().mockResolvedValue({ idToken: 'fb-id-token' });
vi.mock('../idp/firebase-login.js', () => ({
  obtainFirebaseIdToken: () => mockObtainIdToken(),
}));

// Provider exchange.
const mockExchange = vi.fn();
vi.mock('../provider.js', () => ({
  exchangeProviderToken: (...args: unknown[]) => mockExchange(...args),
}));

const mockRegisterUsername = vi.fn().mockResolvedValue({ success: true, username: 'swift-eagle-ab12' });
vi.mock('@microwiseai/identity', () => ({
  generateUsername: vi.fn(() => 'swift-eagle-ab12'),
  IdentityClient: vi.fn(() => ({ registerUsername: mockRegisterUsername })),
}));

import { readCredentials, writeCredentials } from '../credentials.js';

describe('login (v2 Firebase IdP)', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
    vi.mocked(readCredentials).mockReturnValue(null);
    mockObtainIdToken.mockResolvedValue({ idToken: 'fb-id-token' });
    // Returning user: identity-api already knows the username.
    mockExchange.mockResolvedValue({ uid: 'uid-123', token: 'tok-abc', username: 'swift-eagle-ab12' });
  });

  it('rejects if already logged in', async () => {
    vi.mocked(readCredentials).mockReturnValue({
      uid: 'existing',
      token: 'tok',
      username: 'old-user-1234',
      apiUrl: 'https://test-api.example.com',
      savedAt: 1_700_000_000_000,
    });

    await login();

    expect(process.exitCode).toBe(1);
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Already logged in'));
  });

  it('surfaces browser login failure', async () => {
    mockObtainIdToken.mockRejectedValue(new Error('Login timed out'));

    await login();

    expect(process.exitCode).toBe(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Login timed out'));
  });

  it('surfaces provider exchange failure', async () => {
    mockExchange.mockRejectedValue(new Error('Provider exchange failed: HTTP 401'));

    await login();

    expect(process.exitCode).toBe(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('401'));
  });

  it('succeeds for a returning user and writes canonical credentials', async () => {
    await login();

    expect(writeCredentials).toHaveBeenCalledWith(
      expect.objectContaining({
        uid: 'uid-123',
        token: 'tok-abc',
        username: 'swift-eagle-ab12',
        apiUrl: 'https://test-api.example.com',
      }),
    );
    // savedAt is present and numeric.
    const written = vi.mocked(writeCredentials).mock.calls[0][0];
    expect(typeof written.savedAt).toBe('number');
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Logged in successfully'));
  });

  it('registers a username when the provider returns none (new user)', async () => {
    mockExchange.mockResolvedValue({ uid: 'uid-new', token: 'tok-new', username: null });

    const creds = await loginWithIdP('firebase');

    expect(mockRegisterUsername).toHaveBeenCalledWith('uid-new', 'swift-eagle-ab12', 'tok-new');
    expect(creds.username).toBe('swift-eagle-ab12');
    expect(creds.uid).toBe('uid-new');
  });
});
