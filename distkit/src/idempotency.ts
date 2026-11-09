/**
 * Immutable-publish idempotency check.
 *
 * ★ (ADR 0001, "동일버전 재업로드 방지"): before uploading the generic tarball
 * for `{pkg}@{version}`, check whether that artifact already exists:
 *   - absent            → upload;
 *   - present, SAME     → no-op (idempotent re-publish; identical content);
 *   - present, DIFFERENT→ REFUSE ({@link ImmutablePublishError}) — publishes are
 *     immutable; a content change requires a version bump, not an overwrite.
 *
 * This catches a re-publish attempt WITHOUT a bump early (the common footgun),
 * and forbids silently mutating an already-released version.
 */
import { ImmutablePublishError } from './errors.js';
import type { GenericArtifactRef, GenericRegistryPort } from './ports.js';

/** The decision for a `{pkg}@{version}` generic artifact. */
export type IdempotencyOutcome =
  | { action: 'upload'; reason: 'absent' }
  | { action: 'noop'; reason: 'identical'; digest: string };

/**
 * Decide whether to upload, skip (no-op), or refuse, by comparing the local
 * content digest to what the registry already holds at the generic path.
 *
 * @param ref         the generic artifact address (`/generic/{pkg}/{version}/{file}`).
 * @param localDigest the `sha256:<hex>` digest of the tarball to publish.
 * @param registry    the generic registry port (existence check).
 * @throws {ImmutablePublishError} if a DIFFERENT-content artifact already exists.
 */
export async function checkIdempotency(
  ref: GenericArtifactRef,
  localDigest: string,
  registry: GenericRegistryPort,
): Promise<IdempotencyOutcome> {
  const head = await registry.headGeneric(ref);

  if (!head.exists) {
    return { action: 'upload', reason: 'absent' };
  }

  // Existing artifact with a known digest: identical → no-op, different → refuse.
  if (head.digest !== undefined) {
    if (head.digest === localDigest) {
      return { action: 'noop', reason: 'identical', digest: localDigest };
    }
    throw new ImmutablePublishError(
      `immutable publish: "${ref.pkg}@${ref.version}" (${ref.file}) already exists with a ` +
        `different content digest (existing="${head.digest}", local="${localDigest}"). ` +
        `Published versions are immutable — bump the version instead of overwriting.`,
      localDigest,
      head.digest,
    );
  }

  // Exists but the registry did not expose a digest: we cannot prove identical
  // content, so we MUST NOT overwrite (fail-loud, never a silent clobber).
  throw new ImmutablePublishError(
    `immutable publish: "${ref.pkg}@${ref.version}" (${ref.file}) already exists but the ` +
      `registry did not report a content digest — cannot prove the upload is identical, so an ` +
      `overwrite is refused. Bump the version.`,
    localDigest,
  );
}
