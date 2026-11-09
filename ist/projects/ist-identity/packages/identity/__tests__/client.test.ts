import { describe, it, expect, vi, beforeEach } from 'vitest';
import { IdentityClient } from '../src/client.js';

const BASE_URL = 'https://id.example.com';
let client: IdentityClient;

// Mock fetch
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => {
  client = new IdentityClient({ baseUrl: BASE_URL });
  mockFetch.mockReset();
});

function jsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  } as Response;
}

function errorResponse(status: number, body: string): Response {
  return {
    ok: false,
    status,
    json: () => Promise.reject(new Error('not json')),
    text: () => Promise.resolve(body),
  } as Response;
}

describe('IdentityClient', () => {
  describe('registerUsername', () => {
    it('should register successfully', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ username: 'bright-fox-7k2m' }));

      const result = await client.registerUsername('uid-123', 'bright-fox-7k2m', 'tok');
      expect(result.success).toBe(true);
      expect(result.username).toBe('bright-fox-7k2m');

      expect(mockFetch).toHaveBeenCalledWith(`${BASE_URL}/api/username`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer tok',
        },
        body: JSON.stringify({ uid: 'uid-123', username: 'bright-fox-7k2m', action: 'register' }),
      });
    });

    it('should handle conflict error', async () => {
      mockFetch.mockResolvedValueOnce(errorResponse(409, 'username taken'));

      const result = await client.registerUsername('uid-123', 'taken-name-1234', 'tok');
      expect(result.success).toBe(false);
      expect(result.error).toContain('409');
    });
  });

  describe('changeUsername', () => {
    it('should change successfully', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ oldUsername: 'old-name-1234', newUsername: 'new-name-5678' }),
      );

      const result = await client.changeUsername('uid-123', 'new-name-5678', 'tok');
      expect(result.success).toBe(true);
      expect(result.oldUsername).toBe('old-name-1234');
      expect(result.newUsername).toBe('new-name-5678');
    });
  });

  describe('getUsername', () => {
    it('should return username for existing uid', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ uid: 'uid-123', username: 'bright-fox-7k2m' }),
      );

      const result = await client.getUsername('uid-123', 'tok');
      expect(result.found).toBe(true);
      expect(result.username).toBe('bright-fox-7k2m');
    });

    it('should return not found for missing uid', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(null, 404));

      const result = await client.getUsername('uid-missing', 'tok');
      expect(result.found).toBe(false);
    });
  });

  describe('getUserByUsername', () => {
    it('should return uid for existing username', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse({ uid: 'uid-123', username: 'bright-fox-7k2m' }),
      );

      const result = await client.getUserByUsername('bright-fox-7k2m');
      expect(result.found).toBe(true);
      expect(result.uid).toBe('uid-123');

      // No auth header for public lookup
      expect(mockFetch).toHaveBeenCalledWith(
        `${BASE_URL}/api/username/lookup/bright-fox-7k2m`,
      );
    });

    it('should return not found for missing username', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(null, 404));

      const result = await client.getUserByUsername('no-such-user');
      expect(result.found).toBe(false);
    });

    it('should handle server errors', async () => {
      mockFetch.mockResolvedValueOnce(errorResponse(500, 'internal error'));

      const result = await client.getUserByUsername('any-name-1234');
      expect(result.found).toBe(false);
      expect(result.error).toContain('500');
    });
  });

  describe('network error handling', () => {
    it('should handle network error on registerUsername', async () => {
      mockFetch.mockRejectedValueOnce(new Error('fetch failed'));

      const result = await client.registerUsername('uid-1', 'name-test-1234', 'tok');
      expect(result.success).toBe(false);
      expect(result.error).toContain('Network error');
      expect(result.error).toContain('fetch failed');
    });

    it('should handle network error on changeUsername', async () => {
      mockFetch.mockRejectedValueOnce(new Error('connection refused'));

      const result = await client.changeUsername('uid-1', 'name-test-1234', 'tok');
      expect(result.success).toBe(false);
      expect(result.error).toContain('Network error');
    });

    it('should handle network error on getUsername', async () => {
      mockFetch.mockRejectedValueOnce(new Error('timeout'));

      const result = await client.getUsername('uid-1', 'tok');
      expect(result.found).toBe(false);
      expect(result.error).toContain('Network error');
    });

    it('should handle network error on getUserByUsername', async () => {
      mockFetch.mockRejectedValueOnce(new Error('DNS resolution failed'));

      const result = await client.getUserByUsername('any-name-1234');
      expect(result.found).toBe(false);
      expect(result.error).toContain('Network error');
      expect(result.error).toContain('DNS resolution failed');
    });
  });
});
