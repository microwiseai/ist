import { describe, it, expect, beforeEach, vi } from 'vitest';
import { exchangeProviderToken } from './provider.js';

describe('exchangeProviderToken', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('POSTs provider+idToken and returns uid/token/username', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ uid: 'fb-uid', token: 'ist-jwt', username: 'crimson206' }),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await exchangeProviderToken('https://api.example.com', 'firebase', 'id-tok');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.com/api/auth/provider',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ provider: 'firebase', idToken: 'id-tok' }),
      }),
    );
    expect(result).toEqual({ uid: 'fb-uid', token: 'ist-jwt', username: 'crimson206' });
  });

  it('maps a null username to null', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: () => Promise.resolve({ uid: 'fb-uid', token: 'ist-jwt', username: null }),
    }) as unknown as typeof fetch;

    const result = await exchangeProviderToken('https://api.example.com', 'firebase', 'id-tok');
    expect(result.username).toBeNull();
  });

  it('throws on non-2xx', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      text: () => Promise.resolve('{"error":"Invalid Firebase ID token"}'),
    }) as unknown as typeof fetch;

    await expect(exchangeProviderToken('https://api.example.com', 'firebase', 'bad')).rejects.toThrow(
      /401/,
    );
  });

  it('throws on incomplete response', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ uid: 'only-uid' }),
    }) as unknown as typeof fetch;

    await expect(exchangeProviderToken('https://api.example.com', 'firebase', 'id')).rejects.toThrow(
      /incomplete/,
    );
  });
});
