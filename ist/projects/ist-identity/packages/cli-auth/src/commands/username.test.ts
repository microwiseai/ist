import { describe, it, expect, beforeEach, vi } from 'vitest';
import { showUsername, changeUsername } from './username.js';

vi.mock('../credentials.js', () => ({
  readCredentials: vi.fn(),
  writeCredentials: vi.fn(),
}));

vi.mock('../config.js', () => ({
  getApiUrl: vi.fn(() => 'https://test-api.example.com'),
}));

const mockChangeUsername = vi.fn().mockResolvedValue({
  success: true,
  oldUsername: 'old-name-1234',
  newUsername: 'new-name-ab12',
});

vi.mock('@microwiseai/identity', () => ({
  generateUsername: vi.fn(() => 'new-name-ab12'),
  IdentityClient: vi.fn(() => ({
    changeUsername: mockChangeUsername,
  })),
}));

import { readCredentials, writeCredentials } from '../credentials.js';

const sampleCreds = {
  uid: 'u1',
  token: 't1',
  username: 'old-name-1234',
  apiUrl: 'https://test-api.example.com',
  createdAt: '2026-01-01T00:00:00Z',
};

describe('showUsername', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = undefined;
  });

  it('shows not logged in when no credentials', async () => {
    vi.mocked(readCredentials).mockReturnValue(null);

    await showUsername();

    expect(process.exitCode).toBe(1);
  });

  it('prints username when logged in', async () => {
    vi.mocked(readCredentials).mockReturnValue({ ...sampleCreds });

    await showUsername();

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('old-name-1234'));
  });
});

describe('changeUsername', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = undefined;
  });

  it('shows not logged in when no credentials', async () => {
    vi.mocked(readCredentials).mockReturnValue(null);

    await changeUsername();

    expect(process.exitCode).toBe(1);
  });

  it('changes username and updates credentials', async () => {
    vi.mocked(readCredentials).mockReturnValue({ ...sampleCreds });

    await changeUsername();

    expect(writeCredentials).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'new-name-ab12' }),
    );
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Username changed'));
  });
});
