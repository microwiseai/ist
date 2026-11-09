/**
 * Authored-manifest file I/O + discovery (ADR 0002 — the "authored" layer of the
 * two-tier model: `distkit.manifest.json` (human-authored intent) ↔ `distkit.lock`
 * (tool-generated resolution)).
 *
 * distkit is the SSOT for this file (ADR 0002 §D1): every consumer (skit /
 * snapshot / glpkg) produces & consumes ONE format via these functions rather
 * than re-embedding routing per consumer. This module mirrors the lock I/O
 * patterns exactly:
 *   - parse+validate against the shared SSOT guard, fail-loud (see reader.ts).
 *   - deterministic canonical serialization, stable key order (see serialize.ts).
 *
 * ★ PURELY ADDITIVE: this does NOT touch the lock format (v2) or any existing
 * reader/writer behavior. It carries distribution INTENT only; no resolved/pinned
 * data lives in a manifest (that is the lock's job — ADR 0002 §D4).
 *
 * ── Digest binding (ADR 0002 §D2, item 3) ──
 * A lock is bound to the manifest it was generated for via `lock.manifestDigest`,
 * checked by `reader.verifyAgainstManifest`. That check recomputes
 * {@link computeManifestDigest}. Because `computeManifestDigest` canonicalizes
 * its input (parsing a string first, then stable-key compact stringify), the
 * digest is a pure function of the manifest's LOGICAL content — the pretty
 * on-disk form emitted by {@link serializeManifest} feeds the SAME digest as the
 * in-memory object. So a manifest read/written here is digest-compatible with the
 * lock reader with zero extra coordination.
 */
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDistkitManifest } from '@microwiseai/distkit-schema';
import type { DistkitManifest } from '@microwiseai/distkit-schema';

/**
 * The conventional authored-manifest filename (ADR 0002 §D2). Discovery looks for
 * this exact name alongside the consumer manifest.
 */
export const MANIFEST_FILENAME = 'distkit.manifest.json';

/**
 * Serialize a {@link DistkitManifest} to its canonical on-disk form: stable key
 * order (ascending UTF-16 code-unit), 2-space indent for human readability,
 * terminated with a single newline. Same manifest object -> byte-identical
 * string. Mirrors {@link serializeLock} so both authored + generated artifacts
 * share one determinism contract.
 *
 * NOTE: canonical form is a pure function of logical content, so this string
 * fed to {@link computeManifestDigest} yields the SAME digest as the object.
 */
export function serializeManifest(manifest: DistkitManifest): string {
  return `${JSON.stringify(manifest, stableKeyReplacer, 2)}\n`;
}

/**
 * JSON.stringify replacer that emits every plain object's keys in sorted order.
 * Arrays + primitives pass through untouched (array order is significant — e.g.
 * `packageOrigins` order is authored and meaningful). Kept local (identical
 * contract to serialize.ts) so manifest I/O has no coupling to lock internals.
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
 * Parse + validate a value as a {@link DistkitManifest}. A string is JSON-parsed
 * first; an already-parsed value is validated as-is. Any structural problem is a
 * hard, explicit throw — never a silent repair (mirrors {@link parseLock}).
 *
 * @param input raw JSON text or an already-parsed value.
 * @throws if the text is not valid JSON, or the value fails `isDistkitManifest`.
 */
export function parseManifest(input: string | unknown): DistkitManifest {
  let value: unknown;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input);
    } catch (err) {
      throw new Error(
        `parseManifest: input is not valid JSON: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  } else {
    value = input;
  }

  if (!isDistkitManifest(value)) {
    throw new Error(
      'parseManifest: value is not a valid distkit manifest (failed isDistkitManifest — ' +
        'check manifestVersion === 1, target string, registry shape, and any ' +
        'accessTier/ecosystemDefault/packageOrigins fields).',
    );
  }

  return value;
}

/**
 * Read + validate a manifest from an exact file path.
 *
 * @param path absolute or cwd-relative path to a `distkit.manifest.json`.
 * @throws if the file cannot be read, is not valid JSON, or fails validation.
 */
export function readManifest(path: string): DistkitManifest {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(
      `readManifest: cannot read manifest at "${path}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return parseManifest(text);
}

/**
 * Write a manifest to an exact file path in canonical form. Validates before
 * writing so an invalid manifest can never be persisted (fail-loud, symmetric
 * with {@link readManifest}).
 *
 * @param path      destination path (the caller chooses the filename; use
 *                  {@link MANIFEST_FILENAME} for the convention).
 * @param manifest  the manifest to serialize.
 * @throws if the manifest is invalid or the file cannot be written.
 */
export function writeManifest(path: string, manifest: DistkitManifest): void {
  // Re-validate: never persist a structurally-invalid manifest.
  parseManifest(manifest);
  writeFileSync(path, serializeManifest(manifest), 'utf8');
}

/** Options for {@link findManifestPath} / {@link discoverManifest}. */
export interface DiscoverOptions {
  /**
   * Boundary directory to stop the upward walk at (INCLUSIVE — `stopAt` itself is
   * checked, its parent is not). Absent => walk to the filesystem root. Use this
   * to confine discovery to a project/monorepo boundary.
   */
  stopAt?: string;
}

/**
 * Locate `distkit.manifest.json` by walking UP from `startDir` to the filesystem
 * root (or `opts.stopAt`), returning the FIRST — i.e. MOST-SPECIFIC (nearest) —
 * match, or `null` if none is found.
 *
 * ── Discovery rule chosen: UPWARD search, most-specific wins (ADR 0002 §D2, the
 * "루트 고정 vs 상향 탐색" residual left to the worker). Rationale:
 *   • Tools run from arbitrary working directories (a monorepo subpackage, a
 *     nested cwd). Root-fixed lookup breaks the moment a command is invoked from
 *     a subdirectory; upward search resolves to the nearest enclosing project,
 *     matching how npm/git/tsconfig locate their config. This is the least
 *     surprising, most portable rule.
 *   • "Most-specific wins" means a nested manifest overrides an ancestor's — the
 *     directory closest to the caller is authoritative, consistent with D3's
 *     "the file lives alongside the consumer manifest".
 * The walk is bounded (root or `stopAt`) and returns a path only when the entry
 * exists AND is a regular file, so a directory named like the manifest is ignored.
 */
export function findManifestPath(startDir: string, opts: DiscoverOptions = {}): string | null {
  const stopAt = opts.stopAt === undefined ? undefined : resolve(opts.stopAt);
  let dir = resolve(startDir);

  // Bounded upward walk. `dirname('/') === '/'`, so root is the natural terminator.
  for (;;) {
    const candidate = join(dir, MANIFEST_FILENAME);
    if (isFile(candidate)) return candidate;

    if (stopAt !== undefined && dir === stopAt) return null;

    const parent = dirname(dir);
    if (parent === dir) return null; // reached filesystem root
    dir = parent;
  }
}

/**
 * Locate + read + validate the nearest manifest, in one call. Returns `null` when
 * no manifest is discoverable (so a caller can distinguish "absent" from a
 * present-but-invalid manifest, which throws via {@link readManifest}).
 *
 * @throws if a manifest IS found but is unreadable / invalid.
 */
export function discoverManifest(
  startDir: string,
  opts: DiscoverOptions = {},
): { path: string; manifest: DistkitManifest } | null {
  const path = findManifestPath(startDir, opts);
  if (path === null) return null;
  return { path, manifest: readManifest(path) };
}

/** True iff `path` exists and is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
