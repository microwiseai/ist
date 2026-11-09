import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readCredentials, writeCredentials, clearCredentials, type Credentials } from './credentials.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Mock fs and os
vi.mock('node:fs');
vi.mock('node:os');

const mockHomedir = '/tmp/test-home';

const sampleCreds: Credentials = {
  uid: 'test-uid-123',
  token: 'test-token-abc',
  username: 'bright-fox-7k2m',
  apiUrl: 'https://ist-identity-api.sisung-kim1.workers.dev',
  savedAt: 1_700_000_000_000,
};

describe('credentials', () => {
  beforeEach(() => {
    vi.mocked(os.homedir).mockReturnValue(mockHomedir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('readCredentials', () => {
    it('returns null when file does not exist', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      expect(readCredentials()).toBeNull();
    });

    it('returns canonical credentials when file exists', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(sampleCreds));
      const result = readCredentials();
      expect(result).toEqual(sampleCreds);
    });

    it('migrates legacy createdAt -> savedAt and drops createdAt', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({
          uid: 'u1',
          token: 't1',
          username: 'old-user-1234',
          apiUrl: 'https://api',
          createdAt: '2026-01-01T00:00:00.000Z',
        }),
      );
      const result = readCredentials();
      expect(result).toEqual({
        uid: 'u1',
        token: 't1',
        username: 'old-user-1234',
        apiUrl: 'https://api',
        savedAt: Date.parse('2026-01-01T00:00:00.000Z'),
      });
      expect(result).not.toHaveProperty('createdAt');
    });

    it('preserves optional cache fields (round-trip)', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      const withCache = {
        ...sampleCreds,
        device: { machineId: 'm1', hostname: 'host' },
        entitlement: { allowed: true, plan: 'pro' },
      };
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(withCache));
      expect(readCredentials()).toEqual(withCache);
    });

    it('returns null on invalid JSON', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('not json');
      expect(readCredentials()).toBeNull();
    });

    it('returns null when missing required fields', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ uid: 'x' }));
      expect(readCredentials()).toBeNull();
    });
  });

  describe('writeCredentials', () => {
    it('creates directory and writes canonical file (no createdAt)', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);
      vi.mocked(fs.mkdirSync).mockReturnValue(undefined);
      vi.mocked(fs.writeFileSync).mockReturnValue(undefined);

      writeCredentials(sampleCreds);

      expect(fs.mkdirSync).toHaveBeenCalledWith(
        path.join(mockHomedir, '.ist'),
        { recursive: true },
      );
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        path.join(mockHomedir, '.ist', 'credentials.json'),
        JSON.stringify(sampleCreds, null, 2) + '\n',
        { mode: 0o600 },
      );
    });

    it('skips mkdir when directory exists', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.writeFileSync).mockReturnValue(undefined);

      writeCredentials(sampleCreds);

      expect(fs.mkdirSync).not.toHaveBeenCalled();
    });
  });

  describe('clearCredentials', () => {
    it('removes file when it exists', () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.unlinkSync).mockReturnValue(undefined);

      clearCredentials();

      expect(fs.unlinkSync).toHaveBeenCalledWith(
        path.join(mockHomedir, '.ist', 'credentials.json'),
      );
    });

    it('does nothing when file does not exist', () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      clearCredentials();

      expect(fs.unlinkSync).not.toHaveBeenCalled();
    });
  });
});
