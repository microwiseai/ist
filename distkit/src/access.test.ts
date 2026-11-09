/**
 * access-sync trigger via the license-mgr interface only (P4).
 *
 * Coverage: success calls the port with the correct payload; ANY port failure
 * (e.g. a missing Bearer PAT, a 403, or a 201+skippedDeps partial) is SURFACED as
 * a structured AccessSyncCoordinationError (not absorbed, not bypassed) carrying
 * the original cause + contract ref.
 */
import { describe, it, expect, vi } from 'vitest';
import { syncAccess, resolveAccessSyncTier, DEFAULT_ACCESS_SYNC_TIER } from './index.js';
import { AccessSyncCoordinationError } from './index.js';
import type { AccessSyncRequest, LicenseAccessPort } from './index.js';

const REQ: AccessSyncRequest = {
  pkg: '@ist/beta',
  version: '0.2.0',
  deps: ['@ist/loggable-cli', '@glpkg/cli'],
  accessTier: 'public',
};

describe('syncAccess', () => {
  it('calls the license-mgr port with the with-deps payload', async () => {
    const syncWithDeps = vi.fn(async () => undefined);
    const license: LicenseAccessPort = { syncWithDeps };
    await syncAccess(REQ, license);
    expect(syncWithDeps).toHaveBeenCalledWith(REQ);
  });

  it('SURFACES a port failure as a coordination point (does not absorb)', async () => {
    const cause = new Error('401 MISSING_BEARER');
    const license: LicenseAccessPort = {
      syncWithDeps: vi.fn(async () => {
        throw cause;
      }),
    };
    try {
      await syncAccess(REQ, license);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AccessSyncCoordinationError);
      const e = err as AccessSyncCoordinationError;
      expect(e.code).toBe('ACCESS_SYNC');
      expect(e.contractRef).toBe('license-mgr:/api/admin/package-access/with-deps');
      expect(e.cause).toBe(cause); // original cause preserved, not swallowed
      expect(e.message).toContain('coordination point');
    }
  });
});

describe('resolveAccessSyncTier (N4 / D6 — declared-tier pass-through)', () => {
  it('returns the manifest-declared accessTier verbatim', () => {
    expect(resolveAccessSyncTier({ accessTier: 'licensed' })).toBe('licensed');
    expect(resolveAccessSyncTier({ accessTier: 'restricted' })).toBe('restricted');
    expect(resolveAccessSyncTier({ accessTier: 'public' })).toBe('public');
  });

  it("defaults to 'public' (least-privileged) when the manifest omits accessTier", () => {
    expect(resolveAccessSyncTier({})).toBe(DEFAULT_ACCESS_SYNC_TIER);
    expect(resolveAccessSyncTier({ accessTier: undefined })).toBe('public');
    expect(DEFAULT_ACCESS_SYNC_TIER).toBe('public');
  });

  it('honors an explicit override default for the omitted case', () => {
    expect(resolveAccessSyncTier({}, { default: 'authenticated' })).toBe('authenticated');
    // a present tier still wins over the override default (pass-through, not policy).
    expect(resolveAccessSyncTier({ accessTier: 'licensed' }, { default: 'authenticated' })).toBe('licensed');
  });
});
