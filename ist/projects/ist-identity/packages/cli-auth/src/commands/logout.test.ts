import { describe, it, expect, beforeEach, vi } from 'vitest';
import { logout } from './logout.js';

vi.mock('../credentials.js', () => ({
  readCredentials: vi.fn(),
  clearCredentials: vi.fn(),
}));

import { readCredentials, clearCredentials } from '../credentials.js';

describe('logout', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = undefined;
  });

  it('reports not logged in when no credentials', async () => {
    vi.mocked(readCredentials).mockReturnValue(null);

    await logout();

    expect(process.exitCode).toBe(1);
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Not logged in'));
  });

  it('clears credentials and confirms', async () => {
    vi.mocked(readCredentials).mockReturnValue({
      uid: 'u1',
      token: 't1',
      username: 'brave-cat-1234',
      apiUrl: 'https://api.test',
      createdAt: '2026-01-01T00:00:00Z',
    });

    await logout();

    expect(clearCredentials).toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Logged out'));
  });
});
