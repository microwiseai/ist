/**
 * Atomic file write helper.
 *
 * Writes to a temp file in the SAME directory, then renames over the target.
 * `rename(2)` is atomic on POSIX when source and destination are on the same
 * filesystem, so a concurrent reader sees either the old or the new file in
 * full — never a truncated write.
 *
 * CROSS-FILE ATOMICITY LIMIT: when a logical operation spans two files (a state
 * value file and its sidecar `.meta.json`), each file is replaced atomically but
 * the PAIR is not. A crash between the two renames can leave value and meta
 * momentarily out of sync. This is recovered by the self-heal pass in ./meta
 * (orphan-meta reconciliation). A stronger guarantee (a per-scope lock file)
 * is deferred as a follow-up — see state-system-design.md §6.6.
 */

import * as fs from 'fs';
import * as path from 'path';

/** Ensure a directory exists (recursive). */
export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/** Atomically write `content` to `filePath` (temp file + rename). */
export function atomicWriteFile(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${Math.random()
      .toString(36)
      .slice(2)}`
  );
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, filePath);
  } catch (e) {
    // Best-effort cleanup of the temp file on failure.
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

/** Atomically write a JSON object using the repo's canonical formatting. */
export function atomicWriteJson(filePath: string, data: unknown): void {
  atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n');
}

/** Outcome of {@link readJsonObjectStrict}. */
export type StrictJsonRead =
  | { kind: 'ok'; data: Record<string, unknown> }
  | { kind: 'missing' }
  | { kind: 'error'; error: string };

/**
 * Strict JSON-object read for fail-closed callers: tells a MISSING file
 * (ENOENT) apart from one that exists but cannot be read (EACCES, EISDIR, ...)
 * or is not a JSON object (unparseable, empty, array, null, scalar).
 */
export function readJsonObjectStrict(filePath: string): StrictJsonRead {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'error', error: `cannot read ${filePath}: ${code || (e as Error).message}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return { kind: 'error', error: `invalid JSON in ${filePath}: ${(e as Error).message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'error', error: `not a JSON object: ${filePath}` };
  }
  return { kind: 'ok', data: parsed as Record<string, unknown> };
}

/** Tolerant JSON read: returns `{}` on a missing or unparseable file. */
export function readJsonObject(filePath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

/**
 * Atomically create `dest` as a copy of `src`, ONLY if `dest` does not exist.
 *
 * The copy is staged in a temp file next to `dest` and published with
 * `link(2)`, which fails with EEXIST instead of overwriting — so a concurrent
 * writer that created `dest` first always wins and is never clobbered. Readers
 * see either no `dest` or a complete one.
 *
 * @returns true if `dest` was created, false if it already existed or `src`
 *          is missing.
 */
export function atomicCopyIfAbsent(src: string, dest: string): boolean {
  if (fs.existsSync(dest)) return false;
  let content: Buffer;
  try {
    content = fs.readFileSync(src);
  } catch {
    return false;
  }
  const dir = path.dirname(dest);
  ensureDir(dir);
  const tmp = path.join(
    dir,
    `.${path.basename(dest)}.tmp-${process.pid}-${Math.random()
      .toString(36)
      .slice(2)}`
  );
  fs.writeFileSync(tmp, content);
  try {
    fs.linkSync(tmp, dest);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    // Filesystem without hard links: fall back to rename-if-still-absent.
    if (!fs.existsSync(dest)) {
      fs.renameSync(tmp, dest);
      return true;
    }
    return false;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* already renamed or gone */
    }
  }
}
