/**
 * Lock v2 reader — frozen-consumption contract.
 *
 * A lockfile is the pinned resolution result; on re-install it is consumed
 * FROZEN (no re-interpretation). This reader parses, validates against the
 * shared SSOT guard, and returns a deeply-frozen LockfileV2 so downstream code
 * physically cannot mutate the pinned closure. Any structural problem or a
 * manifest-digest mismatch is a hard, explicit throw — never a silent repair.
 */
import { isLockfileV2 } from '@microwiseai/distkit-schema';
import type { LockfileV2 } from '@microwiseai/distkit-schema';
import { computeManifestDigest } from './serialize.js';
import type { ManifestInput } from './types.js';

/** A `LockfileV2` whose entire object graph is readonly (post-freeze). */
export type FrozenLockfileV2 = Readonly<LockfileV2>;

/** Recursively Object.freeze every plain object/array in the graph. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/** Deep copy a validated value so freezing never mutates a caller's object. */
function deepCopy<T>(value: T): T {
  // structuredClone is available on Node >=17; the package targets >=18.
  return structuredClone(value);
}

/**
 * Parse + validate a v2 lockfile and return it deeply frozen.
 *
 * When given an already-parsed object, the caller's object is NOT mutated: a
 * deep copy is frozen and returned, so `parseLock` has no shared-reference side
 * effects (the caller's input stays non-frozen).
 *
 * @param input raw JSON text or an already-parsed object.
 * @throws if the text is not valid JSON, or the value fails `isLockfileV2`.
 */
export function parseLock(input: string | unknown): FrozenLockfileV2 {
  let value: unknown;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input);
    } catch (err) {
      throw new Error(
        `parseLock: input is not valid JSON: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  } else {
    // Copy up front so the caller's object graph is never frozen in place.
    value = deepCopy(input);
  }

  if (!isLockfileV2(value)) {
    throw new Error(
      'parseLock: value is not a valid lockfile v2 (failed isLockfileV2 — check ' +
        'lockfileVersion, required fields, union values, and the npmjs-public invariant).',
    );
  }

  return deepFreeze(value) as FrozenLockfileV2;
}

/**
 * Verify a parsed lock is bound to the given manifest by recomputing the
 * manifest digest and comparing it to `lock.manifestDigest`. This upholds the
 * frozen-consumption contract: a lock is only consumed against the exact
 * manifest it was generated for.
 *
 * @throws if the digests differ.
 */
export function verifyAgainstManifest(lock: LockfileV2, manifest: ManifestInput): void {
  const actual = computeManifestDigest(manifest);
  if (actual !== lock.manifestDigest) {
    throw new Error(
      `verifyAgainstManifest: manifest digest mismatch — lock expects ` +
        `"${lock.manifestDigest}" but manifest hashes to "${actual}". The lock ` +
        `does not match this manifest; regenerate the lock (no re-interpretation).`,
    );
  }
}

/**
 * Convenience: parse+validate a lock AND bind it to its manifest in one call.
 * Equivalent to `parseLock(input)` followed by `verifyAgainstManifest(lock,
 * manifest)`, returning the frozen lock. Use this to make the manifest binding
 * mandatory at the consumption site (the frozen-consumption contract).
 *
 * @throws if the lock is invalid OR the manifest digest does not match.
 */
export function readLock(
  input: string | unknown,
  manifest: ManifestInput,
): FrozenLockfileV2 {
  const lock = parseLock(input);
  verifyAgainstManifest(lock, manifest);
  return lock;
}
