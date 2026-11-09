import { describe, it, expect, beforeEach, vi } from 'vitest';
import { whoami } from './whoami.js';

vi.mock('../credentials.js', () => ({
  readCredentials: vi.fn(),
}));

import { readCredentials } from '../credentials.js';

describe('whoami', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = undefined;
  });

  it('shows not logged in when no credentials', async () => {
    vi.mocked(readCredentials).mockReturnValue(null);

    await whoami();

    expect(process.exitCode).toBe(1);
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Not logged in'));
  });

  it('shows identity when logged in', async () => {
    vi.mocked(readCredentials).mockReturnValue({
      uid: 'u1',
      token: 't1',
      username: 'brave-cat-1234',
      apiUrl: 'https://api.test',
      createdAt: '2026-01-01T00:00:00Z',
    });

    await whoami();

    expect(process.exitCode).toBeUndefined();
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Current identity'));
  });
});
