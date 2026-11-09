/**
 * Canonical JSON serialization + manifest digest.
 *
 * Determinism contract (ADR 0001, "결정성"): the same logical value must
 * serialize to a BYTE-IDENTICAL string regardless of input key order. We
 * achieve this with a stable-key canonical form: object keys are emitted in
 * ascending UTF-16 code-unit order (Array.prototype.sort default; JSON string
 * escaping is already deterministic), arrays keep their given order (order is
 * meaningful — the writer sorts `packages`/`requestedBy` upstream via the
 * schema helpers).
 */
import { createHash } from 'node:crypto';
import type { LockfileV2 } from '@microwiseai/distkit-schema';
import type { ManifestInput } from './types.js';

/**
 * JSON.stringify replacer that rewrites every plain object with its keys sorted.
 * Arrays and primitives pass through untouched (array order is significant).
 */
function stableKeyReplacer(_key: string, value: unknown): unknown {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      sorted[k] = obj[k];
    }
    return sorted;
  }
  return value;
}

/**
 * Canonical, compact (no whitespace) stringify. Used for the digest so two
 * logically-identical manifests hash identically regardless of formatting.
 */
export function canonicalStringify(value: unknown): string {
  return JSON.stringify(value, stableKeyReplacer);
}

/**
 * Serialize a lockfile to its canonical on-disk form: stable key order,
 * 2-space indented for human readability, terminated with a single newline.
 * Same lockfile object -> byte-identical string.
 */
export function serializeLock(lock: LockfileV2): string {
  return `${JSON.stringify(lock, stableKeyReplacer, 2)}\n`;
}

/** Alias matching the ADR/spec wording. Identical to {@link serializeLock}. */
export const serializeLockfile = serializeLock;

/**
 * Compute a `sha256:<hex>` digest of a manifest. A string input is parsed first
 * (so whitespace/key-order differences do not change the digest); an object is
 * used as-is. Serialization is canonical, so this is a pure function of the
 * manifest's logical content.
 *
 * @throws if a string input is not valid JSON.
 */
export function computeManifestDigest(manifest: ManifestInput): string {
  let value: unknown;
  if (typeof manifest === 'string') {
    try {
      value = JSON.parse(manifest);
    } catch (err) {
      throw new Error(
        `computeManifestDigest: manifest string is not valid JSON: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  } else {
    value = manifest;
  }
  const canonical = canonicalStringify(value);
  const hex = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return `sha256:${hex}`;
}
