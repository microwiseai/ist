/**
 * Immutable-publish idempotency (P4).
 *
 * Coverage: absent → upload, identical digest → no-op, different digest → refuse
 * (ImmutablePublishError), and existing-without-digest → refuse (cannot prove
 * identical). Plus the generic-artifact path contract.
 */
import { describe, it, expect, vi } from 'vitest';
import { checkIdempotency, genericArtifactPath } from './index.js';
import { ImmutablePublishError } from './index.js';
import type { GenericArtifactRef, GenericHeadResult, GenericRegistryPort } from './index.js';

const REF: GenericArtifactRef = { pkg: '@ist/beta', version: '0.2.0', file: 'ist-beta-0.2.0.tgz' };
const DIGEST = 'sha256:aaaa';

function mockGeneric(head: GenericHeadResult): GenericRegistryPort {
  return {
    headGeneric: vi.fn(async () => head),
    putGeneric: vi.fn(async () => undefined),
  };
}

describe('genericArtifactPath', () => {
  it('builds the /generic/{pkg}/{version}/{file} contract (segments encoded)', () => {
    expect(genericArtifactPath(REF)).toBe(
      '/generic/%40ist%2Fbeta/0.2.0/ist-beta-0.2.0.tgz',
    );
  });
});

describe('checkIdempotency', () => {
  it('uploads when the artifact is absent', async () => {
    const outcome = await checkIdempotency(REF, DIGEST, mockGeneric({ exists: false }));
    expect(outcome).toEqual({ action: 'upload', reason: 'absent' });
  });

  it('is a no-op when identical content already exists', async () => {
    const outcome = await checkIdempotency(
      REF,
      DIGEST,
      mockGeneric({ exists: true, digest: DIGEST }),
    );
    expect(outcome).toEqual({ action: 'noop', reason: 'identical', digest: DIGEST });
  });

  it('REFUSES a different-content overwrite (immutable publish)', async () => {
    try {
      await checkIdempotency(REF, DIGEST, mockGeneric({ exists: true, digest: 'sha256:bbbb' }));
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ImmutablePublishError);
      expect((err as ImmutablePublishError).code).toBe('IMMUTABLE_PUBLISH');
      expect((err as ImmutablePublishError).localDigest).toBe(DIGEST);
      expect((err as ImmutablePublishError).existingDigest).toBe('sha256:bbbb');
    }
  });

  it('REFUSES when it exists but the registry reports no digest (cannot prove identical)', async () => {
    await expect(
      checkIdempotency(REF, DIGEST, mockGeneric({ exists: true })),
    ).rejects.toMatchObject({ code: 'IMMUTABLE_PUBLISH' });
  });
});
